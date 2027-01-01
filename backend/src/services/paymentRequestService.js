'use strict';

const { randomUUID } = require('node:crypto');
const { PaymentRequest } = require('../models/PaymentRequest');
const { ApiError } = require('../utils/ApiError');

/**
 * Online payments at the till, through Razorpay.
 *
 * The till asks for a payment, shows its QR code, and keeps asking whether it was paid.
 * The answer always comes from Razorpay itself, never from the till, and one payment
 * can settle only one bill.
 */

const API = 'https://api.razorpay.com/v1';
const PROVIDER = 'RAZORPAY_ONLINE'; // the tender name the till uses for these payments
const LIFETIME_MS = 20 * 60 * 1000; // Razorpay refuses payment links that last under 15 minutes
const QR_RETRY_MS = 60 * 60 * 1000;
let upiQrRefusedAt = 0;

function isEnabled() {
  return Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);
}

async function callRazorpay(method, path, body) {
  if (!isEnabled()) {
    throw new ApiError(409, 'PAYMENT_GATEWAY_NOT_CONNECTED', 'Online payments are not connected yet.');
  }
  const key = `${process.env.RAZORPAY_KEY_ID.trim()}:${process.env.RAZORPAY_KEY_SECRET.trim()}`;
  let response;
  try {
    response = await fetch(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Basic ${Buffer.from(key).toString('base64')}`,
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw new ApiError(502, 'PAYMENT_GATEWAY_UNREACHABLE', 'Razorpay could not be reached. Try again in a moment.');
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const reason = data.error?.description || `HTTP ${response.status}`;
    throw new ApiError(502, 'PAYMENT_GATEWAY_REFUSED', `Razorpay refused the request: ${reason}`);
  }
  return data;
}

async function createAtGateway({ id, cafeId, amountPaisa, expiresAt, preferUpi }) {
  const notes = { request: id, cafe: cafeId };
  const expiry = Math.floor(expiresAt.getTime() / 1000);

  // Razorpay switches its UPI QR on per account. Until then the payment page is used,
  // which takes UPI and cards.
  if (preferUpi && Date.now() - upiQrRefusedAt > QR_RETRY_MS) {
    try {
      const qr = await callRazorpay('POST', '/payments/qr_codes', {
        type: 'upi_qr',
        name: 'Zamorin Cafe',
        usage: 'single_use',
        fixed_amount: true,
        payment_amount: amountPaisa,
        close_by: expiry,
        notes,
      });
      return { kind: 'UPI_QR', gatewayId: qr.id, imageUrl: qr.image_url };
    } catch (err) {
      if (err.code !== 'PAYMENT_GATEWAY_REFUSED') throw err;
      upiQrRefusedAt = Date.now();
    }
  }

  const link = await callRazorpay('POST', '/payment_links', {
    amount: amountPaisa,
    currency: 'INR',
    accept_partial: false,
    description: `Cafe bill at ${cafeId}`,
    reference_id: id,
    expire_by: expiry,
    notify: { sms: false, email: false },
    reminder_enable: false,
    notes,
  });
  return { kind: 'LINK', gatewayId: link.id, payUrl: link.short_url };
}

async function createPaymentRequest({ organisationId, cafeId, amountPaisa, preferUpi, userId }) {
  const amount = Number(amountPaisa);
  if (!Number.isInteger(amount) || amount < 100) {
    throw new ApiError(400, 'INVALID_AMOUNT', 'Online payments start at ₹1.');
  }
  const id = `PR-${randomUUID()}`.slice(0, 40);
  const expiresAt = new Date(Date.now() + LIFETIME_MS);
  const atGateway = await createAtGateway({ id, cafeId, amountPaisa: amount, expiresAt, preferUpi });
  return PaymentRequest.create({
    _id: id,
    organisationId,
    cafeId,
    amountPaisa: amount,
    expiresAt,
    createdBy: userId,
    ...atGateway,
  });
}

/** Asks Razorpay for the payment behind a request: { paid, closed, paymentId, method }. */
async function readGateway(request) {
  if (request.kind === 'UPI_QR') {
    const qr = await callRazorpay('GET', `/payments/qr_codes/${encodeURIComponent(request.gatewayId)}`);
    if (!(qr.payments_count_received > 0) || qr.payments_amount_received < request.amountPaisa) {
      return { paid: false, closed: qr.status === 'closed' };
    }
    const list = await callRazorpay('GET', `/payments/qr_codes/${encodeURIComponent(request.gatewayId)}/payments`);
    return { paid: true, paymentId: list.items?.[0]?.id || request.gatewayId, method: 'upi' };
  }

  const link = await callRazorpay('GET', `/payment_links/${encodeURIComponent(request.gatewayId)}`);
  if (link.status === 'paid' && link.amount_paid >= request.amountPaisa) {
    const payment = link.payments?.[0] || {};
    return { paid: true, paymentId: payment.payment_id || request.gatewayId, method: payment.method };
  }
  return { paid: false, closed: ['expired', 'cancelled'].includes(link.status) };
}

async function refresh(request) {
  if (request.status === 'PAID') return request;
  const answer = await readGateway(request);
  if (answer.paid) {
    request.status = 'PAID';
    request.paymentId = answer.paymentId;
    request.paymentMethod = String(answer.method || '').toLowerCase() === 'upi' ? 'UPI' : 'CARD';
    request.paidAt = new Date();
    await request.save();
  } else if (answer.closed && request.status !== 'CLOSED') {
    request.status = 'CLOSED';
    await request.save();
  }
  return request;
}

async function findRequest({ organisationId, id }) {
  const request = await PaymentRequest.findOne({ _id: String(id), organisationId });
  if (!request) throw new ApiError(404, 'PAYMENT_REQUEST_NOT_FOUND', 'This payment request was not found.');
  return request;
}

/** Stops a request. If the customer paid in the meantime, it comes back as PAID. */
async function cancel(request) {
  await refresh(request);
  if (request.status !== 'WAITING') return request;
  const path = request.kind === 'UPI_QR'
    ? `/payments/qr_codes/${encodeURIComponent(request.gatewayId)}/close`
    : `/payment_links/${encodeURIComponent(request.gatewayId)}/cancel`;
  try {
    await callRazorpay('POST', path);
  } catch (err) {
    if (err.code !== 'PAYMENT_GATEWAY_REFUSED') throw err;
  }
  return refresh(request);
}

/** Payments from the last two days that no bill has used, so the money is never lost sight of. */
async function listUnused({ organisationId, cafeId }) {
  const recent = await PaymentRequest.find({
    organisationId,
    cafeId,
    billId: null,
    status: { $in: ['WAITING', 'PAID'] },
    createdAt: { $gte: new Date(Date.now() - 48 * 60 * 60 * 1000) },
  }).sort({ createdAt: -1 }).limit(20);
  const checked = await Promise.all(recent.map((request) => refresh(request).catch(() => request)));
  return checked.filter((request) => request.status === 'PAID');
}

/**
 * Ties a paid request to a bill. Called while the bill is saved, in the same transaction.
 * A retry of the same sale (same claimKey) is let through; any other second use is refused.
 */
async function claimForBill({ organisationId, cafeId, tender, billId, claimKey, session }) {
  const where = { _id: String(tender.paymentRequestId || ''), organisationId, cafeId };
  const options = session ? { session } : {};
  const claimed = await PaymentRequest.findOneAndUpdate(
    { ...where, status: 'PAID', billId: null, amountPaisa: tender.amountPaisa },
    { $set: { billId, claimKey: claimKey || null } },
    { ...options, returnDocument: 'after' }
  );
  if (claimed) return claimed;

  const existing = await PaymentRequest.findOne(where, null, options);
  if (existing && claimKey && existing.claimKey === claimKey) return existing;
  if (existing?.billId) {
    throw new ApiError(409, 'PAYMENT_ALREADY_USED', 'This payment has already been used for another bill.');
  }
  if (existing?.status === 'PAID') {
    throw new ApiError(409, 'PAYMENT_AMOUNT_DIFFERS', 'The amount paid online is not the amount on this bill.');
  }
  throw new ApiError(409, 'PAYMENT_NOT_CONFIRMED', 'Razorpay has not confirmed this payment.');
}

module.exports = {
  PROVIDER,
  isEnabled,
  createPaymentRequest,
  findRequest,
  refresh,
  cancel,
  listUnused,
  claimForBill,
};
