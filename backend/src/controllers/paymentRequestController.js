'use strict';

const payments = require('../services/paymentRequestService');
const { asyncHandler } = require('../utils/asyncHandler');
const { assertCafeAccess } = require('./posController');

const cafeOf = (value) => String(value || '').trim().toUpperCase();

function view(request) {
  return {
    id: request._id,
    cafeId: request.cafeId,
    amountPaisa: request.amountPaisa,
    status: request.status,
    payUrl: request.payUrl,
    imageUrl: request.imageUrl,
    paymentId: request.paymentId,
    paymentMethod: request.paymentMethod,
    paidAt: request.paidAt,
    used: Boolean(request.billId),
  };
}

async function findForUser(request) {
  const found = await payments.findRequest({
    organisationId: request.auth.organisationId,
    id: request.params.id,
  });
  assertCafeAccess(request, found.cafeId);
  return found;
}

/** What the till needs before it offers online payment: is it connected, and is any money waiting for a bill. */
const getStatus = asyncHandler(async (request, response) => {
  const cafeId = cafeOf(request.query.cafeId);
  assertCafeAccess(request, cafeId);
  const enabled = payments.isEnabled();
  const unused = enabled
    ? await payments.listUnused({ organisationId: request.auth.organisationId, cafeId })
    : [];
  response.json({ success: true, data: { enabled, unused: unused.map(view) } });
});

const create = asyncHandler(async (request, response) => {
  const cafeId = cafeOf(request.body?.cafeId);
  assertCafeAccess(request, cafeId);
  const created = await payments.createPaymentRequest({
    organisationId: request.auth.organisationId,
    cafeId,
    amountPaisa: request.body?.amountPaisa,
    preferUpi: request.body?.method !== 'CARD',
    userId: request.auth.userId,
  });
  response.status(201).json({ success: true, data: view(created) });
});

const read = asyncHandler(async (request, response) => {
  const found = await findForUser(request);
  response.json({ success: true, data: view(await payments.refresh(found)) });
});

const cancel = asyncHandler(async (request, response) => {
  const found = await findForUser(request);
  response.json({ success: true, data: view(await payments.cancel(found)) });
});

module.exports = { getStatus, create, read, cancel };
