'use strict';

const crypto = require('crypto');
const { resolveCafeGstin, resolveCafeFssai, isSampleLegalName, COMPANY_LEGAL_NAME } = require('./cafeTaxIdentity');

const text = (value) => (typeof value === 'string' ? value.trim() : '');

/** The address to print for a café, or '' when none has been entered. */
function formatCafeAddress(cafe) {
  const branded = text(cafe?.branding?.addressText);
  if (branded) return branded;
  const a = cafe?.address;
  if (typeof a === 'string') return a.trim();
  if (!a) return '';
  const door = [text(a.doorNumber), text(a.unit), text(a.building)].filter(Boolean).join(', ');
  const parts = [
    ...new Set([door, text(a.line1), text(a.street), text(a.line2), text(a.area), text(a.city), text(a.state)].filter(Boolean)),
  ];
  const pin = text(a.pinCode) || text(a.pincode);
  return [parts.join(', '), pin].filter(Boolean).join(' - ');
}

/** What a café prints at the top of its bills. Anything not entered stays blank. */
function cafePrintIdentity(cafe) {
  const branding = cafe?.branding || {};
  const legalName =
    text(cafe?.identity?.registeredBusinessName) || text(cafe?.legalName) || text(branding.legalEntityName) || COMPANY_LEGAL_NAME;
  return {
    tradeName: text(cafe?.displayName) || text(cafe?.name) || text(branding.tradeName) || 'Zamorin Café',
    legalName: isSampleLegalName(legalName) ? COMPANY_LEGAL_NAME : legalName,
    address: formatCafeAddress(cafe),
    phone: text(branding.phoneText) || text(cafe?.contacts?.primaryPhone) || text(cafe?.contactPhone),
    email: text(branding.emailText) || text(cafe?.contacts?.email),
    gstin: resolveCafeGstin(cafe),
    fssai: resolveCafeFssai(cafe),
  };
}

function signBill(bill) {
  const secret = process.env.JWT_ACCESS_SECRET;
  if (!secret || !bill?.billId) return '';
  return crypto
    .createHmac('sha256', secret)
    .update(`invoice-link|${bill.organisationId || ''}|${bill.billId}`)
    .digest('hex')
    .slice(0, 24);
}

/** A reference a customer can open without signing in. It cannot be guessed from the bill number. */
function publicInvoiceRef(bill) {
  const signature = signBill(bill);
  return signature ? `${bill.billId}.${signature}` : '';
}

function publicInvoiceUrl(bill) {
  const ref = publicInvoiceRef(bill);
  const origin = String(process.env.PUBLIC_APP_ORIGIN || '').trim().replace(/\/+$/, '');
  return ref && origin ? `${origin}/qr/v1/inv/${ref}` : '';
}

function readPublicInvoiceRef(ref) {
  const match = /^([A-Za-z0-9_-]{1,80})\.([0-9a-f]{24})$/.exec(String(ref || '').trim());
  return match ? { billId: match[1], signature: match[2] } : null;
}

function isPublicInvoiceSignatureValid(bill, signature) {
  const expected = signBill(bill);
  return Boolean(expected) && expected.length === String(signature).length &&
    crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(String(signature)));
}

/** Adds the café's printed details and the customer link to a bill about to be shown or printed. */
function withPrintIdentity(bill, cafe) {
  if (!bill) return bill;
  const identity = cafePrintIdentity(cafe);
  return {
    ...bill,
    cafeName: bill.cafeName || (cafe ? identity.tradeName : undefined),
    cafeLegalName: identity.legalName,
    cafeAddress: identity.address,
    cafePhone: identity.phone,
    cafeEmail: identity.email,
    cafeFssai: identity.fssai,
    publicInvoiceRef: publicInvoiceRef(bill),
  };
}

module.exports = {
  formatCafeAddress,
  cafePrintIdentity,
  publicInvoiceRef,
  publicInvoiceUrl,
  readPublicInvoiceRef,
  isPublicInvoiceSignatureValid,
  withPrintIdentity,
};
