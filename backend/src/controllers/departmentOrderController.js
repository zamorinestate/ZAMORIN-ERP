'use strict';

/**
 * DEPARTMENT / INSTITUTIONAL ORDER CONTROLLER (SCREEN 007)
 *
 * Authoritative Institutional Order Lifecycle Management:
 *   - Overview KPIs & 7-Day Forecasting
 *   - Institutional Order Register & 360 Detail
 *   - New Order Wizard with Duplicate Detection
 *   - Immutable Revisions & Change Tracking
 *   - Fulfilment Confirmation & Receiving Proof
 *   - Credit Visibility & Partial Settlements
 *   - Quotes Intake & Conversion
 *   - Three-Way Reconciliation & Integrity Verification
 */

const {
  DepartmentOrder,
  ORDER_CATEGORIES,
  ORDER_STATUSES,
  FULFILMENT_STATUSES,
  CREDIT_STATUSES,
} = require('../models/DepartmentOrder');

const { InstitutionalQuote } = require('../models/InstitutionalQuote');
const { InstitutionalAccount } = require('../models/InstitutionalAccount');
const { SequenceCounter } = require('../models/SequenceCounter');
const { asyncHandler } = require('../utils/asyncHandler');
const { ApiError } = require('../utils/ApiError');
const { recordRequestAudit } = require('../services/auditService');
const { resolveEffectiveCafeScope } = require('../utils/cafeScope');
const { Cafe } = require('../models/Cafe');
const { resolveCafeGstin } = require('../utils/cafeTaxIdentity');

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const PAYMENT_TERM_CYCLES = { PER_ORDER: 7, WEEKLY: 15, MONTHLY: 30 };

/** The café must be named and must exist. Guessing one would bill the wrong outlet. */
async function requireCafe(request, cafeId) {
  const normCafeId =
    normalizeId(cafeId) ||
    resolveEffectiveCafeScope(request) ||
    (request.auth.assignedCafeIds?.length === 1 ? normalizeId(request.auth.assignedCafeIds[0]) : '');
  if (!normCafeId) {
    throw new ApiError(400, 'CAFE_REQUIRED', 'Choose the café that will prepare this.');
  }
  assertCafeAccess(request, normCafeId);
  const cafe = await Cafe.findOne({ cafeId: normCafeId, organisationId: request.auth.organisationId })
    .select('cafeId name gstin registrations taxAndCommercial status')
    .lean();
  if (!cafe) {
    throw new ApiError(404, 'CAFE_NOT_FOUND', `Café ${normCafeId} does not exist.`);
  }
  return cafe;
}

/** GST is added only when the café has a GSTIN, the same rule the till follows. */
function gstRateFor(cafe) {
  return resolveCafeGstin(cafe) ? 0.05 : 0;
}

function priceItems(items) {
  let subtotalPaisa = 0;
  const lines = items.map((item) => {
    const name = typeof item?.name === 'string' ? item.name.trim() : '';
    const quantity = Number(item?.quantity);
    const unitPricePaisa = Math.round(Number(item?.unitPricePaisa));
    if (!name || !(quantity > 0) || !(unitPricePaisa >= 0)) {
      throw new ApiError(400, 'INVALID_ITEM', 'Every item needs a name, a quantity above zero and a price.');
    }
    const totalPaisa = Math.round(quantity * unitPricePaisa);
    subtotalPaisa += totalPaisa;
    return {
      menuItemId: item.menuItemId || null,
      name,
      quantity,
      unit: item.unit || 'units',
      unitPricePaisa,
      totalPaisa,
      isSpecialItem: Boolean(item.isSpecialItem),
      notes: item.notes || '',
    };
  });
  return { lines, subtotalPaisa };
}

function normalizeId(value) {
  return typeof value === 'string' ? value.trim().toUpperCase() : '';
}

function getIstBusinessDate(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

function parsePositiveInteger(value, fallback, maximum) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, maximum);
}

function assertCafeAccess(request, cafeId) {
  if (!cafeId) return;
  if (request.auth.role === 'MASTER' || request.auth.role === 'OWNER') return;
  const effectiveCafe = resolveEffectiveCafeScope(request);
  if (effectiveCafe && effectiveCafe !== cafeId.trim().toUpperCase()) {
    throw new ApiError(
      403,
      'CAFE_ACCESS_DENIED',
      'You do not have access to this café.'
    );
  }
}

/**
 * 1. GET OVERVIEW & CONTROL STRIP
 */
const getDepartmentOrdersOverview = asyncHandler(async (request, response) => {
  const organisationId = request.auth.organisationId;
  const today = getIstBusinessDate();
  const effectiveCafe = resolveEffectiveCafeScope(request);

  const filter = { organisationId };
  if (effectiveCafe) {
    filter.cafeId = effectiveCafe;
  } else if (request.query.cafeId && request.query.cafeId !== 'ALL') {
    filter.cafeId = request.query.cafeId.trim().toUpperCase();
  }

  const allOrders = await DepartmentOrder.find(filter)
    .select('orderId cafeId institutionName departmentName orderDate fulfilmentDate totalPaisa settledPaisa orderStatus fulfilmentStatus creditStatus poNumber headcount')
    .lean();

  let outstandingCreditPaisa = 0;
  let settledThisMonthPaisa = 0;
  let todayOrdersCount = 0;
  let upcoming7DaysCount = 0;
  let awaitingApprovalCount = 0;
  let overduePaisa = 0;
  let poWarningsCount = 0;

  const next7DaysMap = {};
  for (let i = 0; i < 7; i++) {
    const d = new Date();
    d.setDate(d.getDate() + i);
    const dateStr = getIstBusinessDate(d);
    next7DaysMap[dateStr] = { date: dateStr, count: 0, totalPaisa: 0 };
  }

  const currentYearMonth = today.slice(0, 7);

  allOrders.forEach((o) => {
    if (['CANCELLED', 'DRAFT'].includes(o.orderStatus)) return;
    const balance = Math.max(0, (o.totalPaisa || 0) - (o.settledPaisa || 0));
    if (balance > 0) {
      outstandingCreditPaisa += balance;
      if (o.creditStatus === 'OVERDUE') overduePaisa += balance;
    }

    if (o.settledPaisa > 0 && o.orderDate && o.orderDate.startsWith(currentYearMonth)) {
      settledThisMonthPaisa += o.settledPaisa;
    }

    if (o.fulfilmentDate === today) {
      todayOrdersCount++;
    }

    if (next7DaysMap[o.fulfilmentDate]) {
      next7DaysMap[o.fulfilmentDate].count++;
      next7DaysMap[o.fulfilmentDate].totalPaisa += o.totalPaisa || 0;
      upcoming7DaysCount++;
    }

    if (o.orderStatus === 'AWAITING_APPROVAL') {
      awaitingApprovalCount++;
    }

    if (!o.poNumber && (o.totalPaisa || 0) > 1000000) {
      poWarningsCount++;
    }
  });

  return response.status(200).json({
    success: true,
    data: {
      kpis: {
        outstandingCreditPaisa,
        settledThisMonthPaisa,
        activeOrdersCount: allOrders.length,
        upcoming7DaysCount,
        awaitingApprovalCount,
        overduePaisa,
      },
      controlStrip: {
        todayOrders: todayOrdersCount,
        next7Days: upcoming7DaysCount,
        awaitingApproval: awaitingApprovalCount,
        overduePaisa,
        poWarnings: poWarningsCount,
        monthEndIssues: 0,
      },
      upcoming7Days: Object.values(next7DaysMap),
      totalOrders: allOrders.length,
    },
    correlationId: request.correlationId || null,
  });
});

/**
 * 2. LIST DEPARTMENT ORDERS (WITH ADVANCED SEARCH & FILTER)
 */
const listDepartmentOrders = asyncHandler(async (request, response) => {
  const page = parsePositiveInteger(request.query.page, 1, 1000);
  const limit = parsePositiveInteger(request.query.limit, 25, 100);
  const skip = (page - 1) * limit;

  const filter = { organisationId: request.auth.organisationId };
  const { cafeId, orderStatus, fulfilmentStatus, creditStatus, search, dateFrom, dateTo } = request.query;

  if (cafeId) {
    const normCafeId = normalizeId(cafeId);
    assertCafeAccess(request, normCafeId);
    filter.cafeId = normCafeId;
  } else if (!['MASTER', 'OWNER'].includes(request.auth.role)) {
    filter.cafeId = { $in: request.auth.assignedCafeIds };
  }

  if (orderStatus && ORDER_STATUSES.includes(orderStatus.toUpperCase())) {
    filter.orderStatus = orderStatus.toUpperCase();
  }
  if (fulfilmentStatus && FULFILMENT_STATUSES.includes(fulfilmentStatus.toUpperCase())) {
    filter.fulfilmentStatus = fulfilmentStatus.toUpperCase();
  }
  if (creditStatus && CREDIT_STATUSES.includes(creditStatus.toUpperCase())) {
    filter.creditStatus = creditStatus.toUpperCase();
  }

  if (dateFrom || dateTo) {
    filter.fulfilmentDate = {};
    if (dateFrom) filter.fulfilmentDate.$gte = dateFrom;
    if (dateTo) filter.fulfilmentDate.$lte = dateTo;
  }

  if (search && search.trim()) {
    const s = search.trim().slice(0, 80).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(s, 'i');
    filter.$or = [
      { orderId: regex },
      { institutionName: regex },
      { departmentName: regex },
      { careOfContact: regex },
      { poNumber: regex },
    ];
  }

  const [orders, total] = await Promise.all([
    DepartmentOrder.find(filter)
      .select('-__v -version')
      .sort({ fulfilmentDate: -1, createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    DepartmentOrder.countDocuments(filter),
  ]);

  return response.status(200).json({
    success: true,
    data: {
      orders,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    },
    correlationId: request.correlationId || null,
  });
});

/**
 * 3. GET SINGLE DEPARTMENT ORDER (360 DETAIL)
 */
const getDepartmentOrder = asyncHandler(async (request, response) => {
  const orderId = normalizeId(request.params.orderId);
  const order = await DepartmentOrder.findOne({
    orderId,
    organisationId: request.auth.organisationId,
  }).lean();

  if (!order) {
    throw new ApiError(404, 'ORDER_NOT_FOUND', `Department order ${orderId} does not exist.`);
  }

  assertCafeAccess(request, order.cafeId);

  const balancePaisa = Math.max(0, (order.totalPaisa || 0) - (order.settledPaisa || 0));

  // Determine allowed actions
  const isMaster = request.auth.role === 'MASTER';
  const isPrimary = isMaster && request.auth.masterAuthority === 'PRIMARY';
  const isClosed = order.orderStatus === 'CLOSED' || order.orderStatus === 'CANCELLED';

  const allowedActions = {
    canEditDraft: order.orderStatus === 'DRAFT',
    canRevise: ['CONFIRMED', 'SCHEDULED', 'IN_FULFILMENT'].includes(order.orderStatus),
    canConfirmFulfilment: ['CONFIRMED', 'SCHEDULED', 'IN_FULFILMENT'].includes(order.orderStatus),
    canRecordSettlement: balancePaisa > 0 && !isClosed,
    canClose: order.fulfilmentStatus === 'FULFILLED' && balancePaisa === 0 && !isClosed,
    canReopen: isClosed && isPrimary,
    canCancel: !isClosed && order.fulfilmentStatus !== 'FULFILLED',
  };

  return response.status(200).json({
    success: true,
    data: {
      order,
      balancePaisa,
      allowedActions,
    },
    correlationId: request.correlationId || null,
  });
});

/**
 * 4. CREATE NEW DEPARTMENT ORDER (WIZARD SUBMISSION WITH DUPLICATE DETECTION)
 */
const createDepartmentOrder = asyncHandler(async (request, response) => {
  const {
    cafeId,
    institutionName,
    departmentName,
    careOfContact,
    requesterName,
    requesterContact,
    approverName,
    poNumber,
    costCentre,
    orderCategory,
    orderDate,
    fulfilmentDate,
    requestedTime,
    promisedTimeWindow,
    fulfilmentType,
    deliveryLocation,
    headcount,
    items,
    notes,
    isDraft,
    quoteId,
  } = request.body;

  if (!institutionName || !departmentName || (!quoteId && (!Array.isArray(items) || items.length === 0))) {
    throw new ApiError(400, 'INVALID_ORDER_PAYLOAD', 'Institution, department, and at least one item are required.');
  }

  const cafe = await requireCafe(request, cafeId);
  const normCafeId = cafe.cafeId;

  const businessDate = orderDate || getIstBusinessDate();
  const fulDate = fulfilmentDate || businessDate;

  if (!DATE_ONLY.test(businessDate) || !DATE_ONLY.test(fulDate)) {
    throw new ApiError(400, 'INVALID_DATE', 'Dates must be in the form YYYY-MM-DD.');
  }

  let quote = null;
  if (quoteId) {
    quote = await InstitutionalQuote.findOne({
      quoteId: normalizeId(quoteId),
      organisationId: request.auth.organisationId,
    });
    if (!quote) throw new ApiError(404, 'QUOTE_NOT_FOUND', `Quote ${quoteId} does not exist.`);
    assertCafeAccess(request, quote.cafeId);
    if (quote.convertedOrderId || !['DRAFT', 'SENT'].includes(quote.status)) {
      throw new ApiError(409, 'QUOTE_NOT_OPEN', `Quote ${quote.quoteId} is already ${quote.convertedOrderId ? `order ${quote.convertedOrderId}` : quote.status.toLowerCase()}.`);
    }
  }

  const { lines: processedItems, subtotalPaisa } = priceItems(quote ? quote.items : items);
  const taxPaisa = Math.round(subtotalPaisa * gstRateFor(cafe));
  const totalPaisa = subtotalPaisa + taxPaisa;

  // Duplicate warning detection
  const possibleDuplicate = await DepartmentOrder.findOne({
    organisationId: request.auth.organisationId,
    institutionName: institutionName.trim(),
    fulfilmentDate: fulDate,
    totalPaisa: { $gte: totalPaisa * 0.9, $lte: totalPaisa * 1.1 },
    orderStatus: { $ne: 'CANCELLED' },
  }).select('orderId totalPaisa fulfilmentDate').lean();

  // Generate sequence DO-YYYY-XXXX
  const prefix = `DO-${getIstBusinessDate().slice(0, 4)}`;
  const orderId = await SequenceCounter.generateId({
    organisationId: request.auth.organisationId,
    sequenceKey: prefix,
    prefix,
    minimumDigits: 4,
  });

  const initialStatus = isDraft ? 'DRAFT' : 'CONFIRMED';
  const initialFulfilmentStatus = isDraft ? 'SCHEDULED' : 'SCHEDULED';

  const newOrder = await DepartmentOrder.create({
    orderId,
    organisationId: request.auth.organisationId,
    cafeId: normCafeId,
    institutionName: institutionName.trim(),
    departmentName: departmentName.trim(),
    careOfContact: careOfContact ? careOfContact.trim() : '',
    requesterName: requesterName ? requesterName.trim() : '',
    requesterContact: requesterContact ? requesterContact.trim() : '',
    approverName: approverName ? approverName.trim() : '',
    poNumber: poNumber ? poNumber.trim().toUpperCase() : '',
    costCentre: costCentre ? costCentre.trim() : '',
    orderCategory: orderCategory || 'CONFERENCE',
    orderDate: businessDate,
    fulfilmentDate: fulDate,
    requestedTime: requestedTime || '10:00',
    promisedTimeWindow: promisedTimeWindow || '09:50 - 10:10',
    fulfilmentType: fulfilmentType || 'DELIVERY',
    deliveryLocation: deliveryLocation || {},
    headcount: {
      estimated: Number(headcount?.estimated) || 0,
      guaranteed: Number(headcount?.guaranteed) || 0,
      final: Number(headcount?.final) || Number(headcount?.estimated) || 0,
      actual: 0,
    },
    items: processedItems,
    subtotalPaisa,
    taxPaisa,
    totalPaisa,
    settledPaisa: 0,
    orderStatus: initialStatus,
    fulfilmentStatus: initialFulfilmentStatus,
    creditStatus: 'CREDIT_OPEN',
    notes: {
      internalNotes: notes?.internalNotes || '',
      institutionNotes: notes?.institutionNotes || '',
    },
    requestedByUserId: request.auth.userId,
  });

  if (quote) {
    quote.status = 'ACCEPTED';
    quote.convertedOrderId = orderId;
    await quote.save();
  }

  try {
    await recordRequestAudit({
      request,
      module: 'DEPARTMENT_ORDERS',
      action: 'CREATE_ORDER',
      entityType: 'DEPARTMENT_ORDER',
      entityId: orderId,
      metadata: {
        orderId,
        institutionName,
        totalPaisa,
        status: initialStatus,
      },
    });
  } catch (err) {
    // Non-blocking audit
  }

  return response.status(201).json({
    success: true,
    data: {
      order: newOrder,
      duplicateWarning: possibleDuplicate ? `Possible duplicate order exists: ${possibleDuplicate.orderId}` : null,
    },
    correlationId: request.correlationId || null,
  });
});

/**
 * 5. CREATE ORDER REVISION
 */
const createOrderRevision = asyncHandler(async (request, response) => {
  const orderId = normalizeId(request.params.orderId);
  const { field, before, after, reason } = request.body;

  if (!field || !reason || reason.trim().length === 0) {
    throw new ApiError(400, 'REVISION_REASON_REQUIRED', 'Revision field and non-empty reason are required.');
  }

  const order = await DepartmentOrder.findOne({
    orderId,
    organisationId: request.auth.organisationId,
  });

  if (!order) {
    throw new ApiError(404, 'ORDER_NOT_FOUND', `Department order ${orderId} does not exist.`);
  }

  assertCafeAccess(request, order.cafeId);

  const nextRev = (order.revisions?.length || 0) + 1;
  const revisionRecord = {
    revisionNumber: nextRev,
    field,
    before,
    after,
    reason: reason.trim(),
    changedByUserId: request.auth.userId,
    createdAt: new Date(),
  };

  if (!order.revisions) order.revisions = [];
  order.revisions.push(revisionRecord);

  // If revision changes total or headcount, apply
  if (field === 'headcount' && after) {
    if (!order.headcount) order.headcount = {};
    if (after.final !== undefined) order.headcount.final = Number(after.final);
    if (after.guaranteed !== undefined) order.headcount.guaranteed = Number(after.guaranteed);
  } else if (field === 'totalPaisa' && after !== undefined) {
    order.totalPaisa = Number(after);
  }

  await order.save();

  try {
    await recordRequestAudit({
      request,
      module: 'DEPARTMENT_ORDERS',
      action: 'REVISE_ORDER',
      entityType: 'DEPARTMENT_ORDER',
      entityId: orderId,
      metadata: {
        orderId,
        revisionNumber: nextRev,
        field,
        reason,
      },
    });
  } catch (err) {
    // Non-blocking audit
  }

  return response.status(200).json({
    success: true,
    data: {
      order,
      revision: revisionRecord,
    },
    correlationId: request.correlationId || null,
  });
});

/**
 * 6. CONFIRM FULFILMENT WITH RECEIVING CONTACT & PROOF
 */
const confirmOrderFulfilment = asyncHandler(async (request, response) => {
  const orderId = normalizeId(request.params.orderId);
  const { receivingContactName, receivingSignature, discrepancyNotes, isPartial } = request.body;

  if (!receivingContactName || receivingContactName.trim().length === 0) {
    throw new ApiError(400, 'RECEIVING_CONTACT_REQUIRED', 'Receiving contact person name is required for fulfilment.');
  }

  const order = await DepartmentOrder.findOne({
    orderId,
    organisationId: request.auth.organisationId,
  });

  if (!order) {
    throw new ApiError(404, 'ORDER_NOT_FOUND', `Department order ${orderId} does not exist.`);
  }

  assertCafeAccess(request, order.cafeId);

  if (['FULFILLED', 'CANCELLED', 'CLOSED', 'DRAFT'].includes(order.orderStatus)) {
    throw new ApiError(409, 'ORDER_NOT_OPEN', `This order is ${order.orderStatus.toLowerCase()}.`);
  }

  const newStatus = isPartial ? 'PARTIALLY_FULFILLED' : 'FULFILLED';
  order.fulfilmentStatus = newStatus;
  order.orderStatus = newStatus;
  order.fulfilmentProof = {
    receivingContactName: receivingContactName.trim(),
    receivingSignature: receivingSignature ? receivingSignature.trim() : 'ACKNOWLEDGED_ON_DEVICE',
    fulfilledAt: new Date(),
    discrepancyNotes: discrepancyNotes ? discrepancyNotes.trim() : '',
    actualFulfilledItems: (order.items || []).map((i) => ({ name: i.name, quantity: i.quantity })),
  };

  await order.save();

  try {
    await recordRequestAudit({
      request,
      module: 'DEPARTMENT_ORDERS',
      action: 'FULFIL_ORDER',
      entityType: 'DEPARTMENT_ORDER',
      entityId: orderId,
      metadata: {
        orderId,
        fulfilmentStatus: newStatus,
        receivingContactName,
      },
    });
  } catch (err) {
    // Non-blocking audit
  }

  return response.status(200).json({
    success: true,
    data: {
      order,
    },
    correlationId: request.correlationId || null,
  });
});

/**
 * 7. RECORD SETTLEMENT REFERENCE
 */
const recordOrderSettlement = asyncHandler(async (request, response) => {
  const orderId = normalizeId(request.params.orderId);
  const { amountPaisa, paymentMethod, paymentReference, notes } = request.body;

  const parsedAmount = Number(amountPaisa);
  if (!parsedAmount || parsedAmount <= 0) {
    throw new ApiError(400, 'INVALID_SETTLEMENT_AMOUNT', 'Settlement amount must be a positive integer in paisa.');
  }

  const order = await DepartmentOrder.findOne({
    orderId,
    organisationId: request.auth.organisationId,
  });

  if (!order) {
    throw new ApiError(404, 'ORDER_NOT_FOUND', `Department order ${orderId} does not exist.`);
  }

  assertCafeAccess(request, order.cafeId);

  if (['CANCELLED', 'DRAFT'].includes(order.orderStatus)) {
    throw new ApiError(409, 'ORDER_NOT_PAYABLE', `This order is ${order.orderStatus.toLowerCase()}, so no payment can be recorded.`);
  }

  const currentOutstanding = Math.max(0, (order.totalPaisa || 0) - (order.settledPaisa || 0));
  if (parsedAmount > currentOutstanding) {
    throw new ApiError(400, 'AMOUNT_EXCEEDS_OUTSTANDING', `Settlement amount ₹${(parsedAmount / 100).toFixed(2)} exceeds current outstanding ₹${(currentOutstanding / 100).toFixed(2)}.`);
  }

  const settlementId = `SETTLE-${Date.now().toString(36).toUpperCase()}`;
  const newSettlement = {
    settlementId,
    amountPaisa: parsedAmount,
    paymentMethod: paymentMethod || 'BANK_TRANSFER',
    paymentReference: paymentReference ? paymentReference.trim() : '',
    settledAt: new Date(),
    recordedByUserId: request.auth.userId,
    notes: notes ? notes.trim() : '',
  };

  if (!order.settlements) order.settlements = [];
  order.settlements.push(newSettlement);
  order.settledPaisa = (order.settledPaisa || 0) + parsedAmount;

  if (order.settledPaisa >= order.totalPaisa) {
    order.creditStatus = 'SETTLED';
  } else {
    order.creditStatus = 'PARTIALLY_SETTLED';
  }

  await order.save();

  try {
    await recordRequestAudit({
      request,
      module: 'DEPARTMENT_ORDERS',
      action: 'SETTLE_ORDER',
      entityType: 'DEPARTMENT_ORDER',
      entityId: orderId,
      metadata: {
        orderId,
        settlementId,
        amountPaisa: parsedAmount,
        remainingBalance: Math.max(0, order.totalPaisa - order.settledPaisa),
      },
    });
  } catch (err) {
    // Non-blocking audit
  }

  return response.status(200).json({
    success: true,
    data: {
      order,
      settlement: newSettlement,
      remainingOutstandingPaisa: Math.max(0, order.totalPaisa - order.settledPaisa),
    },
    correlationId: request.correlationId || null,
  });
});

/**
 * 8. LIST & CREATE QUOTES
 */
const listQuotes = asyncHandler(async (request, response) => {
  const filter = { organisationId: request.auth.organisationId };
  if (!['MASTER', 'OWNER'].includes(request.auth.role)) {
    filter.cafeId = { $in: request.auth.assignedCafeIds };
  }

  const quotes = await InstitutionalQuote.find(filter)
    .select('-__v -version')
    .sort({ createdAt: -1 })
    .limit(200)
    .lean();

  return response.status(200).json({
    success: true,
    data: {
      quotes,
    },
    correlationId: request.correlationId || null,
  });
});

const createQuote = asyncHandler(async (request, response) => {
  const {
    cafeId,
    institutionName,
    departmentName,
    contactName,
    contactEmail,
    contactPhone,
    validUntil,
    headcount,
    items,
  } = request.body;

  if (!institutionName || !departmentName || !contactName || !validUntil || !Array.isArray(items) || items.length === 0) {
    throw new ApiError(400, 'INVALID_QUOTE_DATA', 'Institution, department, contact, validity date, and items are required.');
  }

  const cafe = await requireCafe(request, cafeId);
  const normCafeId = cafe.cafeId;

  const { lines: processedItems, subtotalPaisa } = priceItems(items);
  const taxPaisa = Math.round(subtotalPaisa * gstRateFor(cafe));
  const totalPaisa = subtotalPaisa + taxPaisa;

  const prefix = `QUO-${getIstBusinessDate().slice(0, 4)}`;
  const quoteId = await SequenceCounter.generateId({
    organisationId: request.auth.organisationId,
    sequenceKey: prefix,
    prefix,
    minimumDigits: 4,
  });

  const quote = await InstitutionalQuote.create({
    quoteId,
    organisationId: request.auth.organisationId,
    cafeId: normCafeId,
    institutionName: institutionName.trim(),
    departmentName: departmentName.trim(),
    contactName: contactName.trim(),
    contactEmail: contactEmail ? contactEmail.trim().toLowerCase() : '',
    contactPhone: contactPhone ? contactPhone.trim() : '',
    validUntil,
    headcount: Number(headcount) || 0,
    items: processedItems,
    subtotalPaisa,
    taxPaisa,
    totalPaisa,
    status: 'SENT',
    createdByUserId: request.auth.userId,
  });

  try {
    await recordRequestAudit({
      request,
      module: 'DEPARTMENT_ORDERS',
      action: 'CREATE_QUOTE',
      entityType: 'INSTITUTIONAL_QUOTE',
      entityId: quoteId,
      metadata: {
        quoteId,
        institutionName,
        totalPaisa,
      },
    });
  } catch (err) {
    // Non-blocking audit
  }

  return response.status(201).json({
    success: true,
    data: {
      quote,
    },
    correlationId: request.correlationId || null,
  });
});

/**
 * 9. GET SCHEDULE
 */
const getInstitutionalSchedule = asyncHandler(async (request, response) => {
  const filter = {
    organisationId: request.auth.organisationId,
    orderStatus: { $ne: 'CANCELLED' },
  };

  if (!['MASTER', 'OWNER'].includes(request.auth.role)) {
    filter.cafeId = { $in: request.auth.assignedCafeIds };
  }

  const { dateFrom, dateTo } = request.query;
  if (dateFrom || dateTo) {
    filter.fulfilmentDate = {};
    if (dateFrom) filter.fulfilmentDate.$gte = dateFrom;
    if (dateTo) filter.fulfilmentDate.$lte = dateTo;
  }

  const orders = await DepartmentOrder.find(filter)
    .select('orderId cafeId institutionName departmentName careOfContact fulfilmentDate requestedTime promisedTimeWindow headcount totalPaisa fulfilmentStatus orderStatus')
    .sort({ fulfilmentDate: 1, requestedTime: 1 })
    .lean();

  return response.status(200).json({
    success: true,
    data: {
      schedule: orders,
    },
    correlationId: request.correlationId || null,
  });
});

/**
 * 10. INSTITUTIONAL ACCOUNTS
 */
const getInstitutionalAccounts = asyncHandler(async (request, response) => {
  const organisationId = request.auth.organisationId;
  const orderMatch = { organisationId, orderStatus: { $nin: ['CANCELLED', 'DRAFT'] } };
  if (!['MASTER', 'OWNER'].includes(request.auth.role)) {
    orderMatch.cafeId = { $in: request.auth.assignedCafeIds };
  }

  const [accounts, balances] = await Promise.all([
    InstitutionalAccount.find({ organisationId }).sort({ institutionName: 1 }).limit(200).lean(),
    DepartmentOrder.aggregate([
      { $match: orderMatch },
      {
        $group: {
          _id: { $toUpper: '$institutionName' },
          orderCount: { $sum: 1 },
          outstandingPaisa: { $sum: { $max: [0, { $subtract: ['$totalPaisa', '$settledPaisa'] }] } },
        },
      },
    ]),
  ]);

  // Catering orders carry the institution by name, so match on that.
  const byName = new Map(balances.map((row) => [row._id, row]));
  const withBalances = accounts.map((account) => {
    const row = byName.get((account.institutionName || account.accountName || '').toUpperCase());
    return {
      ...account,
      cateringOrderCount: row?.orderCount || 0,
      cateringOutstandingPaisa: row?.outstandingPaisa || 0,
    };
  });

  return response.status(200).json({
    success: true,
    data: {
      accounts: withBalances,
    },
    correlationId: request.correlationId || null,
  });
});

const createInstitutionalAccount = asyncHandler(async (request, response) => {
  const {
    institutionName,
    departmentName,
    contactName,
    contactEmail,
    contactPhone,
    creditLimitPaisa,
    billingCycle,
    poRequired,
    gstin,
    billingAddress,
    preferredCafeId,
  } = request.body;
  const organisationId = request.auth.organisationId;
  const name = typeof institutionName === 'string' ? institutionName.trim() : '';
  const limit = Number(creditLimitPaisa);

  if (!name || !departmentName?.trim() || !contactName?.trim()) {
    throw new ApiError(400, 'INVALID_ACCOUNT', 'Institution, department and contact person are required.');
  }
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new ApiError(400, 'INVALID_CREDIT_LIMIT', 'The credit limit must be zero or more.');
  }
  const cycle = billingCycle || 'MONTHLY';
  if (!PAYMENT_TERM_CYCLES[cycle]) {
    throw new ApiError(400, 'INVALID_BILLING_CYCLE', 'Choose per order, every two weeks or monthly.');
  }
  const taxId = normalizeId(gstin);
  if (taxId && !/^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z0-9]Z[A-Z0-9]$/.test(taxId)) {
    throw new ApiError(400, 'INVALID_GSTIN', 'The GSTIN does not look right. It has 15 characters.');
  }

  const sameName = new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
  const existing = await InstitutionalAccount.findOne({ organisationId, institutionName: sameName })
    .select('accountId')
    .lean();
  if (existing) {
    throw new ApiError(409, 'ACCOUNT_EXISTS', `${name} already has account ${existing.accountId}.`);
  }

  const cafe = await requireCafe(request, preferredCafeId);
  const accountId = await SequenceCounter.generateId({
    organisationId,
    sequenceKey: 'INST',
    prefix: 'INST',
    minimumDigits: 4,
  });

  const account = await InstitutionalAccount.create({
    accountId,
    organisationId,
    institutionName: name,
    accountName: name,
    preferredCafeId: cafe.cafeId,
    creditLimitPaisa: limit,
    paymentTermsDays: PAYMENT_TERM_CYCLES[cycle],
    defaultBillingCycle: cycle,
    poRequired: poRequired !== false,
    gstin: taxId,
    billingAddress: billingAddress?.trim() || '',
    billingContact: {
      name: contactName.trim(),
      email: contactEmail?.trim() || '',
      phone: contactPhone?.trim() || '',
    },
    departments: [
      {
        departmentName: departmentName.trim(),
        primaryContactName: contactName.trim(),
        primaryContactPhone: contactPhone?.trim() || '',
      },
    ],
  });

  await recordRequestAudit({
    request,
    module: 'DEPARTMENT_ORDERS',
    action: 'CREATE_INSTITUTIONAL_ACCOUNT',
    entityType: 'INSTITUTIONAL_ACCOUNT',
    entityId: accountId,
    metadata: { accountId, institutionName: name, creditLimitPaisa: limit },
  }).catch(() => {});

  return response.status(201).json({
    success: true,
    data: { account },
    correlationId: request.correlationId || null,
  });
});

const cancelDepartmentOrder = asyncHandler(async (request, response) => {
  const orderId = normalizeId(request.params.orderId);
  const reason = typeof request.body.reason === 'string' ? request.body.reason.trim() : '';
  if (!reason) throw new ApiError(400, 'CANCEL_REASON_REQUIRED', 'Give a reason for cancelling.');
  const order = await DepartmentOrder.findOne({ orderId, organisationId: request.auth.organisationId });
  if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', `Department order ${orderId} does not exist.`);
  assertCafeAccess(request, order.cafeId);
  if (['FULFILLED', 'CANCELLED', 'CLOSED'].includes(order.orderStatus)) {
    throw new ApiError(409, 'ORDER_NOT_CANCELLABLE', `This order is already ${order.orderStatus.toLowerCase()}.`);
  }
  if (order.settledPaisa > 0) {
    throw new ApiError(409, 'ORDER_HAS_PAYMENTS', 'Money has already been received for this order, so it cannot be cancelled.');
  }
  order.revisions.push({
    revisionNumber: order.revisions.length + 1,
    field: 'orderStatus',
    before: order.orderStatus,
    after: 'CANCELLED',
    reason,
    changedByUserId: request.auth.userId,
  });
  order.orderStatus = 'CANCELLED';
  order.fulfilmentStatus = 'CANCELLED';
  await order.save();
  await recordRequestAudit({
    request,
    module: 'DEPARTMENT_ORDERS',
    action: 'CANCEL_ORDER',
    entityType: 'DEPARTMENT_ORDER',
    entityId: orderId,
    metadata: { orderId, reason },
  }).catch(() => {});
  return response.status(200).json({
    success: true,
    data: { order },
    correlationId: request.correlationId || null,
  });
});

/** Close a quote the customer said no to. */
const declineQuote = asyncHandler(async (request, response) => {
  const quote = await InstitutionalQuote.findOne({
    quoteId: normalizeId(request.params.quoteId),
    organisationId: request.auth.organisationId,
  });
  if (!quote) throw new ApiError(404, 'QUOTE_NOT_FOUND', 'That quote does not exist.');
  assertCafeAccess(request, quote.cafeId);
  if (!['DRAFT', 'SENT'].includes(quote.status)) {
    throw new ApiError(409, 'QUOTE_NOT_OPEN', `Quote ${quote.quoteId} is already ${quote.status.toLowerCase()}.`);
  }
  quote.status = 'DECLINED';
  await quote.save();
  await recordRequestAudit({
    request,
    module: 'DEPARTMENT_ORDERS',
    action: 'DECLINE_QUOTE',
    entityType: 'INSTITUTIONAL_QUOTE',
    entityId: quote.quoteId,
  }).catch(() => {});
  return response.status(200).json({
    success: true,
    data: { quote },
    correlationId: request.correlationId || null,
  });
});

/**
 * 11. INTEGRITY & THREE-WAY RECONCILIATION
 */
const getInstitutionalIntegrityStatus = asyncHandler(async (request, response) => {
  const filter = { organisationId: request.auth.organisationId };
  if (!['MASTER', 'OWNER'].includes(request.auth.role)) {
    filter.cafeId = { $in: request.auth.assignedCafeIds };
  }

  const orders = await DepartmentOrder.find(filter)
    .select('orderId institutionName poNumber totalPaisa settledPaisa fulfilmentStatus orderStatus revisions fulfilmentProof')
    .lean();

  const missingPO = [];
  const fulfilmentMismatches = [];
  const overdueCredit = [];

  orders.forEach((o) => {
    if (!o.poNumber && (o.totalPaisa || 0) > 1000000) {
      missingPO.push({ orderId: o.orderId, institutionName: o.institutionName, totalPaisa: o.totalPaisa });
    }
    if (o.fulfilmentStatus === 'PARTIALLY_FULFILLED' && o.orderStatus !== 'CANCELLED') {
      fulfilmentMismatches.push({
        orderId: o.orderId,
        institutionName: o.institutionName,
        notes: o.fulfilmentProof?.discrepancyNotes || 'Partial items delivered',
      });
    }
    const balance = Math.max(0, (o.totalPaisa || 0) - (o.settledPaisa || 0));
    if (balance > 0 && o.orderStatus === 'FULFILLED') {
      overdueCredit.push({ orderId: o.orderId, institutionName: o.institutionName, balancePaisa: balance });
    }
  });

  return response.status(200).json({
    success: true,
    data: {
      status: missingPO.length === 0 && fulfilmentMismatches.length === 0 ? 'HEALTHY' : 'ATTENTION_REQUIRED',
      checks: {
        totalOrdersEvaluated: orders.length,
        missingPOCount: missingPO.length,
        missingPOOrders: missingPO,
        fulfilmentDiscrepanciesCount: fulfilmentMismatches.length,
        fulfilmentDiscrepancies: fulfilmentMismatches,
        overdueCreditCount: overdueCredit.length,
        overdueCreditOrders: overdueCredit,
      },
    },
    correlationId: request.correlationId || null,
  });
});

module.exports = {
  getDepartmentOrdersOverview,
  listDepartmentOrders,
  getDepartmentOrder,
  createDepartmentOrder,
  createOrderRevision,
  confirmOrderFulfilment,
  recordOrderSettlement,
  listQuotes,
  createQuote,
  getInstitutionalSchedule,
  getInstitutionalAccounts,
  createInstitutionalAccount,
  declineQuote,
  cancelDepartmentOrder,
  getInstitutionalIntegrityStatus,
};
