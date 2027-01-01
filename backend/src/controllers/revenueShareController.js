'use strict';

/**
 * REVENUE SHARE & LEASED OUTLETS CONTROLLER (SCR-026)
 * Server-authoritative business logic for leased outlets, agreements, rate rules,
 * sales submissions, settlement simulations, MASTER approvals, and Finance integration.
 */

const { LeasedOutlet } = require('../models/LeasedOutlet');
const { RevenueShareOperator } = require('../models/RevenueShareOperator');
const { RevenueShareAgreement } = require('../models/RevenueShareAgreement');
const { RevenueShareRateRule } = require('../models/RevenueShareRateRule');
const { SalesSubmission } = require('../models/SalesSubmission');
const { RevenueShareSettlement } = require('../models/RevenueShareSettlement');
const { RevenueSharePayment } = require('../models/RevenueSharePayment');
const { RecoveryCharge } = require('../models/RecoveryCharge');
const { SecurityDeposit } = require('../models/SecurityDeposit');
const { RevenueShareDispute } = require('../models/RevenueShareDispute');
const { Receivable } = require('../models/Receivable');
const {
  computeEligibleRevenue,
  computeBaseShare,
  computeSettlementTotal,
} = require('../services/revenueShareCalculationService');
const { asyncHandler } = require('../utils/asyncHandler');
const { ApiError } = require('../utils/ApiError');
const { CompanyIdentityService } = require('../services/companyIdentityService');

const APPROVED_SALES = ['APPROVED', 'CERTIFIED', 'LOCKED'];
const BILLED_SETTLEMENTS = ['APPROVED', 'POSTED', 'PARTIALLY_PAID', 'PAID'];

async function requireOutlet(request, outletId) {
  const outlet = await LeasedOutlet.findOne({
    organisationId: request.auth.organisationId,
    outletId: String(outletId).trim().toUpperCase(),
  }).lean();
  if (!outlet) {
    throw new ApiError(404, 'OUTLET_NOT_FOUND', `Leased outlet ${outletId} was not found.`);
  }
  const authorizedCafes = getOwnerAuthorizedCafes(request);
  if (authorizedCafes && !authorizedCafes.includes(outlet.cafeId)) {
    throw new ApiError(403, 'CROSS_CAFE_RESOURCE_DENIED', 'You do not have access to this café.');
  }
  return outlet;
}

async function requireAgreement(organisationId, outlet) {
  const agreement = await RevenueShareAgreement.findOne({
    organisationId,
    outletId: outlet.outletId,
    status: 'ACTIVE',
  }).lean();
  if (!agreement) {
    throw new ApiError(409, 'AGREEMENT_REQUIRED', `${outlet.name} has no active agreement. Add the agreement first.`);
  }
  return agreement;
}

/** The rate written in the agreement, used when no separate rate rule exists. */
function ruleFromAgreement(agreement) {
  const rule = {
    calculationBasis: 'GROSS_SALES',
    percentage: agreement.sharePercentage || 0,
    fixedAmountPaisa: agreement.fixedFeePaisa || 0,
    minimumGuaranteePaisa: agreement.minimumGuaranteeMonthlyPaisa || 0,
    maximumCapPaisa: agreement.maximumCapMonthlyPaisa || 0,
  };
  if (rule.minimumGuaranteePaisa) rule.calculationMethod = 'PERCENTAGE_WITH_MINIMUM_GUARANTEE';
  else if (rule.fixedAmountPaisa && rule.percentage) rule.calculationMethod = 'FIXED_PLUS_PERCENTAGE';
  else if (rule.fixedAmountPaisa) rule.calculationMethod = 'FIXED_AMOUNT_ONLY';
  else if (rule.maximumCapPaisa) rule.calculationMethod = 'PERCENTAGE_WITH_MAXIMUM_CAP';
  else rule.calculationMethod = 'PERCENTAGE_ONLY';
  return rule;
}

/**
 * One calculation for both the trial run and the saved settlement, so the two
 * always agree. Only approved sales count, and a missing rate is an error.
 */
async function calculatePeriod({ request, outletId, periodStart, periodEnd, rateRuleId }) {
  const { organisationId } = request.auth;
  const outlet = await requireOutlet(request, outletId);
  const agreement = await requireAgreement(organisationId, outlet);

  const reported = await SalesSubmission.find({
    organisationId,
    outletId: outlet.outletId,
    businessDate: { $gte: periodStart, $lte: periodEnd },
  }).lean();
  const submissions = reported.filter((s) => APPROVED_SALES.includes(s.status));
  const pendingCount = reported.filter((s) => !APPROVED_SALES.includes(s.status) && s.status !== 'SUPERSEDED').length;

  let rule = null;
  if (rateRuleId) {
    rule = await RevenueShareRateRule.findOne({ organisationId, rateRuleId: rateRuleId.toUpperCase() }).lean();
  } else {
    rule = await RevenueShareRateRule.findOne({
      organisationId,
      outletId: outlet.outletId,
      status: 'ACTIVE',
      effectiveFrom: { $lte: periodEnd },
    }).lean();
  }
  rule = rule || ruleFromAgreement(agreement);

  const charges = (
    await RecoveryCharge.find({
      organisationId,
      outletId: outlet.outletId,
      status: 'PENDING_BILLING',
      periodKey: { $gte: periodStart.slice(0, 7), $lte: periodEnd.slice(0, 7) },
    }).lean()
  );
  const chargesOf = (...types) =>
    charges.filter((c) => types.includes(c.utilityType)).reduce((sum, c) => sum + (c.amountPaisa || 0), 0);
  const sumOf = (field) => submissions.reduce((sum, s) => sum + (s[field] || 0), 0);

  const calculation = computeSettlementTotal({
    salesInput: {
      grossSalesPaisa: sumOf('grossSalesPaisa'),
      discountsPaisa: sumOf('discountsPaisa'),
      cancellationsPaisa: sumOf('cancellationsPaisa'),
      refundsPaisa: sumOf('refundsPaisa'),
      gstPaisa: sumOf('gstPaisa'),
      excludedTransactionsPaisa: sumOf('excludedTransactionsPaisa'),
      creditSalesPaisa: sumOf('creditSalesPaisa'),
      creditCollectionsPaisa: sumOf('creditCollectionsPaisa'),
      costOfGoodsSoldPaisa: sumOf('costOfGoodsSoldPaisa'),
      operatingExpensesPaisa: sumOf('operatingExpensesPaisa'),
      creditSalesTreatment: rule.creditSalesTreatment || 'SALES_BASIS',
    },
    rateRule: rule,
    recoveries: {
      electricityPaisa: chargesOf('ELECTRICITY'),
      waterPaisa: chargesOf('WATER'),
      gasPaisa: chargesOf('GAS'),
      camMaintenancePaisa: chargesOf('CAM_COMMON_AREA', 'MAINTENANCE', 'CLEANING', 'WASTE'),
    },
  });

  return { outlet, agreement, rule, charges, submissions, pendingCount, calculation, totalGrossPaisa: sumOf('grossSalesPaisa') };
}

function getOwnerAuthorizedCafes(request) {
  const { role, assignedCafeIds, cafeId } = request.auth;
  if (role === 'MASTER') return null;
  const rawCafes = (assignedCafeIds && assignedCafeIds.length > 0)
    ? assignedCafeIds
    : (cafeId ? [cafeId] : (Array.isArray(assignedCafeIds) && assignedCafeIds.length === 0 ? [] : null));
  if (Array.isArray(rawCafes) && rawCafes.length === 0) {
    throw new ApiError(403, 'CROSS_CAFE_RESOURCE_DENIED', 'Owner has no authorized café assignments.');
  }
  if (!rawCafes) return null;
  return rawCafes.map((c) => String(c).trim().toUpperCase());
}

// ── 1. Overview Dashboard KPIs ──────────────────────────────────────────────

const getOverview = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const authorizedCafes = getOwnerAuthorizedCafes(request);
  const outletFilter = { organisationId };
  const agreementFilter = { organisationId };
  const settlementFilter = { organisationId };
  const submissionFilter = { organisationId };

  if (authorizedCafes) {
    outletFilter.cafeId = { $in: authorizedCafes };
    agreementFilter.cafeId = { $in: authorizedCafes };
    settlementFilter.cafeId = { $in: authorizedCafes };
    submissionFilter.cafeId = { $in: authorizedCafes };
  }

  const [outlets, operators, agreements, settlements, submissions, payments, deposits] =
    await Promise.all([
      LeasedOutlet.find(outletFilter).lean(),
      RevenueShareOperator.find({ organisationId }).lean(),
      RevenueShareAgreement.find(agreementFilter).lean(),
      RevenueShareSettlement.find(settlementFilter).lean(),
      SalesSubmission.find(submissionFilter).lean(),
      RevenueSharePayment.find({ organisationId }).lean(),
      SecurityDeposit.find({ organisationId }).lean(),
    ]);

  const activeOutletsCount = outlets.filter((o) => o.status === 'OCCUPIED' || o.status === 'AVAILABLE').length;
  const activeAgreementsCount = agreements.filter((a) => a.status === 'ACTIVE').length;

  const totalGrossSalesPaisa = submissions.reduce((sum, s) => sum + (s.grossSalesPaisa || 0), 0);
  const billed = settlements.filter((s) => BILLED_SETTLEMENTS.includes(s.status));
  const totalRevenueShareEarnedPaisa = billed.reduce((sum, s) => sum + (s.netPayablePaisa || 0), 0);
  const totalPaidPaisa = payments
    .filter((p) => !['REVERSED', 'RETURNED'].includes(p.status))
    .reduce((sum, p) => sum + (p.amountPaisa || 0), 0);
  const totalOutstandingPaisa = billed.reduce((sum, s) => sum + (s.balanceOutstandingPaisa || 0), 0);

  const missingSalesCount = submissions.filter((s) => s.status === 'SUBMITTED' || s.status === 'VALIDATION_REQUIRED').length;
  const pendingApprovalsCount = settlements.filter((s) => s.status === 'CALCULATED' || s.status === 'APPROVAL_PENDING').length;
  const openDisputesCount = settlements.filter((s) => s.status === 'REVIEW_REQUIRED').length;

  return response.status(200).json({
    success: true,
    data: {
      metrics: {
        activeOutletsCount,
        activeAgreementsCount,
        totalOperatorsCount: operators.length,
        totalGrossSalesPaisa,
        totalRevenueShareEarnedPaisa,
        totalPaidPaisa,
        totalOutstandingPaisa,
        missingSalesCount,
        pendingApprovalsCount,
        openDisputesCount,
        collectionRatePercent: totalRevenueShareEarnedPaisa > 0 ? Math.round(((totalRevenueShareEarnedPaisa - totalOutstandingPaisa) / totalRevenueShareEarnedPaisa) * 100) : null,
        securityDepositsHeldPaisa: deposits.reduce((sum, d) => sum + (d.heldBalancePaisa || 0), 0),
      },
      recentSettlements: settlements.slice(-5).reverse(),
      recentSubmissions: submissions.slice(-5).reverse(),
    },
  });
});

// ── 2. Leased Outlets ───────────────────────────────────────────────────────

const listOutlets = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const authorizedCafes = getOwnerAuthorizedCafes(request);
  const filter = { organisationId };
  if (authorizedCafes) {
    filter.cafeId = { $in: authorizedCafes };
  }
  if (request.query.cafeId && request.query.cafeId !== 'ALL') {
    const requestedCafe = String(request.query.cafeId).trim().toUpperCase();
    if (authorizedCafes && !authorizedCafes.includes(requestedCafe)) {
      throw new ApiError(403, 'CROSS_CAFE_RESOURCE_DENIED', 'You do not have access to this café.');
    }
    filter.cafeId = requestedCafe;
  }
  const outlets = await LeasedOutlet.find(filter).sort({ outletId: 1 }).lean();
  return response.status(200).json({ success: true, data: { outlets } });
});

const createOutlet = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const { cafeId, name, spaceType, zoneFloor, stallNumber, areaSqFt, permittedCategory, notes } = request.body;

  if (!name || !cafeId) {
    throw new ApiError(400, 'MISSING_REQUIRED_FIELDS', 'Name and cafeId are required to create a leased outlet space.');
  }

  const authorizedCafes = getOwnerAuthorizedCafes(request);
  const cleanCafe = cafeId.trim().toUpperCase();
  if (authorizedCafes && !authorizedCafes.includes(cleanCafe)) {
    throw new ApiError(403, 'CROSS_CAFE_RESOURCE_DENIED', 'You do not have access to this café.');
  }

  const outletCount = await LeasedOutlet.countDocuments({ organisationId });
  const outletId = `LO-${String(outletCount + 1).padStart(4, '0')}`;

  const outlet = await LeasedOutlet.create({
    outletId,
    organisationId,
    cafeId: cleanCafe,
    name: name.trim(),
    spaceType: spaceType || 'COUNTER',
    zoneFloor: zoneFloor || 'Ground Floor',
    stallNumber: stallNumber || '',
    areaSqFt: areaSqFt || 0,
    permittedCategory: permittedCategory || 'Food & Beverage',
    status: 'AVAILABLE',
    notes: notes || '',
    createdByUserId: userId,
  });

  return response.status(201).json({
    success: true,
    message: 'Leased commercial space registered successfully.',
    data: { outlet },
  });
});

const getOutletById = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const { id } = request.params;

  const outlet = await LeasedOutlet.findOne({ organisationId, outletId: id.toUpperCase() }).lean();
  if (!outlet) {
    throw new ApiError(404, 'OUTLET_NOT_FOUND', `Leased outlet ${id} was not found.`);
  }

  const authorizedCafes = getOwnerAuthorizedCafes(request);
  if (authorizedCafes && !authorizedCafes.includes(outlet.cafeId)) {
    throw new ApiError(403, 'CROSS_CAFE_RESOURCE_DENIED', 'You do not have access to this café.');
  }

  return response.status(200).json({ success: true, data: { outlet } });
});

// ── 3. Operators Master ─────────────────────────────────────────────────────

const listOperators = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const operators = await RevenueShareOperator.find({ organisationId }).sort({ legalName: 1 }).lean();
  return response.status(200).json({ success: true, data: { operators } });
});

const createOperator = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const { legalName, tradeName, brandCategory, gstin, panNumber, contacts, bankDetails, notes } = request.body;

  if (!legalName) {
    throw new ApiError(400, 'MISSING_LEGAL_NAME', 'Operator legal name is required.');
  }

  const operatorCount = await RevenueShareOperator.countDocuments({ organisationId });
  const operatorId = `OPR-${String(operatorCount + 1).padStart(4, '0')}`;

  const operator = await RevenueShareOperator.create({
    operatorId,
    organisationId,
    legalName: legalName.trim(),
    tradeName: tradeName || '',
    brandCategory: brandCategory || 'Speciality Food',
    gstin: gstin ? gstin.trim().toUpperCase() : '',
    panNumber: panNumber ? panNumber.trim().toUpperCase() : '',
    status: 'ACTIVE',
    contacts: contacts || [],
    bankDetails: bankDetails || {},
    notes: notes || '',
    createdByUserId: userId,
  });

  return response.status(201).json({
    success: true,
    message: 'Operator onboarded successfully.',
    data: { operator },
  });
});

const getOperatorById = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const { id } = request.params;

  const operator = await RevenueShareOperator.findOne({ organisationId, operatorId: id.toUpperCase() }).lean();
  if (!operator) {
    throw new ApiError(404, 'OPERATOR_NOT_FOUND', `Operator ${id} was not found.`);
  }

  return response.status(200).json({ success: true, data: { operator } });
});

// ── 4. Agreements & Amendments ──────────────────────────────────────────────

const listAgreements = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const authorizedCafes = getOwnerAuthorizedCafes(request);
  const filter = { organisationId };
  if (authorizedCafes) {
    filter.cafeId = { $in: authorizedCafes };
  }
  if (request.query.cafeId && request.query.cafeId !== 'ALL') {
    const requestedCafe = String(request.query.cafeId).trim().toUpperCase();
    if (authorizedCafes && !authorizedCafes.includes(requestedCafe)) {
      throw new ApiError(403, 'CROSS_CAFE_RESOURCE_DENIED', 'You do not have access to this café.');
    }
    filter.cafeId = requestedCafe;
  }
  const agreements = await RevenueShareAgreement.find(filter).sort({ agreementId: -1 }).lean();
  return response.status(200).json({ success: true, data: { agreements } });
});

const createAgreement = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const {
    cafeId,
    outletId,
    operatorId,
    partnerName,
    commencementDate,
    expiryDate,
    sharePercentage,
    fixedFeePaisa,
    minimumGuaranteeMonthlyPaisa,
    maximumCapMonthlyPaisa,
    securityDepositRequiredPaisa,
    salesReportingFrequency,
    settlementFrequency,
    responsibilities,
    notes,
  } = request.body;

  if (!outletId || !operatorId || !commencementDate || !expiryDate) {
    throw new ApiError(400, 'MISSING_REQUIRED_FIELDS', 'Outlet, Operator, Commencement Date, and Expiry Date are required.');
  }

  const outlet = await LeasedOutlet.findOne({ organisationId, outletId: outletId.toUpperCase() }).lean();
  if (!outlet) {
    throw new ApiError(404, 'OUTLET_NOT_FOUND', `Leased outlet ${outletId} was not found.`);
  }
  const authorizedCafes = getOwnerAuthorizedCafes(request);
  if (authorizedCafes && !authorizedCafes.includes(outlet.cafeId)) {
    throw new ApiError(403, 'CROSS_CAFE_RESOURCE_DENIED', 'You do not have access to this café.');
  }

  const operator = await RevenueShareOperator.findOne({ organisationId, operatorId: operatorId.toUpperCase() }).lean();
  if (!operator) {
    throw new ApiError(404, 'OPERATOR_NOT_FOUND', `Operator ${operatorId} was not found.`);
  }
  if (expiryDate <= commencementDate) {
    throw new ApiError(400, 'INVALID_DATES', 'The expiry date must be after the start date.');
  }
  const activeAgreement = await RevenueShareAgreement.findOne({
    organisationId,
    outletId: outlet.outletId,
    status: 'ACTIVE',
  }).lean();
  if (activeAgreement) {
    throw new ApiError(409, 'AGREEMENT_EXISTS', `${outlet.name} already has active agreement ${activeAgreement.agreementId}.`);
  }
  const resolvedPartner = partnerName || operator.tradeName || operator.legalName;

  const count = await RevenueShareAgreement.countDocuments({ organisationId });
  const agreementId = `RSA-${String(count + 1).padStart(4, '0')}`;

  const agreement = await RevenueShareAgreement.create({
    agreementId,
    organisationId,
    cafeId: outlet.cafeId,
    outletId: outletId.toUpperCase(),
    operatorId: operatorId.toUpperCase(),
    partnerName: resolvedPartner,
    commencementDate,
    effectiveFrom: commencementDate,
    expiryDate,
    sharePercentage: sharePercentage || 0,
    fixedFeePaisa: fixedFeePaisa || 0,
    minimumGuaranteeMonthlyPaisa: minimumGuaranteeMonthlyPaisa || 0,
    maximumCapMonthlyPaisa: maximumCapMonthlyPaisa || 0,
    securityDepositRequiredPaisa: securityDepositRequiredPaisa || 0,
    salesReportingFrequency: salesReportingFrequency || 'DAILY',
    settlementFrequency: settlementFrequency || 'MONTHLY',
    responsibilities: responsibilities || {},
    status: 'ACTIVE',
    notes: notes || '',
    createdByUserId: userId,
  });

  // Update LeasedOutlet status to OCCUPIED
  await LeasedOutlet.updateOne(
    { organisationId, outletId: outletId.toUpperCase() },
    {
      $set: {
        status: 'OCCUPIED',
        currentOperatorId: operatorId.toUpperCase(),
        currentAgreementId: agreementId,
      },
      $push: {
        occupancyHistory: {
          operatorId: operatorId.toUpperCase(),
          operatorNameSnapshot: resolvedPartner,
          agreementId,
          commencementDate,
        },
      },
    }
  );

  return response.status(201).json({
    success: true,
    message: 'Revenue share agreement created and activated.',
    data: { agreement },
  });
});

const getAgreementById = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const { id } = request.params;

  const agreement = await RevenueShareAgreement.findOne({ organisationId, agreementId: id.toUpperCase() }).lean();
  if (!agreement) {
    throw new ApiError(404, 'AGREEMENT_NOT_FOUND', `Agreement ${id} was not found.`);
  }

  const authorizedCafes = getOwnerAuthorizedCafes(request);
  if (authorizedCafes && !authorizedCafes.includes(agreement.cafeId)) {
    throw new ApiError(403, 'CROSS_CAFE_RESOURCE_DENIED', 'You do not have access to this café.');
  }

  return response.status(200).json({ success: true, data: { agreement } });
});

// ── 5. Rate Rules ───────────────────────────────────────────────────────────

const listRateRules = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const rateRules = await RevenueShareRateRule.find({ organisationId }).sort({ effectiveFrom: -1 }).lean();
  return response.status(200).json({ success: true, data: { rateRules } });
});

const createRateRule = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const {
    outletId,
    ruleName,
    calculationMethod,
    calculationBasis,
    creditSalesTreatment,
    percentage,
    fixedAmountPaisa,
    minimumGuaranteePaisa,
    maximumCapPaisa,
    effectiveFrom,
    effectiveTo,
    tiers,
    changeReason,
  } = request.body;

  if (!outletId || !effectiveFrom || !calculationMethod) {
    throw new ApiError(400, 'MISSING_FIELDS', 'Outlet, Calculation Method, and Effective From date are required.');
  }
  const outlet = await requireOutlet(request, outletId);
  const agreement = await requireAgreement(organisationId, outlet);

  // Pre-check for overlapping active rules
  const existingOverlap = await RevenueShareRateRule.findOne({
    organisationId,
    outletId: outletId.toUpperCase(),
    status: 'ACTIVE',
    effectiveFrom: { $lte: effectiveTo || '2099-12-31' },
    $or: [{ effectiveTo: null }, { effectiveTo: { $gte: effectiveFrom } }],
  }).lean();

  if (existingOverlap) {
    // Supersede previous rule if new rule starts on or after
    await RevenueShareRateRule.updateOne(
      { rateRuleId: existingOverlap.rateRuleId },
      { $set: { status: 'SUPERSEDED', effectiveTo: effectiveFrom } }
    );
  }

  const count = await RevenueShareRateRule.countDocuments({ organisationId });
  const rateRuleId = `RR-${String(count + 1).padStart(4, '0')}`;

  const rateRule = await RevenueShareRateRule.create({
    rateRuleId,
    organisationId,
    agreementId: agreement.agreementId,
    outletId: outlet.outletId,
    operatorId: agreement.operatorId,
    ruleName: ruleName || `${calculationMethod} - ${effectiveFrom}`,
    calculationMethod,
    calculationBasis: calculationBasis || 'GROSS_SALES',
    creditSalesTreatment: creditSalesTreatment || 'SALES_BASIS',
    percentage: percentage || 0,
    fixedAmountPaisa: fixedAmountPaisa || 0,
    minimumGuaranteePaisa: minimumGuaranteePaisa || 0,
    maximumCapPaisa: maximumCapPaisa || 0,
    effectiveFrom,
    effectiveTo: effectiveTo || null,
    tiers: tiers || [],
    changeReason: changeReason || 'Initial rate schedule',
    status: 'ACTIVE',
    approvedByUserId: userId,
    approvedAt: new Date(),
    createdByUserId: userId,
  });

  return response.status(201).json({
    success: true,
    message: 'Effective-dated rate rule created successfully.',
    data: { rateRule },
  });
});

// ── 6. Sales Submissions & Restatements ──────────────────────────────────────

const listSalesSubmissions = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const authorizedCafes = getOwnerAuthorizedCafes(request);
  const filter = { organisationId };
  if (authorizedCafes) {
    filter.cafeId = { $in: authorizedCafes };
  }
  if (request.query.cafeId && request.query.cafeId !== 'ALL') {
    const requestedCafe = String(request.query.cafeId).trim().toUpperCase();
    if (authorizedCafes && !authorizedCafes.includes(requestedCafe)) {
      throw new ApiError(403, 'CROSS_CAFE_RESOURCE_DENIED', 'You do not have access to this café.');
    }
    filter.cafeId = requestedCafe;
  }
  const submissions = await SalesSubmission.find(filter).sort({ businessDate: -1 }).lean();
  return response.status(200).json({ success: true, data: { submissions } });
});

const submitSales = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const {
    outletId,
    businessDate,
    grossSalesPaisa,
    discountsPaisa,
    cancellationsPaisa,
    refundsPaisa,
    gstPaisa,
    excludedTransactionsPaisa,
    creditSalesPaisa,
    creditCollectionsPaisa,
    costOfGoodsSoldPaisa,
    operatingExpensesPaisa,
    channels,
    source,
    isZeroSalesDeclaration,
    zeroSalesReason,
    evidenceFileUrl,
  } = request.body;

  if (!outletId || !businessDate) {
    throw new ApiError(400, 'MISSING_FIELDS', 'Outlet ID and Business Date are required.');
  }

  const outlet = await requireOutlet(request, outletId);
  const { cafeId } = outlet;
  const agreement = await requireAgreement(organisationId, outlet);

  // Duplicate protection check
  const existing = await SalesSubmission.findOne({
    organisationId,
    outletId: outletId.toUpperCase(),
    businessDate,
  }).lean();

  if (existing) {
    throw new ApiError(409, 'DUPLICATE_SUBMISSION', `Sales report already submitted for outlet ${outletId} on ${businessDate}. Use restatement workflow for corrections.`);
  }

  const count = await SalesSubmission.countDocuments({ organisationId });
  const submissionId = `SS-${String(count + 1).padStart(4, '0')}`;

  const eligiblePaisa = computeEligibleRevenue(
    {
      grossSalesPaisa,
      discountsPaisa,
      cancellationsPaisa,
      refundsPaisa,
      gstPaisa,
      excludedTransactionsPaisa,
      creditSalesPaisa,
      creditCollectionsPaisa,
      costOfGoodsSoldPaisa,
      operatingExpensesPaisa,
      creditSalesTreatment: 'SALES_BASIS',
    },
    'GROSS_SALES'
  );

  const submission = await SalesSubmission.create({
    submissionId,
    organisationId,
    cafeId,
    outletId: outletId.toUpperCase(),
    operatorId: agreement.operatorId,
    agreementId: agreement.agreementId,
    businessDate,
    source: source || 'MANUAL',
    isZeroSalesDeclaration: Boolean(isZeroSalesDeclaration),
    zeroSalesReason: zeroSalesReason || '',
    grossSalesPaisa: isZeroSalesDeclaration ? 0 : (grossSalesPaisa || 0),
    discountsPaisa: discountsPaisa || 0,
    cancellationsPaisa: cancellationsPaisa || 0,
    refundsPaisa: refundsPaisa || 0,
    gstPaisa: gstPaisa || 0,
    excludedTransactionsPaisa: excludedTransactionsPaisa || 0,
    creditSalesPaisa: creditSalesPaisa || 0,
    creditCollectionsPaisa: creditCollectionsPaisa || 0,
    costOfGoodsSoldPaisa: costOfGoodsSoldPaisa || 0,
    operatingExpensesPaisa: operatingExpensesPaisa || 0,
    netEligibleRevenuePaisa: eligiblePaisa,
    channels: channels || {},
    evidenceFileUrl: evidenceFileUrl || '',
    status: 'SUBMITTED',
    createdByUserId: userId,
  });

  return response.status(201).json({
    success: true,
    message: 'Sales submission recorded successfully.',
    data: { submission },
  });
});

const approveSalesSubmission = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const { id } = request.params;
  const { notes, isCertified } = request.body || {};

  const submission = await SalesSubmission.findOne({ organisationId, submissionId: id.toUpperCase() });
  if (!submission) {
    throw new ApiError(404, 'SUBMISSION_NOT_FOUND', `Sales submission ${id} not found.`);
  }

  const authorizedCafes = getOwnerAuthorizedCafes(request);
  if (authorizedCafes && !authorizedCafes.includes(submission.cafeId)) {
    throw new ApiError(403, 'CROSS_CAFE_RESOURCE_DENIED', 'You do not have access to this café.');
  }

  submission.status = isCertified ? 'CERTIFIED' : 'APPROVED';
  submission.isCertified = Boolean(isCertified);
  submission.certifiedBy = isCertified ? userId : '';
  submission.certifiedAt = isCertified ? new Date() : null;
  submission.reviewedByUserId = userId;
  submission.reviewedAt = new Date();
  submission.reviewNotes = notes || 'Approved by authorized Primary Master / Owner.';

  await submission.save();

  return response.status(200).json({
    success: true,
    message: `Sales submission ${id} marked as ${submission.status}.`,
    data: { submission },
  });
});

// ── 7. Settlement Simulation & Calculations ─────────────────────────────────

const simulateSettlement = asyncHandler(async (request, response) => {
  const { outletId, periodStart, periodEnd, rateRuleId } = request.body;

  if (!outletId || !periodStart || !periodEnd) {
    throw new ApiError(400, 'MISSING_FIELDS', 'Outlet ID, Period Start, and Period End are required.');
  }

  const result = await calculatePeriod({ request, outletId, periodStart, periodEnd, rateRuleId });

  return response.status(200).json({
    success: true,
    data: {
      simulation: {
        outletId: result.outlet.outletId,
        periodStart,
        periodEnd,
        submissionCount: result.submissions.length,
        pendingSubmissionCount: result.pendingCount,
        totalGrossSalesPaisa: result.totalGrossPaisa,
        ...result.calculation,
        isSimulation: true,
      },
    },
  });
});

// ── 8. Settlements & Authoritative Approval ─────────────────────────────────

const listSettlements = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const authorizedCafes = getOwnerAuthorizedCafes(request);
  const filter = { organisationId };
  if (authorizedCafes) {
    filter.cafeId = { $in: authorizedCafes };
  }
  if (request.query.cafeId && request.query.cafeId !== 'ALL') {
    const requestedCafe = String(request.query.cafeId).trim().toUpperCase();
    if (authorizedCafes && !authorizedCafes.includes(requestedCafe)) {
      throw new ApiError(403, 'CROSS_CAFE_RESOURCE_DENIED', 'You do not have access to this café.');
    }
    filter.cafeId = requestedCafe;
  }
  const settlements = await RevenueShareSettlement.find(filter).sort({ periodStart: -1 }).lean();
  return response.status(200).json({ success: true, data: { settlements } });
});

const createSettlement = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const {
    outletId,
    rateRuleId,
    periodKey,
    periodStart,
    periodEnd,
    dueDate,
  } = request.body;

  if (!outletId || !periodKey || !periodStart || !periodEnd) {
    throw new ApiError(400, 'MISSING_FIELDS', 'Outlet ID, Period Key, Period Start, and Period End are required.');
  }

  const existing = await RevenueShareSettlement.findOne({
    organisationId,
    outletId: outletId.toUpperCase(),
    periodKey,
  }).lean();

  if (existing) {
    throw new ApiError(409, 'SETTLEMENT_ALREADY_EXISTS', `Settlement for outlet ${outletId} on period ${periodKey} already exists (${existing.settlementId}).`);
  }

  const { outlet, agreement, rule, charges, submissions, pendingCount, calculation, totalGrossPaisa } =
    await calculatePeriod({ request, outletId, periodStart, periodEnd, rateRuleId });

  if (pendingCount > 0) {
    throw new ApiError(409, 'SALES_NOT_APPROVED', `${pendingCount} sales ${pendingCount === 1 ? 'report is' : 'reports are'} still waiting for approval in this period.`);
  }
  if (submissions.length === 0) {
    throw new ApiError(409, 'NO_APPROVED_SALES', 'There are no approved sales reports in this period.');
  }

  const count = await RevenueShareSettlement.countDocuments({ organisationId });
  const settlementId = `SET-${String(count + 1).padStart(4, '0')}`;

  const settlement = await RevenueShareSettlement.create({
    settlementId,
    organisationId,
    cafeId: outlet.cafeId,
    outletId: outlet.outletId,
    operatorId: agreement.operatorId,
    agreementId: agreement.agreementId,
    rateRuleId: rule.rateRuleId || agreement.agreementId,
    periodKey,
    periodStart,
    periodEnd,
    dueDate: dueDate || periodEnd,
    status: 'CALCULATED',
    totalGrossSalesPaisa: totalGrossPaisa,
    eligibleRevenuePaisa: calculation.eligibleRevenuePaisa,
    calculationSnapshot: {
      calculationMethod: rule.calculationMethod,
      calculationBasis: rule.calculationBasis,
      percentageApplied: rule.percentage,
      fixedAmountPaisa: rule.fixedAmountPaisa || 0,
      minimumGuaranteePaisa: rule.minimumGuaranteePaisa || 0,
      maximumCapPaisa: rule.maximumCapPaisa || 0,
    },
    baseRevenueSharePaisa: calculation.baseRevenueSharePaisa,
    fixedFeeComponentPaisa: calculation.fixedFeeComponentPaisa,
    minimumGuaranteeShortfallPaisa: calculation.minimumGuaranteeShortfallPaisa,
    capReductionPaisa: calculation.capReductionPaisa,
    recoveries: calculation.recoveries,
    netPayablePaisa: calculation.netPayablePaisa,
    balanceOutstandingPaisa: calculation.netPayablePaisa,
    calculationBreakdown: calculation.calculationBreakdown,
    createdByUserId: userId,
  });

  if (charges.length) {
    await RecoveryCharge.updateMany(
      { organisationId, recoveryId: { $in: charges.map((c) => c.recoveryId) } },
      { $set: { status: 'BILLED_IN_SETTLEMENT', settlementId } }
    );
  }

  return response.status(201).json({
    success: true,
    message: 'Settlement calculated and draft generated.',
    data: { settlement },
  });
});

const approveSettlement = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const { id } = request.params;
  const { notes } = request.body || {};

  const settlement = await RevenueShareSettlement.findOne({
    organisationId,
    settlementId: id.toUpperCase(),
  });

  if (!settlement) {
    throw new ApiError(404, 'SETTLEMENT_NOT_FOUND', `Settlement ${id} was not found.`);
  }

  const authorizedCafes = getOwnerAuthorizedCafes(request);
  if (authorizedCafes && !authorizedCafes.includes(settlement.cafeId)) {
    throw new ApiError(403, 'CROSS_CAFE_RESOURCE_DENIED', 'You do not have access to this café.');
  }

  // Idempotency check
  if (BILLED_SETTLEMENTS.includes(settlement.status)) {
    return response.status(200).json({
      success: true,
      message: 'Settlement is already approved and posted to Finance.',
      data: { settlement },
    });
  }

  // The operator owes this money to the company, so it is a receivable.
  const receivableId = `AR-RS-${settlement.settlementId}`;
  if (settlement.netPayablePaisa > 0) {
    const operator = await RevenueShareOperator.findOne({
      organisationId,
      operatorId: settlement.operatorId,
    }).lean();
    const already = await Receivable.findOne({ organisationId, receivableId }).lean();
    if (!already) {
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
      await Receivable.create({
        receivableId,
        organisationId,
        cafeId: settlement.cafeId,
        accountId: settlement.operatorId,
        customerName: operator?.legalName || settlement.operatorId,
        invoiceNumber: settlement.settlementId,
        departmentName: `Revenue share ${settlement.periodKey}`,
        originalAmountPaisa: settlement.netPayablePaisa,
        outstandingAmountPaisa: settlement.netPayablePaisa,
        issueDate: today,
        dueDate: settlement.dueDate && settlement.dueDate > today ? settlement.dueDate : today,
        status: 'OUTSTANDING',
      });
    }
  }

  settlement.status = 'APPROVED';
  settlement.approvedByUserId = userId;
  settlement.approvedAt = new Date();
  settlement.approvalNotes = notes || 'Authoritatively approved by Primary Master / Owner.';
  settlement.financePosting = {
    status: 'POSTED',
    financeInvoiceId: settlement.netPayablePaisa > 0 ? receivableId : '',
    postedAt: new Date(),
    idempotencyKey: `FPOST-${settlement.settlementId}`,
  };

  await settlement.save();

  return response.status(200).json({
    success: true,
    message: `Settlement ${id} approved and posted to Finance receivable ledger.`,
    data: { settlement },
  });
});

// ── 9. Payments & Allocations ───────────────────────────────────────────────

const listPayments = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const payments = await RevenueSharePayment.find({ organisationId }).sort({ paymentDate: -1 }).lean();
  return response.status(200).json({ success: true, data: { payments } });
});

const recordPayment = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const { operatorId, paymentDate, paymentMode, amountPaisa, transactionReferenceUtr, receiptFileUrl } = request.body;

  if (!operatorId || !paymentDate || !amountPaisa) {
    throw new ApiError(400, 'MISSING_FIELDS', 'Operator ID, Payment Date, and Amount are required.');
  }

  const count = await RevenueSharePayment.countDocuments({ organisationId });
  const paymentId = `RSP-${String(count + 1).padStart(4, '0')}`;

  const amount = Number(amountPaisa);
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new ApiError(400, 'INVALID_AMOUNT', 'The payment must be more than zero.');
  }
  const cleanOperatorId = operatorId.toUpperCase();

  // Unless told otherwise, a payment clears the oldest unpaid settlements first.
  let allocations = Array.isArray(request.body.allocations) ? request.body.allocations : null;
  if (!allocations) {
    const open = (
      await RevenueShareSettlement.find({
        organisationId,
        operatorId: cleanOperatorId,
        status: { $in: ['APPROVED', 'POSTED', 'PARTIALLY_PAID'] },
        balanceOutstandingPaisa: { $gt: 0 },
      }).lean()
    ).sort((a, b) => String(a.periodStart).localeCompare(String(b.periodStart)));
    let left = amount;
    allocations = [];
    for (const settlement of open) {
      if (left <= 0) break;
      const allocatedPaisa = Math.min(left, settlement.balanceOutstandingPaisa);
      allocations.push({ settlementId: settlement.settlementId, outletId: settlement.outletId, allocatedPaisa });
      left -= allocatedPaisa;
    }
  }

  const allocatedPaisa = allocations.reduce((sum, a) => sum + (a.allocatedPaisa || 0), 0);
  if (allocatedPaisa > amount) {
    throw new ApiError(400, 'OVER_ALLOCATED', 'More was allocated than was paid.');
  }
  const unallocatedPaisa = amount - allocatedPaisa;

  const payment = await RevenueSharePayment.create({
    paymentId,
    organisationId,
    operatorId: cleanOperatorId,
    paymentDate,
    paymentMode: paymentMode || 'BANK_TRANSFER_NEFT_RTGS',
    amountPaisa: amount,
    allocatedAmountPaisa: allocatedPaisa,
    unallocatedAmountPaisa: unallocatedPaisa,
    transactionReferenceUtr: transactionReferenceUtr || '',
    status: allocatedPaisa === amount ? 'ALLOCATED' : allocatedPaisa > 0 ? 'PARTIALLY_ALLOCATED' : 'VERIFIED',
    allocations,
    enteredByUserId: userId,
    verifiedByUserId: userId, // Default verified on entry by Primary Master
    verifiedAt: new Date(),
    receiptFileUrl: receiptFileUrl || '',
  });

  // Apply allocations to settlements
  for (const alloc of allocations) {
    await RevenueShareSettlement.updateOne(
      { organisationId, settlementId: alloc.settlementId },
      [
        {
          $set: {
            paidAmountPaisa: { $add: [{ $ifNull: ['$paidAmountPaisa', 0] }, alloc.allocatedPaisa] },
            balanceOutstandingPaisa: { $max: [0, { $subtract: ['$balanceOutstandingPaisa', alloc.allocatedPaisa] }] },
          },
        },
        { $set: { status: { $cond: [{ $lte: ['$balanceOutstandingPaisa', 0] }, 'PAID', 'PARTIALLY_PAID'] } } },
      ],
      { updatePipeline: true }
    );
    await Receivable.updateOne(
      { organisationId, receivableId: `AR-RS-${alloc.settlementId}` },
      [
        {
          $set: {
            collectedAmountPaisa: { $add: ['$collectedAmountPaisa', alloc.allocatedPaisa] },
            outstandingAmountPaisa: { $max: [0, { $subtract: ['$outstandingAmountPaisa', alloc.allocatedPaisa] }] },
          },
        },
        { $set: { status: { $cond: [{ $lte: ['$outstandingAmountPaisa', 0] }, 'COLLECTED', 'PARTIALLY_COLLECTED'] } } },
      ],
      { updatePipeline: true }
    );
  }

  return response.status(201).json({
    success: true,
    message: 'Payment recorded and allocated successfully.',
    data: { payment },
  });
});

// ── 10. Outstanding & 7-Bucket Ageing ────────────────────────────────────────

const getOutstandingAndAgeing = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const authorizedCafes = getOwnerAuthorizedCafes(request);
  const filter = {
    organisationId,
    status: { $in: ['APPROVED', 'POSTED', 'PARTIALLY_PAID'] },
    balanceOutstandingPaisa: { $gt: 0 },
  };
  if (authorizedCafes) {
    filter.cafeId = { $in: authorizedCafes };
  }

  const settlements = await RevenueShareSettlement.find(filter).lean();

  const now = new Date();
  const buckets = {
    currentPaisa: 0,
    days1_15Paisa: 0,
    days16_30Paisa: 0,
    days31_60Paisa: 0,
    days61_90Paisa: 0,
    days91_120Paisa: 0,
    days120PlusPaisa: 0,
    totalOutstandingPaisa: 0,
  };

  settlements.forEach((s) => {
    const due = new Date(s.dueDate || s.periodEnd);
    const diffDays = Math.floor((now - due) / (1000 * 60 * 60 * 24));
    const bal = s.balanceOutstandingPaisa || 0;
    buckets.totalOutstandingPaisa += bal;

    if (diffDays <= 0) {
      buckets.currentPaisa += bal;
    } else if (diffDays <= 15) {
      buckets.days1_15Paisa += bal;
    } else if (diffDays <= 30) {
      buckets.days16_30Paisa += bal;
    } else if (diffDays <= 60) {
      buckets.days31_60Paisa += bal;
    } else if (diffDays <= 90) {
      buckets.days61_90Paisa += bal;
    } else if (diffDays <= 120) {
      buckets.days91_120Paisa += bal;
    } else {
      buckets.days120PlusPaisa += bal;
    }
  });

  return response.status(200).json({
    success: true,
    data: {
      buckets,
      settlements,
    },
  });
});

// ── 11. Recoveries & Meters ─────────────────────────────────────────────────

const listRecoveries = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const recoveries = await RecoveryCharge.find({ organisationId }).sort({ periodKey: -1 }).lean();
  return response.status(200).json({ success: true, data: { recoveries } });
});

const recordMeterReading = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const { outletId, periodKey, utilityType, previousReading, currentReading, unitRatePaisa } = request.body;

  if (!outletId || !periodKey || currentReading === undefined) {
    throw new ApiError(400, 'MISSING_FIELDS', 'Outlet ID, Period Key, and Current Reading are required.');
  }

  if (!(Number(unitRatePaisa) > 0)) {
    throw new ApiError(400, 'RATE_REQUIRED', 'Enter the price per unit.');
  }
  const outlet = await requireOutlet(request, outletId);
  const agreement = await requireAgreement(organisationId, outlet);
  const units = Math.max(0, currentReading - (previousReading || 0));
  const rate = Number(unitRatePaisa);
  const amountPaisa = Math.round(units * rate);

  const count = await RecoveryCharge.countDocuments({ organisationId });
  const recoveryId = `REC-${String(count + 1).padStart(4, '0')}`;

  const recovery = await RecoveryCharge.create({
    recoveryId,
    organisationId,
    outletId: outlet.outletId,
    operatorId: agreement.operatorId,
    agreementId: agreement.agreementId,
    periodKey,
    utilityType: utilityType || 'ELECTRICITY',
    previousReading: previousReading || 0,
    currentReading,
    unitsConsumed: units,
    unitRatePaisa: rate,
    amountPaisa,
    status: 'PENDING_BILLING',
    createdByUserId: userId,
  });

  return response.status(201).json({
    success: true,
    message: 'Meter reading and utility charge recorded.',
    data: { recovery },
  });
});

// ── 12. Security Deposits ───────────────────────────────────────────────────

const getDepositLedger = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const deposits = await SecurityDeposit.find({ organisationId }).lean();
  return response.status(200).json({ success: true, data: { deposits } });
});

const recordDepositTransaction = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const { agreementId, transactionType, amountPaisa, reason, referenceDoc } = request.body;

  if (!agreementId || !amountPaisa || !transactionType) {
    throw new ApiError(400, 'MISSING_FIELDS', 'Agreement ID, Amount, and Transaction Type are required.');
  }

  let deposit = await SecurityDeposit.findOne({ organisationId, agreementId: agreementId.toUpperCase() });

  if (!deposit) {
    const count = await SecurityDeposit.countDocuments({ organisationId });
    const agreement = await RevenueShareAgreement.findOne({ organisationId, agreementId: agreementId.toUpperCase() }).lean();
    if (!agreement) {
      throw new ApiError(404, 'AGREEMENT_NOT_FOUND', `Agreement ${agreementId} was not found.`);
    }
    deposit = new SecurityDeposit({
      depositId: `DEP-${String(count + 1).padStart(4, '0')}`,
      organisationId,
      agreementId: agreementId.toUpperCase(),
      outletId: agreement.outletId,
      operatorId: agreement.operatorId,
      requiredAmountPaisa: amountPaisa,
      heldBalancePaisa: 0,
      status: 'REQUIRED',
    });
  }

  if (transactionType === 'INITIAL_DEPOSIT' || transactionType === 'TOP_UP') {
    deposit.heldBalancePaisa += amountPaisa;
    deposit.status = 'HELD_ACTIVE';
  } else if (transactionType === 'DAMAGE_DEDUCTION' || transactionType === 'DEFAULT_DEDUCTION') {
    deposit.heldBalancePaisa = Math.max(0, deposit.heldBalancePaisa - amountPaisa);
    deposit.totalDeductionsPaisa += amountPaisa;
  } else if (transactionType === 'REFUND') {
    deposit.heldBalancePaisa = Math.max(0, deposit.heldBalancePaisa - amountPaisa);
    deposit.totalRefundedPaisa += amountPaisa;
    if (deposit.heldBalancePaisa === 0) deposit.status = 'REFUNDED';
  }

  deposit.ledgerTransactions.push({
    transactionType,
    amountPaisa,
    balanceAfterPaisa: deposit.heldBalancePaisa,
    referenceDoc: referenceDoc || '',
    authorizedByUserId: userId,
    reason: reason || 'Deposit ledger update',
  });

  await deposit.save();

  return response.status(200).json({
    success: true,
    message: 'Deposit transaction recorded successfully.',
    data: { deposit },
  });
});

/**
 * POST /revenue-share/deposits — "Record Security Deposit" modal.
 * Body: { operatorId, heldBalancePaisa, requiredAmountPaisa, status: 'HELD' }.
 * The modal only knows the operator, but SecurityDeposit requires outletId and
 * agreementId — derive both from the operator's agreement. The UI status token
 * 'HELD' maps to the model's 'HELD_ACTIVE'. One deposit ledger is kept per
 * agreement (unique index), so an existing deposit is topped up instead of duplicated.
 */
const createSecurityDeposit = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const { operatorId, heldBalancePaisa, requiredAmountPaisa, notes } = request.body || {};

  if (!operatorId || heldBalancePaisa === undefined) {
    throw new ApiError(400, 'MISSING_FIELDS', 'operatorId and heldBalancePaisa are required.');
  }

  const held = Number(heldBalancePaisa) || 0;
  if (held <= 0) {
    throw new ApiError(400, 'INVALID_AMOUNT', 'heldBalancePaisa must be greater than zero.');
  }

  const normOperatorId = String(operatorId).trim().toUpperCase();
  const agreement = await RevenueShareAgreement.findOne({
    organisationId,
    operatorId: normOperatorId,
  }).lean();

  if (!agreement) {
    throw new ApiError(404, 'AGREEMENT_NOT_FOUND', `No revenue-share agreement found for operator ${normOperatorId}.`);
  }

  const required = Number(requiredAmountPaisa) || held;

  let deposit = await SecurityDeposit.findOne({ organisationId, agreementId: agreement.agreementId });

  if (deposit) {
    deposit.heldBalancePaisa += held;
    deposit.requiredAmountPaisa = Math.max(deposit.requiredAmountPaisa || 0, deposit.heldBalancePaisa);
    deposit.status = 'HELD_ACTIVE';
    deposit.ledgerTransactions.push({
      transactionType: 'TOP_UP',
      amountPaisa: held,
      balanceAfterPaisa: deposit.heldBalancePaisa,
      authorizedByUserId: userId,
      reason: 'Recorded from Revenue Share deposits screen',
    });
    await deposit.save();
  } else {
    const count = await SecurityDeposit.countDocuments({ organisationId });
    deposit = await SecurityDeposit.create({
      depositId: `DEP-${String(count + 1).padStart(4, '0')}`,
      organisationId,
      operatorId: normOperatorId,
      outletId: agreement.outletId,
      agreementId: agreement.agreementId,
      requiredAmountPaisa: required,
      heldBalancePaisa: held,
      notes: notes || '',
      status: 'HELD_ACTIVE',
      ledgerTransactions: [
        {
          transactionType: 'INITIAL_DEPOSIT',
          amountPaisa: held,
          balanceAfterPaisa: held,
          authorizedByUserId: userId,
          reason: 'Recorded from Revenue Share deposits screen',
        },
      ],
    });
  }

  return response.status(201).json({
    success: true,
    message: 'Security deposit recorded.',
    data: { deposit },
  });
});

/**
 * POST /revenue-share/recoveries — "Add Recovery Charge" modal.
 * Body: { outletId, utilityType, periodKey, unitsConsumed, amountPaisa, status: 'BILLED' }.
 * The modal only knows the outlet, but RecoveryCharge requires operatorId and
 * agreementId — derive both from the outlet's agreement. The UI utility tokens
 * CAM_CHARGES / HVAC are outside the model enum and map to CAM_COMMON_AREA, and
 * the UI status token 'BILLED' maps to the model's PENDING_BILLING.
 */
const createRecoveryCharge = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const { outletId, utilityType, periodKey, unitsConsumed, amountPaisa, status } = request.body || {};

  if (!outletId || !periodKey || !utilityType) {
    throw new ApiError(400, 'MISSING_FIELDS', 'outletId, utilityType and periodKey are required.');
  }

  const amount = Number(amountPaisa) || 0;
  if (amount <= 0) {
    throw new ApiError(400, 'INVALID_AMOUNT', 'amountPaisa must be greater than zero.');
  }

  const normOutletId = String(outletId).trim().toUpperCase();
  const agreement = await RevenueShareAgreement.findOne({
    organisationId,
    outletId: normOutletId,
  }).lean();

  if (!agreement) {
    throw new ApiError(404, 'AGREEMENT_NOT_FOUND', `No revenue-share agreement found for outlet ${normOutletId}.`);
  }

  const UTILITY_TYPE_ALIASES = { CAM_CHARGES: 'CAM_COMMON_AREA', HVAC: 'CAM_COMMON_AREA' };
  const rawUtility = String(utilityType).trim().toUpperCase();
  const normUtility = UTILITY_TYPE_ALIASES[rawUtility] || rawUtility;

  const MODEL_STATUSES = ['ESTIMATED', 'PENDING_BILLING', 'BILLED_IN_SETTLEMENT', 'SETTLED', 'ADJUSTED'];
  const rawStatus = String(status || '').trim().toUpperCase();
  const normStatus = rawStatus === 'BILLED'
    ? 'PENDING_BILLING'
    : (MODEL_STATUSES.includes(rawStatus) ? rawStatus : 'PENDING_BILLING');

  const count = await RecoveryCharge.countDocuments({ organisationId });
  const recovery = await RecoveryCharge.create({
    recoveryId: `REC-${String(count + 1).padStart(4, '0')}`,
    organisationId,
    outletId: normOutletId,
    operatorId: agreement.operatorId,
    agreementId: agreement.agreementId,
    periodKey: String(periodKey).trim().toUpperCase(),
    utilityType: normUtility,
    unitsConsumed: Number(unitsConsumed) || 0,
    amountPaisa: amount,
    status: normStatus,
    createdByUserId: userId,
  });

  return response.status(201).json({
    success: true,
    message: 'Recovery charge recorded.',
    data: { recovery },
  });
});

// ── 13. Disputes & Default Cases ────────────────────────────────────────────

const listDisputes = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const disputes = await RevenueShareDispute.find({ organisationId }).sort({ createdAt: -1 }).lean();
  return response.status(200).json({ success: true, data: { disputes } });
});

const createDispute = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const { outletId, settlementId, caseType, totalAmountPaisa, disputedAmountPaisa, reason, cureDeadline } = request.body;

  if (!outletId || !disputedAmountPaisa || !reason) {
    throw new ApiError(400, 'MISSING_FIELDS', 'Outlet ID, Disputed Amount, and Reason are required.');
  }

  const outlet = await requireOutlet(request, outletId);
  const agreement = await requireAgreement(organisationId, outlet);

  const count = await RevenueShareDispute.countDocuments({ organisationId });
  const disputeId = `DSP-${String(count + 1).padStart(4, '0')}`;

  const total = totalAmountPaisa || disputedAmountPaisa;
  const undisputed = Math.max(0, total - disputedAmountPaisa);

  const dispute = await RevenueShareDispute.create({
    disputeId,
    organisationId,
    outletId: outlet.outletId,
    operatorId: agreement.operatorId,
    agreementId: agreement.agreementId,
    settlementId: settlementId ? settlementId.toUpperCase() : null,
    caseType: caseType || 'SETTLEMENT_CALCULATION',
    totalAmountPaisa: total,
    disputedAmountPaisa,
    undisputedAmountPaisa: undisputed,
    reason,
    cureDeadline: cureDeadline || null,
    status: 'OPEN',
    createdByUserId: userId,
  });

  return response.status(201).json({
    success: true,
    message: 'Dispute case registered successfully.',
    data: { dispute },
  });
});

const resolveDispute = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const { id } = request.params;
  const { action, adjustmentPaisa, notes } = request.body || {};

  const dispute = await RevenueShareDispute.findOne({ organisationId, disputeId: id.toUpperCase() });
  if (!dispute) {
    throw new ApiError(404, 'DISPUTE_NOT_FOUND', `Dispute case ${id} was not found.`);
  }

  dispute.status = 'RESOLVED';
  dispute.resolution = {
    action: action || 'NO_CHANGE_UPHELD',
    adjustmentPaisa: adjustmentPaisa || 0,
    resolvedByUserId: userId,
    resolvedAt: new Date(),
    notes: notes || 'Resolution issued by authorized Primary Master / Owner.',
  };

  await dispute.save();

  return response.status(200).json({
    success: true,
    message: `Dispute case ${id} resolved successfully.`,
    data: { dispute },
  });
});

// ── 14. ZURF v1 Compliance Export ───────────────────────────────────────────

const exportZurfPdf = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const authorizedCafes = getOwnerAuthorizedCafes(request);
  const filter = { organisationId };
  if (authorizedCafes) {
    filter.cafeId = { $in: authorizedCafes };
  }

  const [outlets, agreements, settlements] = await Promise.all([
    LeasedOutlet.find(filter).lean(),
    RevenueShareAgreement.find(filter).lean(),
    RevenueShareSettlement.find(filter).lean(),
  ]);

  const companyBranding = await CompanyIdentityService.resolveExportBranding({ organisationId: request.auth.organisationId });
  const reportId = `ZURF-RS-${Date.now()}`;
  const totalEarnedPaisa = settlements.reduce((sum, s) => sum + (s.netPayablePaisa || 0), 0);

  return response.status(200).json({
    success: true,
    data: {
      reportId,
      title: 'ZAMORIN UNIVERSAL REPORT FORMAT (ZURF v1) — REVENUE SHARE PORTFOLIO REGISTER',
      generatedAt: new Date().toISOString(),
      generatedByUserId: userId,
      organisation: {
        legalName: companyBranding.legalName || '',
        gstin: companyBranding.gstin,
        pan: companyBranding.pan,
      },
      summary: {
        totalOutlets: outlets.length,
        activeAgreements: agreements.filter((a) => a.status === 'ACTIVE').length,
        totalRevenueShareEarnedInr: (totalEarnedPaisa / 100).toFixed(2),
        classification: 'HIGHLY CONFIDENTIAL — PRIMARY MASTER / OWNER ONLY',
      },
    },
  });
});

module.exports = {
  getOverview,
  listOutlets,
  createOutlet,
  getOutletById,
  listOperators,
  createOperator,
  getOperatorById,
  listAgreements,
  createAgreement,
  getAgreementById,
  listRateRules,
  createRateRule,
  listSalesSubmissions,
  submitSales,
  approveSalesSubmission,
  simulateSettlement,
  listSettlements,
  createSettlement,
  approveSettlement,
  listPayments,
  recordPayment,
  getOutstandingAndAgeing,
  listRecoveries,
  recordMeterReading,
  getDepositLedger,
  recordDepositTransaction,
  createSecurityDeposit,
  createRecoveryCharge,
  listDisputes,
  createDispute,
  resolveDispute,
  exportZurfPdf,
};
