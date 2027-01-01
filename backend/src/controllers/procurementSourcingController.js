'use strict';

const { asyncHandler } = require('../utils/asyncHandler');
const { ApiError } = require('../utils/ApiError');
const { SupplierRfq, SupplierAgreement, VendorReturn } = require('../models/ProcurementSourcing');
const { PurchaseRequisition } = require('../models/PurchaseRequisition');
const { PurchaseOrder } = require('../models/PurchaseOrder');
const { GlobalInventoryItem } = require('../models/GlobalInventoryItem');
const { InventoryLot } = require('../models/InventoryLot');
const { Vendor } = require('../models/Vendor');
const { APInvoice } = require('../models/APInvoice');
const { SequenceCounter } = require('../models/SequenceCounter');
const { InventoryLotService } = require('../services/inventoryLotService');
const vendorLedgerService = require('../services/vendorLedgerService');
const { recordRequestAudit } = require('../services/auditService');

const LIST_LIMIT = 200;
const upper = (value) => String(value || '').trim().toUpperCase();
const text = (value) => String(value || '').trim();
const isDay = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value || '');
const fail = (status, code, message) => { throw new ApiError(status, code, message); };
const send = (request, response, data, status = 200) =>
  response.status(status).json({ success: true, data, correlationId: request.correlationId || null });
const today = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);

function canUseCafe(request, cafeId) {
  return request.auth.role === 'MASTER' || (request.auth.assignedCafeIds || []).map(upper).includes(cafeId);
}

function requireCafe(request, value) {
  const cafeId = upper(value);
  if (!cafeId || cafeId === 'ALL') fail(400, 'CAFE_ID_REQUIRED', 'Choose a café.');
  if (!canUseCafe(request, cafeId)) fail(403, 'CAFE_ACCESS_DENIED', 'You do not have access to this café.');
  return cafeId;
}

function cafeFilter(request) {
  const wanted = upper(request.query.cafeId);
  if (wanted && wanted !== 'ALL') return { cafeId: requireCafe(request, wanted) };
  return request.auth.role === 'MASTER' ? {} : { cafeId: { $in: (request.auth.assignedCafeIds || []).map(upper) } };
}

const nextId = (organisationId, sequenceKey, prefix) =>
  SequenceCounter.generateId({ organisationId, sequenceKey, prefix, minimumDigits: 4 });

const audit = (request, action, entityType, entityId, cafeId, after) =>
  recordRequestAudit({ request, module: 'PROCUREMENT', action, entityType, entityId, cafeId, after });

async function requireVendor(organisationId, vendorId) {
  const vendor = await Vendor.findOne({ organisationId, vendorId: upper(vendorId), status: 'ACTIVE' }).select('vendorId name').lean();
  return vendor || fail(404, 'VENDOR_NOT_FOUND', 'Choose an active supplier.');
}

/** Master approves or rejects a café's purchase request. */
const decideRequisition = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const approve = request.body?.approve === true;
  const reason = text(request.body?.reason);
  if (!approve && !reason) fail(400, 'REASON_REQUIRED', 'Write why the request is rejected.');
  const set = approve
    ? { status: 'APPROVED', approvedByUserId: userId, approvedAt: new Date() }
    : { status: 'REJECTED', rejectedByUserId: userId, rejectedAt: new Date(), rejectionReason: reason };
  const requisitionId = upper(request.params.requisitionId);
  const requisition = await PurchaseRequisition.findOneAndUpdate(
    { organisationId, requisitionId, status: 'SUBMITTED' }, { $set: set }, { returnDocument: 'after', runValidators: true }
  ).lean();
  if (!requisition) {
    if (!(await PurchaseRequisition.exists({ organisationId, requisitionId }))) fail(404, 'NOT_FOUND', 'Purchase request not found.');
    fail(409, 'ALREADY_DECIDED', 'This request was already decided.');
  }
  await audit(request, approve ? 'APPROVE_PURCHASE_REQUISITION' : 'REJECT_PURCHASE_REQUISITION', 'PURCHASE_REQUISITION',
    requisitionId, requisition.cafeId, { status: requisition.status, reason });
  return send(request, response, { requisition });
});

// ── Price requests ───────────────────────────────────────────────────────────
const rfqView = (rfq) => {
  const lowest = rfq.quotes.length ? Math.min(...rfq.quotes.map((quote) => quote.totalPaisa)) : null;
  return {
    ...rfq,
    invitedVendorsCount: rfq.vendors.length,
    responsesCount: rfq.quotes.length,
    lowestQuotationPaise: lowest,
  };
};

const listRfqs = asyncHandler(async (request, response) => {
  const rows = await SupplierRfq.find({ organisationId: request.auth.organisationId, ...cafeFilter(request) })
    .sort({ createdAt: -1 }).limit(LIST_LIMIT).lean();
  return send(request, response, { rfqs: rows.map(rfqView) });
});

const createRfq = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const body = request.body || {};
  const cafeId = requireCafe(request, body.cafeId);
  if (!text(body.title)) fail(400, 'VALIDATION_ERROR', 'RFQ title is required.');
  if (!isDay(body.deadline) || body.deadline < today()) fail(400, 'VALIDATION_ERROR', 'Choose an answer date from today onwards.');
  const wanted = (Array.isArray(body.items) ? body.items : []).map((row) => ({ itemId: upper(row.itemId), quantity: Number(row.quantity) }));
  const vendorIds = [...new Set((Array.isArray(body.invitedVendorIds) ? body.invitedVendorIds : []).map(upper).filter(Boolean))];
  if (!wanted.length || wanted.length > 100 || wanted.some((row) => !(row.quantity > 0))) fail(400, 'VALIDATION_ERROR', 'Add at least one item with a quantity.');
  if (new Set(wanted.map((row) => row.itemId)).size !== wanted.length) fail(400, 'VALIDATION_ERROR', 'Each item can be listed once.');
  if (!vendorIds.length || vendorIds.length > 50) fail(400, 'VALIDATION_ERROR', 'Choose at least one supplier.');

  const [items, vendors] = await Promise.all([
    GlobalInventoryItem.find({ organisationId, itemId: { $in: wanted.map((row) => row.itemId) }, status: 'ACTIVE' }).select('itemId name baseUnit').lean(),
    Vendor.find({ organisationId, vendorId: { $in: vendorIds }, status: 'ACTIVE' }).select('vendorId name').lean(),
  ]);
  if (items.length !== wanted.length) fail(400, 'ITEM_NOT_FOUND', 'One of the items is no longer active.');
  if (vendors.length !== vendorIds.length) fail(400, 'VENDOR_NOT_FOUND', 'One of the suppliers is no longer active.');
  const byId = new Map(items.map((item) => [item.itemId, item]));

  const rfq = await SupplierRfq.create({
    organisationId,
    rfqId: await nextId(organisationId, 'SUPPLIER_RFQ', 'RFQ'),
    cafeId,
    title: text(body.title),
    deadline: body.deadline,
    items: wanted.map((row) => ({ ...row, itemName: byId.get(row.itemId).name, unit: byId.get(row.itemId).baseUnit })),
    vendors: vendors.map((vendor) => ({ vendorId: vendor.vendorId, vendorName: vendor.name })),
    createdByUserId: userId,
  });
  await audit(request, 'CREATE_RFQ', 'RFQ', rfq.rfqId, cafeId, { title: rfq.title, vendorIds });
  return send(request, response, { rfq: rfqView(rfq.toObject()) }, 201);
});

async function openRfq(request) {
  const rfq = await SupplierRfq.findOne({ organisationId: request.auth.organisationId, rfqId: upper(request.params.rfqId) });
  if (!rfq) fail(404, 'NOT_FOUND', 'Price request not found.');
  requireCafe(request, rfq.cafeId);
  if (rfq.status !== 'OPEN') fail(409, 'ALREADY_DECIDED', 'This price request is closed.');
  return rfq;
}

/** Records what one supplier answered. A later answer from the same supplier replaces the earlier one. */
const recordRfqQuote = asyncHandler(async (request, response) => {
  const rfq = await openRfq(request);
  const vendorId = upper(request.body?.vendorId);
  if (!rfq.vendors.some((vendor) => vendor.vendorId === vendorId)) fail(400, 'VENDOR_NOT_INVITED', 'This supplier was not asked.');
  const given = new Map((Array.isArray(request.body?.prices) ? request.body.prices : []).map((row) => [upper(row.itemId), Number(row.unitPricePaisa)]));
  const prices = rfq.items.map((item) => ({ itemId: item.itemId, unitPricePaisa: given.get(item.itemId) }));
  if (prices.some((row) => !Number.isInteger(row.unitPricePaisa) || row.unitPricePaisa <= 0)) fail(400, 'VALIDATION_ERROR', 'Enter a price for every item.');
  const totalPaisa = Math.round(rfq.items.reduce((sum, item, index) => sum + item.quantity * prices[index].unitPricePaisa, 0));
  rfq.quotes = [
    ...rfq.quotes.filter((quote) => quote.vendorId !== vendorId),
    { vendorId, prices, totalPaisa, notes: text(request.body?.notes), recordedByUserId: request.auth.userId },
  ];
  await rfq.save();
  await audit(request, 'RECORD_RFQ_QUOTE', 'RFQ', rfq.rfqId, rfq.cafeId, { vendorId, totalPaisa });
  return send(request, response, { rfq: rfqView(rfq.toObject()) });
});

/** Chooses the supplier, or cancels the request when no supplier is given. */
const closeRfq = asyncHandler(async (request, response) => {
  const rfq = await openRfq(request);
  const vendorId = upper(request.body?.vendorId);
  if (vendorId && !rfq.quotes.some((quote) => quote.vendorId === vendorId)) fail(400, 'NO_QUOTE', 'Record this supplier’s prices first.');
  rfq.status = vendorId ? 'AWARDED' : 'CANCELLED';
  rfq.awardedVendorId = vendorId || null;
  await rfq.save();
  await audit(request, vendorId ? 'AWARD_RFQ' : 'CANCEL_RFQ', 'RFQ', rfq.rfqId, rfq.cafeId, { status: rfq.status, vendorId });
  return send(request, response, { rfq: rfqView(rfq.toObject()) });
});

// ── Standing agreements ──────────────────────────────────────────────────────
const listAgreements = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const agreements = await SupplierAgreement.find({ organisationId }).sort({ createdAt: -1 }).limit(LIST_LIMIT).lean();
  let orders = [];
  if (agreements.length) {
    orders = await PurchaseOrder.aggregate([
      { $match: {
        organisationId,
        vendorId: { $in: [...new Set(agreements.map((row) => row.vendorId))] },
        status: { $nin: ['DRAFT', 'CANCELLED'] },
        orderDate: {
          $gte: agreements.reduce((low, row) => (row.validFrom < low ? row.validFrom : low), '9999-12-31'),
          $lte: agreements.reduce((high, row) => (row.validTo > high ? row.validTo : high), '0000-01-01'),
        },
      } },
      { $group: { _id: { vendorId: '$vendorId', day: '$orderDate' }, paisa: { $sum: '$totalPaisa' } } },
    ]);
  }
  const now = today();
  return send(request, response, {
    agreements: agreements.map((row) => ({
      ...row,
      orderedPaisa: orders
        .filter((order) => order._id.vendorId === row.vendorId && order._id.day >= row.validFrom && order._id.day <= row.validTo)
        .reduce((sum, order) => sum + order.paisa, 0),
      status: row.status === 'ACTIVE' && row.validTo < now ? 'EXPIRED' : row.status,
    })),
  });
});

const createAgreement = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const { vendorId, title, validFrom, validTo, limitPaisa, notes } = request.body || {};
  const vendor = await requireVendor(organisationId, vendorId);
  if (!text(title)) fail(400, 'VALIDATION_ERROR', 'Write what the agreement covers.');
  if (!isDay(validFrom) || !isDay(validTo) || validTo <= validFrom) fail(400, 'VALIDATION_ERROR', 'The end date must be after the start date.');
  if (!Number.isInteger(limitPaisa) || limitPaisa <= 0) fail(400, 'VALIDATION_ERROR', 'Enter the agreed value.');
  const agreement = await SupplierAgreement.create({
    organisationId,
    agreementId: await nextId(organisationId, 'SUPPLIER_AGREEMENT', 'BPA'),
    vendorId: vendor.vendorId,
    vendorName: vendor.name,
    title: text(title),
    validFrom,
    validTo,
    limitPaisa,
    notes: text(notes),
    createdByUserId: userId,
  });
  await audit(request, 'CREATE_SUPPLIER_AGREEMENT', 'SUPPLIER_AGREEMENT', agreement.agreementId, null, { vendorId: vendor.vendorId, limitPaisa });
  return send(request, response, { agreement }, 201);
});

const endAgreement = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const agreement = await SupplierAgreement.findOneAndUpdate(
    { organisationId, agreementId: upper(request.params.agreementId), status: 'ACTIVE' }, { $set: { status: 'ENDED' } }, { returnDocument: 'after' }
  ).lean();
  if (!agreement) fail(404, 'NOT_FOUND', 'No active agreement with this number.');
  await audit(request, 'END_SUPPLIER_AGREEMENT', 'SUPPLIER_AGREEMENT', agreement.agreementId, null, { status: 'ENDED' });
  return send(request, response, { agreement });
});

// ── Goods sent back ──────────────────────────────────────────────────────────
const listReturns = asyncHandler(async (request, response) => {
  const returns = await VendorReturn.find({ organisationId: request.auth.organisationId, ...cafeFilter(request) })
    .sort({ createdAt: -1 }).limit(LIST_LIMIT).lean();
  return send(request, response, { returns });
});

/** Sends a whole stock batch back: the stock goes down at once and a credit is expected from the supplier. */
const createReturn = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const { lotId, vendorId, reason, valuePaisa } = request.body || {};
  const cafeId = requireCafe(request, request.body?.cafeId);
  if (!text(reason)) fail(400, 'REASON_REQUIRED', 'Write why the goods go back.');
  if (!Number.isInteger(valuePaisa) || valuePaisa < 0) fail(400, 'VALIDATION_ERROR', 'Enter the value of the goods.');
  const lot = await InventoryLot.findOne({ organisationId, cafeId, lotId: upper(lotId) }).lean();
  if (!lot || !(lot.quantityBase > 0)) fail(404, 'LOT_NOT_FOUND', 'Choose a batch that is still in stock.');
  const vendor = await requireVendor(organisationId, lot.vendorId || vendorId);
  const item = await GlobalInventoryItem.findOne({ organisationId, itemId: lot.itemId }).select('name baseUnit').lean();
  const returnId = await nextId(organisationId, 'VENDOR_RETURN', 'RTV');

  await InventoryLotService.disposeLot({
    organisationId, cafeId, lotId: lot.lotId, dispositionStatus: 'RETURN_TO_VENDOR', dispositionReason: `${returnId}: ${text(reason)}`, userId,
  });
  const record = await VendorReturn.create({
    organisationId,
    returnId,
    cafeId,
    vendorId: vendor.vendorId,
    vendorName: vendor.name,
    lotId: lot.lotId,
    itemId: lot.itemId,
    itemName: item?.name || lot.itemId,
    quantity: lot.quantityBase,
    unit: item?.baseUnit || lot.unit,
    purchaseOrderId: lot.procurementReference || '',
    reason: text(reason),
    valuePaisa,
    createdByUserId: userId,
  });
  await audit(request, 'RETURN_TO_VENDOR', 'VENDOR_RETURN', returnId, cafeId, { lotId: lot.lotId, quantity: lot.quantityBase, valuePaisa });
  return send(request, response, { return: record }, 201);
});

/** Open bills of the supplier that a credit note can be set against. */
const listReturnBills = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const record = await VendorReturn.findOne({ organisationId, returnId: upper(request.params.returnId) }).lean();
  if (!record) fail(404, 'NOT_FOUND', 'Return not found.');
  const bills = await APInvoice.find({ organisationId, vendorId: record.vendorId, outstandingPayableAmountPaisa: { $gt: 0 } })
    .select('invoiceId supplierInvoiceNumber outstandingPayableAmountPaisa').sort({ createdAt: -1 }).limit(50).lean();
  return send(request, response, { bills });
});

/** Master settles the return: a credit note against an open bill, or no credit. */
const settleReturn = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const creditNoteNumber = text(request.body?.creditNoteNumber);
  const invoiceId = text(request.body?.invoiceId);
  const key = { organisationId, returnId: upper(request.params.returnId) };
  if (Boolean(creditNoteNumber) !== Boolean(invoiceId)) fail(400, 'VALIDATION_ERROR', 'Enter the credit note number and choose the bill.');
  const creditPaisa = request.body?.creditPaisa === undefined ? null : Number(request.body.creditPaisa);
  if (invoiceId && creditPaisa !== null && !(Number.isInteger(creditPaisa) && creditPaisa > 0)) fail(400, 'VALIDATION_ERROR', 'Enter the amount on the credit note.');
  // Claimed first, so two people cannot both apply the same credit.
  const record = await VendorReturn.findOneAndUpdate(
    { ...key, status: 'CREDIT_EXPECTED' },
    { $set: { status: invoiceId ? 'CREDIT_RECEIVED' : 'NO_CREDIT', creditNoteNumber, settledAt: new Date(), settledByUserId: userId } },
    { returnDocument: 'after' }
  ).lean();
  if (!record) fail(409, 'ALREADY_DECIDED', 'This return is already settled.');
  if (invoiceId) {
    try {
      await vendorLedgerService.applyVendorCreditNote({
        organisationId, vendorId: record.vendorId, invoiceId, creditNoteId: creditNoteNumber,
        amountPaisa: creditPaisa ?? record.valuePaisa, reason: `Goods returned, ${record.returnId}`, auth: request.auth,
      });
    } catch (error) {
      await VendorReturn.updateOne(key, { $set: { status: 'CREDIT_EXPECTED', creditNoteNumber: '', settledAt: null, settledByUserId: null } });
      throw error;
    }
    if (creditPaisa !== null) {
      await VendorReturn.updateOne(key, { $set: { creditPaisa } });
      record.creditPaisa = creditPaisa;
    }
  }
  await audit(request, 'SETTLE_VENDOR_RETURN', 'VENDOR_RETURN', record.returnId, record.cafeId, { status: record.status, creditNoteNumber, invoiceId });
  return send(request, response, { return: record });
});

module.exports = {
  decideRequisition, listRfqs, createRfq, recordRfqQuote, closeRfq,
  listAgreements, createAgreement, endAgreement,
  listReturns, createReturn, listReturnBills, settleReturn,
};
