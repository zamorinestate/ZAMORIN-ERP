'use strict';

/**
 * QUALITY & COMPLIANCE CONTROLLER — SCR-021
 * Food Safety Management System (FSMS), HACCP, PRP, Inspections,
 * Temperature Monitoring, Quality Holds, NCR, CAPA, Traceability,
 * Audits & Compliance Register for Zamorin Cafés.
 */

const {
  QualityChecklist,
  CHECKLIST_FREQUENCIES,
  OVERALL_RESULTS,
} = require('../models/QualityChecklist');

const {
  SequenceCounter,
} = require('../models/SequenceCounter');

const { FoodSafetyService } = require('../services/foodSafetyService');
const { FoodSafetyIncident } = require('../models/FoodSafetyIncident');
const { QualityHold, QUALITY_HOLD_STATUSES, QUALITY_HOLD_REASONS } = require('../models/QualityHold');
const { NcrRecord, NCR_SOURCES, NCR_SEVERITIES, NCR_STATUSES } = require('../models/NcrRecord');
const { CapaRecord, CAPA_SOURCES, CAPA_STATUSES } = require('../models/CapaRecord');

const { QualityAudit, QUALITY_AUDIT_TYPES } = require('../models/QualityAudit');
const { TemperatureLog } = require('../models/TemperatureLog');
const { CleaningTask } = require('../models/CleaningTask');
const { PestControlRecord } = require('../models/PestControlRecord');
const { CalibrationRecord } = require('../models/CalibrationRecord');
const { BusinessLicence } = require('../models/BusinessLicence');
const { InventoryLot } = require('../models/InventoryLot');
const { GlobalInventoryItem } = require('../models/GlobalInventoryItem');
const { Vendor } = require('../models/Vendor');
const { Cafe } = require('../models/Cafe');
const { InventoryLotService } = require('../services/inventoryLotService');
const RecallTraceService = require('../services/recallTraceService');

const {
  asyncHandler,
} = require('../utils/asyncHandler');

const {
  ApiError,
} = require('../utils/ApiError');

const {
  recordRequestAudit,
} = require('../services/auditService');

const { resolveEffectiveCafeScope, assertResourceCafeOwnership } = require('../utils/cafeScope');

function normalizeId(value) {
  return typeof value === 'string'
    ? value.trim().toUpperCase()
    : '';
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
  const cleanCafe = cafeId.trim().toUpperCase();
  const role = request?.auth?.role;
  if (role === 'MASTER') return;
  if (role === 'OWNER') {
    const assignedCafeIds = (request?.auth?.assignedCafeIds || []).map((c) => String(c).trim().toUpperCase());
    if (!assignedCafeIds.includes(cleanCafe)) {
      throw new ApiError(
        403,
        'CAFE_ACCESS_DENIED',
        'You do not have access to this café.'
      );
    }
    return;
  }
  const effectiveCafe = resolveEffectiveCafeScope(request);
  if (effectiveCafe && effectiveCafe !== cleanCafe) {
    throw new ApiError(
      403,
      'CAFE_ACCESS_DENIED',
      'You do not have access to this café.'
    );
  }
}

/** The standard checks every café works with. */
const QUALITY_TEMPLATES = [
    {
      templateId: 'QC-TMPL-OPEN-01',
      version: 'v2.4',
      title: 'Opening Hygiene & Food Safety Readiness',
      category: 'DAILY_OPERATIONS',
      frequency: 'DAILY',
      area: 'Entire Café & Kitchen',
      targetTime: '06:30',
      questions: [
        { id: 'q1', text: 'All staff in clean uniform, aprons, and hair restraints?', type: 'YES_NO', critical: true },
        { id: 'q2', text: 'Handwash stations fully stocked with soap, warm water & paper towels?', type: 'YES_NO', critical: true },
        { id: 'q3', text: 'All chillers operating within 1.0°C – 4.0°C range?', type: 'TEMPERATURE', critical: true },
        { id: 'q4', text: 'Food contact surfaces sanitised with approved quat sanitizer (200 ppm)?', type: 'YES_NO', critical: false },
        { id: 'q5', text: 'No evidence of pest intrusion or damaged seals overnight?', type: 'YES_NO', critical: true },
      ],
    },
    {
      templateId: 'QC-TMPL-CLOSE-01',
      version: 'v2.1',
      title: 'Closing Sanitation & Waste Lockdown',
      category: 'DAILY_OPERATIONS',
      frequency: 'DAILY',
      area: 'Back of House & Bar',
      targetTime: '23:00',
      questions: [
        { id: 'q1', text: 'All open dairy and perishables sealed, labelled, and dated?', type: 'YES_NO', critical: true },
        { id: 'q2', text: 'Espresso machine groupheads, portafilters, and steam wands backflushed & soaked?', type: 'YES_NO', critical: false },
        { id: 'q3', text: 'Bins emptied, sanitized, and lined with fresh heavy-duty bags?', type: 'YES_NO', critical: false },
        { id: 'q4', text: 'All refrigeration doors verified closed with magnetic gaskets sealed tight?', type: 'YES_NO', critical: true },
      ],
    },
    {
      templateId: 'QC-TMPL-TEMP-01',
      version: 'v1.8',
      title: 'Mid-Day Cold Chain & Holding Temperature Audit',
      category: 'TEMPERATURE_MONITORING',
      frequency: 'PER_SHIFT',
      area: 'Refrigeration Units',
      targetTime: '14:00',
      questions: [
        { id: 'q1', text: 'Display Chiller Temperature (°C)', type: 'TEMPERATURE', expectedRange: '1.0 - 4.0' },
        { id: 'q2', text: 'Main Walk-In Chiller Temperature (°C)', type: 'TEMPERATURE', expectedRange: '1.0 - 4.0' },
        { id: 'q3', text: 'Deep Freeze Storage Temperature (°C)', type: 'TEMPERATURE', expectedRange: '-22.0 - -18.0' },
      ],
    },
    {
      templateId: 'QC-TMPL-RECV-01',
      version: 'v1.5',
      title: 'Goods Receiving Quality & GRN Inspection',
      category: 'SUPPLIER_QUALITY',
      frequency: 'AD_HOC',
      area: 'Receiving Dock',
      questions: [
        { id: 'q1', text: 'Delivery vehicle clean, free from odors and pests?', type: 'YES_NO', critical: true },
        { id: 'q2', text: 'Refrigerated goods core temp <= 4.0°C at arrival?', type: 'TEMPERATURE', critical: true },
        { id: 'q3', text: 'Packaging intact with FSSAI licence and batch details legible?', type: 'YES_NO', critical: true },
      ],
    },
];

/** The cafés this person may see, narrowed to ?cafeId= when it is given. */
function cafeFilter(request) {
  const requested = normalizeId(request.query?.cafeId);
  if (requested && requested !== 'ALL') {
    assertCafeAccess(request, requested);
    return { cafeId: requested };
  }
  if (request.auth.role === 'MASTER') return {};
  return { cafeId: { $in: (request.auth.assignedCafeIds || []).map(normalizeId) } };
}

function requireCafe(request) {
  const cafeId = normalizeId(request.body?.cafeId);
  if (!cafeId || cafeId === 'ALL') throw new ApiError(400, 'CAFE_ID_REQUIRED', 'Choose a café.');
  assertCafeAccess(request, cafeId);
  return cafeId;
}

const nextId = (organisationId, key, prefix) =>
  SequenceCounter.generateId({ organisationId, sequenceKey: key, prefix, minimumDigits: 4 });

const DAY = 86400000;
const daysUntil = (date) => Math.ceil((new Date(date).getTime() - Date.now()) / DAY);

/** Latest record per key, from rows sorted newest first. */
function latestBy(rows, keyOf) {
  const seen = new Map();
  for (const row of rows) if (!seen.has(keyOf(row))) seen.set(keyOf(row), row);
  return [...seen.values()];
}

/** Licences, pest visits and calibrations with the date each one is next due. */
async function complianceItems(organisationId, scope) {
  const licenceScope = scope.cafeId ? { $or: [{ cafeId: scope.cafeId }, { cafeId: null }] } : {};
  const [licences, pest, calibrations, cafes] = await Promise.all([
    BusinessLicence.find({ organisationId, isDeleted: false, ...licenceScope }).limit(500).lean(),
    PestControlRecord.find({ organisationId, ...scope }).sort({ serviceDate: -1 }).limit(500).lean(),
    CalibrationRecord.find({ organisationId, ...scope }).sort({ calibrationDate: -1 }).limit(500).lean(),
    Cafe.find({ organisationId, ...scope, 'registrations.fssai.number': { $nin: [null, ''] } })
      .select('cafeId registrations.fssai').limit(200).lean(),
  ]);
  const item = (row) => {
    const daysRemaining = row.validUntil ? daysUntil(row.validUntil) : null;
    let status = 'CURRENT';
    if (row.stopped) status = row.stopped;
    else if (daysRemaining !== null && daysRemaining < 0) status = 'EXPIRED';
    else if (daysRemaining !== null && daysRemaining <= 30) status = 'DUE_SOON';
    return { ...row, stopped: undefined, daysRemaining, status };
  };
  const known = new Set(licences.map((row) => row.referenceNumber));
  return [
    ...licences.map((row) => item({
      id: row.licenceId, cafeId: row.cafeId, requirement: row.licenceType.replace(/_/g, ' '), authority: row.authority,
      category: 'STATUTORY_LICENCE', licenceNumber: row.referenceNumber, validUntil: row.isPerpetual ? null : row.expiryDate,
      responsibleOfficer: row.responsiblePerson, stopped: row.status === 'ACTIVE' ? null : row.status,
    })),
    ...cafes.filter((cafe) => !known.has(cafe.registrations.fssai.number)).map((cafe) => {
      const fssai = cafe.registrations.fssai;
      return item({
        id: `FSSAI-${cafe.cafeId}`, cafeId: cafe.cafeId, requirement: 'FSSAI licence', authority: fssai.issuingAuthority,
        category: 'STATUTORY_LICENCE', licenceNumber: fssai.number, validUntil: fssai.isPerpetual ? null : fssai.validTill,
        responsibleOfficer: '', stopped: fssai.status && fssai.status !== 'ACTIVE' ? fssai.status : null,
      });
    }),
    ...latestBy(pest, (row) => row.cafeId).map((row) => item({
      id: row.recordId, cafeId: row.cafeId, requirement: 'Pest control visit', authority: row.serviceProvider,
      category: 'PEST_CONTROL', licenceNumber: row.certificateNumber || '', validUntil: row.nextDueDate, responsibleOfficer: '',
    })),
    ...latestBy(calibrations, (row) => `${row.cafeId}:${row.assetId}`).map((row) => item({
      id: row.calibrationId, cafeId: row.cafeId, requirement: `Calibration: ${row.assetName}`, authority: row.performedBy,
      category: 'EQUIPMENT_CALIBRATION', licenceNumber: row.certificateNumber || '', validUntil: row.nextDueDate,
      responsibleOfficer: '', stopped: row.status === 'FAILED' ? 'FAILED' : null,
    })),
  ].sort((a, b) => (a.daysRemaining ?? 99999) - (b.daysRemaining ?? 99999));
}

/**
 * 1. GET /api/v1/quality/overview
 */
const getQualityOverview = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const scope = cafeFilter(request);
  const filter = { organisationId, ...scope };
  const today = getIstBusinessDate();
  const dailyTitles = QUALITY_TEMPLATES.filter((row) => row.frequency !== 'AD_HOC').map((row) => row.title);

  const [
    recentChecklists, totalChecklists, cafes, doneToday, holds, ncrs, capas,
    lateCleaning, openCleaning, badReadings, temperatures, compliance,
  ] = await Promise.all([
    QualityChecklist.find(filter).sort({ createdAt: -1 }).limit(10).lean(),
    QualityChecklist.countDocuments(filter),
    Cafe.find({ organisationId, status: 'ACTIVE', ...scope }).select('cafeId').limit(500).lean(),
    QualityChecklist.find({ ...filter, inspectionDate: today, title: { $in: dailyTitles } })
      .select('cafeId title').limit(1000).lean(),
    QualityHold.find({ ...filter, status: 'ON_HOLD' }).sort({ placedAt: -1 }).limit(200).lean(),
    NcrRecord.find({ ...filter, status: { $nin: ['CLOSED', 'REJECTED'] } }).sort({ reportedAt: -1 }).limit(200).lean(),
    CapaRecord.find({ ...filter, status: { $ne: 'CLOSED' } }).sort({ dueDate: 1 }).limit(200).lean(),
    CleaningTask.countDocuments({
      ...filter,
      $or: [{ status: 'MISSED' }, { status: { $in: ['DUE', 'IN_PROGRESS'] }, dueDateTime: { $lt: new Date() } }],
    }),
    CleaningTask.countDocuments({ ...filter, status: { $in: ['DUE', 'IN_PROGRESS', 'MISSED', 'VERIFICATION_REQUIRED'] } }),
    TemperatureLog.find({ ...filter, status: 'OUT_OF_RANGE' }).sort({ recordedAt: -1 }).limit(100).lean(),
    TemperatureLog.find(filter).sort({ recordedAt: -1 }).limit(5).lean(),
    complianceItems(organisationId, scope),
  ]);

  const done = new Set(doneToday.map((row) => `${row.cafeId}:${row.title}`)).size;
  const lateCapas = capas.filter((row) => row.status !== 'VERIFICATION' && new Date(row.dueDate) < new Date());
  const toVerify = capas.filter((row) => row.status === 'VERIFICATION');
  const dueItems = compliance.filter((row) => row.status !== 'CURRENT');

  const actionCentreItems = [];
  const act = (list, type, deepTab, severity, title, description) => {
    if (list.length) actionCentreItems.push({ id: `act-${deepTab}-${type}`, type, title, description, deepTab, severity });
  };
  act(badReadings, 'TEMPERATURE', 'temperatures', 'CRITICAL', `${badReadings.length} temperature reading(s) out of range`,
    badReadings[0] && `${badReadings[0].equipmentName || badReadings[0].monitoringPointName}: ${badReadings[0].readingCelsius}°C. Record what was done.`);
  act(holds, 'QUALITY_HOLD', 'holds', 'CRITICAL', `${holds.length} batch(es) on hold`,
    holds[0] && `${holds[0].itemName} (${holds[0].lotNumber}) is waiting for a decision.`);
  act(ncrs, 'OPEN_NCR', 'ncrs', 'ATTENTION', `${ncrs.length} open problem report(s)`, ncrs[0]?.title);
  act(toVerify, 'CAPA_VERIFICATION', 'capas', 'ATTENTION', `${toVerify.length} corrective action(s) to check`, toVerify[0]?.title);
  act(lateCapas, 'CAPA_LATE', 'capas', 'ATTENTION', `${lateCapas.length} corrective action(s) overdue`, lateCapas[0]?.title);
  act(dueItems, 'COMPLIANCE', 'compliance', 'ATTENTION', `${dueItems.length} licence or service date(s) need attention`,
    dueItems[0] && `${dueItems[0].requirement}: ${dueItems[0].status.replace(/_/g, ' ').toLowerCase()}`);

  return response.status(200).json({
    success: true,
    data: {
      kpis: {
        checksDueToday: Math.max(0, cafes.length * dailyTitles.length - done),
        overdueActions: lateCleaning + lateCapas.length,
        openNcrs: ncrs.length,
        complianceDueSoon: dueItems.length,
        activeHoldsCount: holds.length,
        openCapasCount: capas.length,
        openExcursions: badReadings.length,
        openCleaningTasks: openCleaning,
        totalCompletedChecks: totalChecklists,
      },
      actionCentreItems,
      recentChecklists,
      temperatures,
    },
    correlationId: request.correlationId || null,
  });
});

/**
 * 2. GET /api/v1/quality/checklists
 */
const listChecklists = asyncHandler(async (request, response) => {
  const page = parsePositiveInteger(request.query.page, 1, 1000);
  const limit = parsePositiveInteger(request.query.limit, 25, 100);
  const skip = (page - 1) * limit;

  const filter = { organisationId: request.auth.organisationId, ...cafeFilter(request) };
  const { date } = request.query;

  if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
    filter.inspectionDate = date;
  }

  const [checklists, total] = await Promise.all([
    QualityChecklist.find(filter)
      .select('-__v -version')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    QualityChecklist.countDocuments(filter),
  ]);

  return response.status(200).json({
    success: true,
    data: {
      checklists,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    },
    correlationId: request.correlationId || null,
  });
});

/**
 * 3. POST /api/v1/quality/checklists
 */
const submitChecklist = asyncHandler(async (request, response) => {
  const { cafeId: rawCafeId, title, frequency, items, overallResult, actionRequired, templateId, templateVersion } = request.body || {};

  const cafeId = normalizeId(rawCafeId);
  if (!cafeId) {
    throw new ApiError(400, 'CAFE_ID_REQUIRED', 'cafeId is required.');
  }
  assertCafeAccess(request, cafeId);

  const titleText = typeof title === 'string' ? title.trim() : '';
  if (!titleText) {
    throw new ApiError(400, 'TITLE_REQUIRED', 'Checklist title is required.');
  }

  if (!Array.isArray(items) || items.length === 0) {
    throw new ApiError(400, 'ITEMS_REQUIRED', 'Checklist items are required.');
  }

  const normResult = normalizeId(overallResult);
  if (!OVERALL_RESULTS.includes(normResult)) {
    throw new ApiError(400, 'INVALID_RESULT', `overallResult must be one of: ${OVERALL_RESULTS.join(', ')}.`);
  }

  const seqId = await SequenceCounter.generateId({
    organisationId: request.auth.organisationId,
    sequenceKey: 'QUALITY_CHECKLIST',
    prefix: 'QC',
    minimumDigits: 4,
  });

  const checklist = new QualityChecklist({
    checklistId: seqId,
    organisationId: request.auth.organisationId,
    cafeId,
    title: titleText,
    frequency: CHECKLIST_FREQUENCIES.includes(normalizeId(frequency)) ? normalizeId(frequency) : 'DAILY',
    items,
    overallResult: normResult,
    inspectionDate: getIstBusinessDate(),
    inspectedByUserId: request.auth.userId,
    actionRequired: typeof actionRequired === 'string' ? actionRequired.trim() : '',
  });

  await checklist.save();

  // If Critical Fail, auto-trigger NCR
  if (normResult === 'CRITICAL_FAIL') {
    const ncrSeqId = await nextId(request.auth.organisationId, 'QUALITY_NCR', 'NCR');
    await NcrRecord.create({
      ncrId: ncrSeqId,
      organisationId: request.auth.organisationId,
      cafeId,
      source: 'CHECKLIST_CRITICAL_FAIL',
      severity: 'CRITICAL',
      title: `Critical Failure in ${titleText}`,
      description: items.filter((row) => row.isPassed === false).map((row) => row.itemName).join('; ').slice(0, 1500),
      immediateAction: typeof actionRequired === 'string' ? actionRequired.trim() : '',
      status: 'OPEN',
      reportedBy: request.auth.userId,
      reportedAt: new Date(),
      checklistId: seqId,
    });
  }

  await recordRequestAudit({
    request,
    module: 'QUALITY',
    action: 'SUBMIT_QUALITY_CHECKLIST',
    entityType: 'QUALITY_CHECKLIST',
    entityId: seqId,
    after: { checklistId: seqId, cafeId, result: normResult, templateId, templateVersion },
    result: 'SUCCESS',
    riskClassification: normResult === 'CRITICAL_FAIL' ? 'HIGH' : 'LOW',
  });

  return response.status(201).json({
    success: true,
    data: { checklist: checklist.toObject() },
    correlationId: request.correlationId || null,
  });
});

/**
 * 4. GET /api/v1/quality/templates
 */
const listTemplates = asyncHandler(async (request, response) => {
  const templates = QUALITY_TEMPLATES;

  return response.status(200).json({
    success: true,
    data: { templates },
    correlationId: request.correlationId || null,
  });
});

/**
 * 5. GET /api/v1/quality/temperatures & POST /api/v1/quality/temperatures
 */
/**
 * 5. Temperature Monitoring & Excursions (Food Safety R02-01)
 */
const listTemperatures = asyncHandler(async (request, response) => {
  const { excursionsOnly, limit } = request.query || {};
  const logs = await TemperatureLog.find({
    organisationId: request.auth.organisationId,
    ...cafeFilter(request),
    ...(excursionsOnly === 'true' ? { isExcursion: true } : {}),
  }).sort({ recordedAt: -1 }).limit(parsePositiveInteger(limit, 50, 200)).lean();

  return response.status(200).json({
    success: true,
    data: { temperatures: logs },
    correlationId: request.correlationId || null,
  });
});

const recordTemperature = asyncHandler(async (request, response) => {
  const {
    cafeId: rawCafeId,
    monitoringPoint,
    monitoringPointName,
    equipmentId,
    equipmentName,
    assetId,
    assetName,
    location,
    readingCelsius,
    expectedMinCelsius = 1.0,
    expectedMaxCelsius = 4.0,
    minimumAllowedCelsius,
    maximumAllowedCelsius,
    operatorSessionId,
    notes = '',
    remarks = '',
  } = request.body || {};

  const cafeId = normalizeId(rawCafeId);
  if (!cafeId) throw new ApiError(400, 'CAFE_ID_REQUIRED', 'cafeId is required.');
  assertCafeAccess(request, cafeId);

  if (readingCelsius === undefined || readingCelsius === null || readingCelsius === '' || Number.isNaN(Number(readingCelsius))) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Numeric temperature reading in Celsius is required.');
  }

  const min = minimumAllowedCelsius !== undefined ? Number(minimumAllowedCelsius) : Number(expectedMinCelsius);
  const max = maximumAllowedCelsius !== undefined ? Number(maximumAllowedCelsius) : Number(expectedMaxCelsius);

  const logRecord = await FoodSafetyService.recordTemperature({
    organisationId: request.auth.organisationId,
    cafeId,
    monitoringPoint: monitoringPoint || 'REFRIGERATOR',
    monitoringPointName: monitoringPointName || location || '',
    equipmentId: equipmentId || assetId || null,
    equipmentName: equipmentName || assetName || monitoringPointName || '',
    readingCelsius: Number(readingCelsius),
    minimumAllowedCelsius: min,
    maximumAllowedCelsius: max,
    recordedByUserId: request.auth.userId,
    operatorSessionId,
    remarks: remarks || notes,
  });

  return response.status(201).json({
    success: true,
    data: { temperature: logRecord },
    correlationId: request.correlationId || null,
  });
});

const applyCorrectiveAction = asyncHandler(async (request, response) => {
  const { id } = request.params;
  const { cafeId: rawCafeId, correctiveAction, resolvedReadingCelsius, remarks = '' } = request.body || {};

  const cafeId = normalizeId(rawCafeId);
  if (!cafeId) throw new ApiError(400, 'CAFE_ID_REQUIRED', 'cafeId is required.');
  assertCafeAccess(request, cafeId);

  if (!correctiveAction || !correctiveAction.trim()) {
    throw new ApiError(400, 'ACTION_REQUIRED', 'Corrective action details are required.');
  }

  const updatedLog = await FoodSafetyService.applyCorrectiveAction({
    organisationId: request.auth.organisationId,
    cafeId,
    logId: id,
    correctiveAction: correctiveAction.trim(),
    resolvedReadingCelsius,
    actionTakenByUserId: request.auth.userId,
    remarks,
  });

  return response.status(200).json({
    success: true,
    data: { temperature: updatedLog },
    correlationId: request.correlationId || null,
  });
});

/**
 * 5b. Cleaning & Sanitation Tasks (Food Safety R02-01)
 */
const listCleaningTasks = asyncHandler(async (request, response) => {
  const filter = { organisationId: request.auth.organisationId, ...cafeFilter(request) };
  await CleaningTask.updateMany({ ...filter, status: 'DUE', dueDateTime: { $lt: new Date() } }, { $set: { status: 'MISSED' } });
  if (request.query.status) filter.status = normalizeId(request.query.status);
  const rows = await CleaningTask.find(filter).sort({ dueDateTime: 1 }).limit(parsePositiveInteger(request.query.limit, 50, 200)).lean();

  return response.status(200).json({
    success: true,
    data: { tasks: rows },
    correlationId: request.correlationId || null,
  });
});

const createCleaningTask = asyncHandler(async (request, response) => {
  const { cafeId: rawCafeId, areaOrEquipment, procedure, frequency, assignedRole, assignedUserId, dueDateTime, remarks } = request.body || {};

  const cafeId = normalizeId(rawCafeId);
  if (!cafeId) throw new ApiError(400, 'CAFE_ID_REQUIRED', 'cafeId is required.');
  assertCafeAccess(request, cafeId);

  if (!areaOrEquipment || !procedure || !dueDateTime) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'areaOrEquipment, procedure, and dueDateTime are required.');
  }

  const task = await FoodSafetyService.createCleaningTask({
    organisationId: request.auth.organisationId,
    cafeId,
    areaOrEquipment,
    procedure,
    frequency,
    assignedRole,
    assignedUserId,
    dueDateTime,
    remarks,
  });

  return response.status(201).json({
    success: true,
    data: { task },
    correlationId: request.correlationId || null,
  });
});

const completeCleaningTask = asyncHandler(async (request, response) => {
  const { id } = request.params;
  const { cafeId: rawCafeId, verifiedByUserId, remarks } = request.body || {};

  const cafeId = normalizeId(rawCafeId);
  if (!cafeId) throw new ApiError(400, 'CAFE_ID_REQUIRED', 'cafeId is required.');
  assertCafeAccess(request, cafeId);

  const task = await FoodSafetyService.completeCleaningTask({
    organisationId: request.auth.organisationId,
    cafeId,
    taskId: id,
    completedByUserId: request.auth.userId,
    verifiedByUserId,
    remarks,
  });

  return response.status(200).json({
    success: true,
    data: { task },
    correlationId: request.correlationId || null,
  });
});

/**
 * 5c. Pest Control Register (Food Safety R02-01)
 */
const listPestControl = asyncHandler(async (request, response) => {
  const filter = { organisationId: request.auth.organisationId, ...cafeFilter(request) };
  const rows = await PestControlRecord.find(filter).sort({ serviceDate: -1 }).limit(parsePositiveInteger(request.query.limit, 50, 200)).lean();

  return response.status(200).json({
    success: true,
    data: { pestControlRecords: rows },
    correlationId: request.correlationId || null,
  });
});

const recordPestControl = asyncHandler(async (request, response) => {
  const {
    cafeId: rawCafeId,
    serviceProvider,
    vendorId,
    serviceDate,
    areasTreated,
    treatmentAction,
    findings,
    followUpRequired,
    nextDueDate,
    certificateNumber,
    remarks,
  } = request.body || {};

  const cafeId = normalizeId(rawCafeId);
  if (!cafeId) throw new ApiError(400, 'CAFE_ID_REQUIRED', 'cafeId is required.');
  assertCafeAccess(request, cafeId);

  if (!serviceProvider || !treatmentAction || !serviceDate || !nextDueDate) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'serviceProvider, treatmentAction, serviceDate, and nextDueDate are required.');
  }

  const record = await FoodSafetyService.recordPestControl({
    organisationId: request.auth.organisationId,
    cafeId,
    serviceProvider,
    vendorId,
    serviceDate,
    areasTreated,
    treatmentAction,
    findings,
    followUpRequired,
    nextDueDate,
    certificateNumber,
    recordedByUserId: request.auth.userId,
    remarks,
  });

  return response.status(201).json({
    success: true,
    data: { pestControlRecord: record },
    correlationId: request.correlationId || null,
  });
});

/**
 * 5d. Calibration Register (Food Safety R02-01)
 */
const listCalibrations = asyncHandler(async (request, response) => {
  const filter = { organisationId: request.auth.organisationId, ...cafeFilter(request) };
  const rows = await CalibrationRecord.find(filter).sort({ nextDueDate: 1 }).limit(parsePositiveInteger(request.query.limit, 50, 200)).lean();

  return response.status(200).json({
    success: true,
    data: { calibrations: rows },
    correlationId: request.correlationId || null,
  });
});

const recordCalibration = asyncHandler(async (request, response) => {
  const {
    cafeId: rawCafeId,
    assetId,
    assetName,
    equipmentType,
    calibrationDate,
    result,
    certificateNumber,
    nextDueDate,
    performedBy,
    remarks,
  } = request.body || {};

  const cafeId = normalizeId(rawCafeId);
  if (!cafeId) throw new ApiError(400, 'CAFE_ID_REQUIRED', 'cafeId is required.');
  assertCafeAccess(request, cafeId);

  if (!assetId || !assetName || !calibrationDate || !nextDueDate || !performedBy) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'assetId, assetName, calibrationDate, nextDueDate, and performedBy are required.');
  }

  const cal = await FoodSafetyService.recordCalibration({
    organisationId: request.auth.organisationId,
    cafeId,
    assetId,
    assetName,
    equipmentType,
    calibrationDate,
    result,
    certificateNumber,
    nextDueDate,
    performedBy,
    recordedByUserId: request.auth.userId,
    remarks,
  });

  return response.status(201).json({
    success: true,
    data: { calibration: cal },
    correlationId: request.correlationId || null,
  });
});

/**
 * 6. Quality Holds: listQualityHolds, createQualityHold, releaseQualityHold
 */
const listQualityHolds = asyncHandler(async (request, response) => {
  const rows = await QualityHold.find({ organisationId: request.auth.organisationId, ...cafeFilter(request) })
    .sort({ placedAt: -1 }).limit(200).lean();

  return response.status(200).json({
    success: true,
    data: { holds: rows },
    correlationId: request.correlationId || null,
  });
});

const createQualityHold = asyncHandler(async (request, response) => {
  const { lotNumber, itemSku, itemName, quantityHeld, unit, reason, description } = request.body || {};
  const { organisationId, userId } = request.auth;
  const cafeId = requireCafe(request);
  const lotId = normalizeId(lotNumber);

  if (!lotId) throw new ApiError(400, 'VALIDATION_ERROR', 'Choose the batch to hold.');
  if (await QualityHold.exists({ organisationId, cafeId, lotNumber: lotId, status: 'ON_HOLD' })) {
    throw new ApiError(409, 'ALREADY_ON_HOLD', 'This batch is already on hold.');
  }

  // A hold on a real stock batch also takes that batch out of use.
  const lot = await InventoryLot.findOne({ organisationId, cafeId, lotId });
  const item = lot ? await GlobalInventoryItem.findOne({ organisationId, itemId: lot.itemId }).select('name sku baseUnit').lean() : null;
  const name = String(itemName || item?.name || '').trim();
  if (!name) throw new ApiError(400, 'VALIDATION_ERROR', 'Name the item to hold.');
  if (lot && !['QUARANTINE', 'RECALL_HOLD'].includes(lot.status)) {
    await InventoryLotService.quarantineLot({ organisationId, cafeId, lotId, reason: description || reason, userId });
  }

  const holdId = await nextId(organisationId, 'QUALITY_HOLD', 'QHOLD');
  const hold = await QualityHold.create({
    holdId,
    organisationId,
    cafeId,
    lotNumber: lotId,
    itemSku: itemSku || item?.sku || undefined,
    itemName: name,
    quantityHeld: lot ? lot.quantityBase : Number(quantityHeld) || 1,
    unit: unit || item?.baseUnit || lot?.unit || 'kg',
    reason: QUALITY_HOLD_REASONS.includes(normalizeId(reason)) ? normalizeId(reason) : 'OTHER',
    description: description || '',
    status: 'ON_HOLD',
    placedBy: userId,
    placedAt: new Date(),
  });

  await recordRequestAudit({
    request,
    module: 'QUALITY',
    action: 'CREATE_QUALITY_HOLD',
    entityType: 'QUALITY_HOLD',
    entityId: holdId,
    after: hold,
    result: 'SUCCESS',
    riskClassification: 'HIGH',
  });

  return response.status(201).json({
    success: true,
    data: { hold: hold.toObject ? hold.toObject() : hold },
    correlationId: request.correlationId || null,
  });
});

const releaseQualityHold = asyncHandler(async (request, response) => {
  const { id } = request.params;
  const { organisationId, userId } = request.auth;
  let disposition = normalizeId(request.body?.disposition) || 'RELEASE';
  if (disposition === 'RETURN_TO_VENDOR') disposition = 'RETURN_TO_SUPPLIER';
  const dispositionNotes = String(request.body?.dispositionNotes || '').trim();

  if (!['RELEASE', 'DISPOSE', 'RETURN_TO_SUPPLIER', 'REWORK'].includes(disposition)) {
    throw new ApiError(400, 'INVALID_DISPOSITION', 'Choose release, dispose or return to supplier.');
  }
  if (!dispositionNotes) throw new ApiError(400, 'REASON_REQUIRED', 'Write why this was decided.');

  const hold = await QualityHold.findOne({ holdId: id, organisationId });
  if (!hold) {
    throw new ApiError(404, 'HOLD_NOT_FOUND', 'Quality hold record not found.');
  }
  assertCafeAccess(request, hold.cafeId);
  if (hold.status !== 'ON_HOLD') throw new ApiError(409, 'ALREADY_DECIDED', 'This hold was already decided.');

  const backInUse = ['RELEASE', 'REWORK'].includes(disposition);
  const lot = await InventoryLot.findOne({ organisationId, cafeId: hold.cafeId, lotId: hold.lotNumber }).lean();
  if (lot?.status === 'RECALL_HOLD' && backInUse) {
    throw new ApiError(409, 'RECALL_ACTIVE', 'This batch is part of a recall. Close the recall first.');
  }
  if (lot && ['QUARANTINE', 'RECALL_HOLD'].includes(lot.status)) {
    await InventoryLotService.disposeLot({
      organisationId,
      cafeId: hold.cafeId,
      lotId: hold.lotNumber,
      dispositionStatus: backInUse ? 'RELEASE' : disposition === 'DISPOSE' ? 'DESTROY' : 'RETURN_TO_VENDOR',
      dispositionReason: dispositionNotes,
      userId,
    });
  }

  hold.status = backInUse ? 'RELEASED' : 'DISPOSED';
  hold.disposition = disposition;
  hold.dispositionNotes = dispositionNotes;
  hold.releasedBy = userId;
  hold.releasedAt = new Date();
  await hold.save();

  await recordRequestAudit({
    request,
    module: 'QUALITY',
    action: 'RELEASE_QUALITY_HOLD',
    entityType: 'QUALITY_HOLD',
    entityId: hold.holdId,
    after: { holdId: hold.holdId, status: hold.status, disposition },
    result: 'SUCCESS',
    riskClassification: 'MEDIUM',
  });

  return response.status(200).json({
    success: true,
    data: { hold: hold.toObject ? hold.toObject() : hold },
    correlationId: request.correlationId || null,
  });
});

/**
 * 7. NCRs & CAPAs
 */
const listNcrs = asyncHandler(async (request, response) => {
  const rows = await NcrRecord.find({ organisationId: request.auth.organisationId, ...cafeFilter(request) })
    .sort({ reportedAt: -1 }).limit(200).lean();

  return response.status(200).json({
    success: true,
    data: { ncrs: rows },
    correlationId: request.correlationId || null,
  });
});

const createNcr = asyncHandler(async (request, response) => {
  const { title, description, immediateAction } = request.body || {};
  const { organisationId, userId } = request.auth;
  const cafeId = requireCafe(request);
  if (!String(title || '').trim()) throw new ApiError(400, 'VALIDATION_ERROR', 'NCR title is required.');
  const wanted = normalizeId(request.body?.source);
  const source = NCR_SOURCES.includes(wanted) ? wanted : wanted === 'RECEIVING_INSPECTION' ? 'SUPPLIER_QUALITY' : 'MANUAL_OBSERVATION';
  const severity = NCR_SEVERITIES.includes(normalizeId(request.body?.severity)) ? normalizeId(request.body.severity) : 'MAJOR';

  const ncrId = await nextId(organisationId, 'QUALITY_NCR', 'NCR');
  const ncr = await NcrRecord.create({
    ncrId,
    organisationId,
    cafeId,
    source,
    severity,
    title: String(title).trim(),
    description: description || '',
    immediateAction: immediateAction || '',
    status: 'OPEN',
    reportedBy: userId,
    reportedAt: new Date(),
  });

  await recordRequestAudit({
    request,
    module: 'QUALITY',
    action: 'CREATE_NCR',
    entityType: 'NCR',
    entityId: ncrId,
    after: ncr,
    result: 'SUCCESS',
    riskClassification: severity === 'CRITICAL' ? 'HIGH' : 'MEDIUM',
  });

  return response.status(201).json({
    success: true,
    data: { ncr: ncr.toObject ? ncr.toObject() : ncr },
    correlationId: request.correlationId || null,
  });
});

const closeNcr = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const notes = String(request.body?.resolutionNotes || '').trim();
  if (!notes) throw new ApiError(400, 'REASON_REQUIRED', 'Write how the problem was solved.');
  const ncr = await NcrRecord.findOne({ organisationId, ncrId: normalizeId(request.params.id) });
  if (!ncr) throw new ApiError(404, 'NCR_NOT_FOUND', 'Problem report not found.');
  assertCafeAccess(request, ncr.cafeId);
  if (['CLOSED', 'REJECTED'].includes(ncr.status)) throw new ApiError(409, 'ALREADY_DECIDED', 'This report is already closed.');
  if (await CapaRecord.exists({ organisationId, sourceReferenceId: ncr.ncrId, status: { $ne: 'CLOSED' } })) {
    throw new ApiError(409, 'CAPA_OPEN', 'Close its corrective action first.');
  }
  ncr.auditHistory.push({ action: 'CLOSED', performedBy: userId, previousStatus: ncr.status, newStatus: 'CLOSED', notes });
  ncr.status = 'CLOSED';
  ncr.resolutionNotes = notes;
  ncr.resolvedBy = userId;
  ncr.resolvedAt = new Date();
  await ncr.save();
  await recordRequestAudit({
    request, module: 'QUALITY', action: 'CLOSE_NCR', entityType: 'NCR', entityId: ncr.ncrId, cafeId: ncr.cafeId,
    after: { status: 'CLOSED', notes },
  });
  return response.status(200).json({ success: true, data: { ncr }, correlationId: request.correlationId || null });
});

const listCapas = asyncHandler(async (request, response) => {
  const rows = await CapaRecord.find({ organisationId: request.auth.organisationId, ...cafeFilter(request) })
    .sort({ createdAt: -1 }).limit(200).lean();

  return response.status(200).json({
    success: true,
    data: { capas: rows },
    correlationId: request.correlationId || null,
  });
});

const createCapa = asyncHandler(async (request, response) => {
  const { ncrId, title, rootCauseAnalysis, actionPlan, preventiveActionPlan, assignedOwnerUserId, targetDate } = request.body || {};
  const { organisationId, userId } = request.auth;
  const cafeId = requireCafe(request);
  const text = (value) => String(value || '').trim();
  if (!text(title)) throw new ApiError(400, 'VALIDATION_ERROR', 'CAPA title is required.');
  if (!text(rootCauseAnalysis) || !text(actionPlan)) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Write why it happened and what will be done.');
  }

  const ncr = ncrId ? await NcrRecord.findOne({ organisationId, cafeId, ncrId: normalizeId(ncrId) }) : null;
  if (ncrId && !ncr) throw new ApiError(404, 'NCR_NOT_FOUND', 'Problem report not found.');
  const capaId = await nextId(organisationId, 'QUALITY_CAPA', 'CAPA');
  const sources = { TEMPERATURE_MONITORING: 'TEMPERATURE_EXCURSION', CHECKLIST_CRITICAL_FAIL: 'HYGIENE_CHECKLIST', HYGIENE_FAILURE: 'HYGIENE_CHECKLIST' };
  const source = ncr ? sources[ncr.source] || ncr.source : 'OPERATIONAL_ANOMALY';
  const capa = await CapaRecord.create({
    capaId,
    organisationId,
    cafeId,
    title: text(title),
    source: CAPA_SOURCES.includes(source) ? source : 'OPERATIONAL_ANOMALY',
    sourceReferenceId: ncr?.ncrId || capaId,
    findingDescription: ncr?.description || ncr?.title || text(title),
    rootCauseAnalysis: text(rootCauseAnalysis),
    correctiveActionPlan: text(actionPlan),
    preventiveActionPlan: text(preventiveActionPlan) || text(actionPlan),
    assignedOwnerUserId: normalizeId(assignedOwnerUserId) || userId,
    dueDate: targetDate ? new Date(targetDate) : new Date(Date.now() + 14 * DAY),
    status: 'REMEDIATION',
  });
  if (ncr) {
    ncr.capaId = capaId;
    ncr.status = 'INVESTIGATING';
    await ncr.save();
  }

  await recordRequestAudit({
    request,
    module: 'QUALITY',
    action: 'CREATE_CAPA',
    entityType: 'CAPA',
    entityId: capaId,
    after: capa,
    result: 'SUCCESS',
    riskClassification: 'HIGH',
  });

  return response.status(201).json({
    success: true,
    data: { capa: capa.toObject ? capa.toObject() : capa },
    correlationId: request.correlationId || null,
  });
});

/** The person in charge says the work is done; someone then checks that it helped. */
const recordCapaAction = asyncHandler(async (request, response) => {
  const notes = String(request.body?.actionTakenNotes || '').trim();
  if (!notes) throw new ApiError(400, 'VALIDATION_ERROR', 'Write what was done.');
  const capa = await CapaRecord.findOne({ organisationId: request.auth.organisationId, capaId: normalizeId(request.params.id) });
  if (!capa) throw new ApiError(404, 'CAPA_NOT_FOUND', 'CAPA record not found.');
  assertCafeAccess(request, capa.cafeId);
  if (capa.status === 'CLOSED') throw new ApiError(409, 'ALREADY_DECIDED', 'This corrective action is already closed.');
  capa.actionTakenNotes = notes;
  capa.actionTakenAt = new Date();
  capa.status = 'VERIFICATION';
  await capa.save();
  await recordRequestAudit({
    request, module: 'QUALITY', action: 'CAPA_ACTION_DONE', entityType: 'CAPA', entityId: capa.capaId, cafeId: capa.cafeId,
    after: { status: capa.status, notes },
  });
  return response.status(200).json({ success: true, data: { capa }, correlationId: request.correlationId || null });
});

const verifyCapa = asyncHandler(async (request, response) => {
  const { id } = request.params;
  const notes = String(request.body?.notes || '').trim();
  const effectiveness = normalizeId(request.body?.effectiveness || 'EFFECTIVE') === 'EFFECTIVE' ? 'EFFECTIVE' : 'NOT_EFFECTIVE';

  const capa = await CapaRecord.findOne({
    capaId: id,
    organisationId: request.auth.organisationId,
  });
  if (!capa) {
    throw new ApiError(404, 'CAPA_NOT_FOUND', 'CAPA record not found.');
  }
  assertCafeAccess(request, capa.cafeId);
  if (capa.status === 'CLOSED') throw new ApiError(409, 'ALREADY_DECIDED', 'This corrective action is already closed.');

  // An action that did not help goes back to be worked on.
  capa.effectivenessStatus = effectiveness;
  capa.status = effectiveness === 'EFFECTIVE' ? 'CLOSED' : 'REMEDIATION';
  capa.verificationNotes = notes;
  capa.verifiedByUserId = request.auth.userId;
  capa.verifiedAt = new Date();
  await capa.save();

  await recordRequestAudit({
    request,
    module: 'QUALITY',
    action: 'VERIFY_CAPA_EFFECTIVENESS',
    entityType: 'CAPA',
    entityId: capa.capaId,
    after: { capaId: capa.capaId, status: capa.status, effectivenessStatus: effectiveness },
    result: 'SUCCESS',
    riskClassification: 'LOW',
  });

  return response.status(200).json({
    success: true,
    data: { capa },
    correlationId: request.correlationId || null,
  });
});

/**
 * 8. Audits & Compliance
 */
const listAudits = asyncHandler(async (request, response) => {
  const audits = await QualityAudit.find({ organisationId: request.auth.organisationId, ...cafeFilter(request) })
    .sort({ auditDate: -1 }).limit(200).lean();
  return response.status(200).json({ success: true, data: { audits }, correlationId: request.correlationId || null });
});

const createAudit = asyncHandler(async (request, response) => {
  const { title, auditType, leadAuditor, auditDate, scorePercentage, findings } = request.body || {};
  const { organisationId, userId } = request.auth;
  const cafeId = requireCafe(request);
  if (!String(title || '').trim() || !String(leadAuditor || '').trim()) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Title and auditor are required.');
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(auditDate || '') || auditDate > getIstBusinessDate()) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Give the date of the audit. It cannot be in the future.');
  }
  const score = scorePercentage === '' || scorePercentage === undefined || scorePercentage === null ? null : Number(scorePercentage);
  if (score !== null && !(score >= 0 && score <= 100)) throw new ApiError(400, 'VALIDATION_ERROR', 'The score must be 0 to 100.');
  const lines = String(findings || '').split('\n').map((line) => line.trim()).filter(Boolean);

  const audit = await QualityAudit.create({
    auditId: await nextId(organisationId, 'QUALITY_AUDIT', 'QAUD'),
    organisationId,
    cafeId,
    title: String(title).trim(),
    auditType: QUALITY_AUDIT_TYPES.includes(normalizeId(auditType)) ? normalizeId(auditType) : 'INTERNAL',
    leadAuditor: String(leadAuditor).trim(),
    auditDate,
    scorePercentage: score,
    findings: lines.join('\n'),
    findingsCount: lines.length,
    recordedByUserId: userId,
  });
  await recordRequestAudit({
    request, module: 'QUALITY', action: 'RECORD_QUALITY_AUDIT', entityType: 'QUALITY_AUDIT', entityId: audit.auditId, cafeId,
    after: { title: audit.title, score },
  });
  return response.status(201).json({ success: true, data: { audit }, correlationId: request.correlationId || null });
});

const getComplianceRegister = asyncHandler(async (request, response) => {
  const compliance = await complianceItems(request.auth.organisationId, cafeFilter(request));
  return response.status(200).json({ success: true, data: { compliance }, correlationId: request.correlationId || null });
});

const addLicence = asyncHandler(async (request, response) => {
  const { licenceType, authority, referenceNumber, issueDate, expiryDate, responsiblePerson } = request.body || {};
  const { organisationId } = request.auth;
  const cafeId = requireCafe(request);
  const number = String(referenceNumber || '').trim();
  if (!number || !String(authority || '').trim() || !issueDate) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Number, issuing authority and issue date are required.');
  }
  if (expiryDate && new Date(expiryDate) <= new Date(issueDate)) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'The expiry date must be after the issue date.');
  }
  if (await BusinessLicence.exists({ organisationId, cafeId, referenceNumber: number, isDeleted: false })) {
    throw new ApiError(409, 'DUPLICATE_LICENCE', 'This licence is already in the register.');
  }
  const licence = await BusinessLicence.create({
    organisationId,
    cafeId,
    licenceId: await nextId(organisationId, 'BUSINESS_LICENCE', 'LIC'),
    licenceType: normalizeId(licenceType) || 'OTHER_BUSINESS_PERMIT',
    authority: String(authority).trim(),
    referenceNumber: number,
    issueDate: new Date(issueDate),
    expiryDate: expiryDate ? new Date(expiryDate) : null,
    isPerpetual: !expiryDate,
    responsiblePerson: String(responsiblePerson || '').trim(),
  });
  await recordRequestAudit({
    request, module: 'QUALITY', action: 'ADD_LICENCE', entityType: 'BUSINESS_LICENCE', entityId: licence.licenceId, cafeId,
    after: { licenceType: licence.licenceType, referenceNumber: number },
  });
  return response.status(201).json({ success: true, data: { licence }, correlationId: request.correlationId || null });
});

/**
 * 9. GET /api/v1/quality/traceability?lotNumber=
 * Where a batch came from, where it is now, and which bills used it.
 */
const getTraceability = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const searchedLot = String(request.query.lotNumber || '').trim();
  const reply = (trace) => response.status(200).json({ success: true, data: { trace }, correlationId: request.correlationId || null });
  if (!searchedLot) return reply({ searchedLot: '', found: false });

  const scope = cafeFilter(request);
  const lots = await InventoryLot.find({
    organisationId, ...scope, $or: [{ lotId: searchedLot.toUpperCase() }, { supplierLot: searchedLot }],
  }).limit(100).lean();
  if (!lots.length) return reply({ searchedLot, found: false });

  const lot = lots[0];
  const bySupplierLot = lot.supplierLot && lot.supplierLot === searchedLot;
  const [item, vendor, forward] = await Promise.all([
    GlobalInventoryItem.findOne({ organisationId, itemId: lot.itemId }).select('name baseUnit').lean(),
    lot.vendorId ? Vendor.findOne({ organisationId, vendorId: lot.vendorId }).select('name gstNumber').lean() : null,
    RecallTraceService.traceForward({
      organisationId, ...(bySupplierLot ? { supplierLot: lot.supplierLot, itemId: lot.itemId } : { lotId: lot.lotId }),
    }),
  ]);
  const allowed = new Set(lots.map((row) => row.cafeId));
  const bills = forward.affectedBills.filter((bill) => request.auth.role === 'MASTER' || allowed.has(bill.cafeId));
  const sum = (rows, field) => Number(rows.reduce((total, row) => total + (row[field] || 0), 0).toFixed(3));
  const held = lots.filter((row) => ['QUARANTINE', 'RECALL_HOLD'].includes(row.status));
  const received = sum(lots, 'initialQuantity');
  const left = sum(lots, 'quantityBase');

  return reply({
    searchedLot,
    found: true,
    itemName: item?.name || lot.itemId,
    unit: item?.baseUnit || lot.unit,
    lots: lots.map((row) => ({
      lotId: row.lotId, cafeId: row.cafeId, status: row.status, storageLocation: row.storageLocation,
      quantity: row.quantityBase, received: row.initialQuantity, expiryDate: row.expiryDate,
    })),
    backwardTrace: {
      supplier: vendor?.name || '', gstin: vendor?.gstNumber || '', purchaseOrder: lot.procurementReference || '',
      supplierLot: lot.supplierLot || '', receiptDate: lot.receivedAt, batchQuantityReceived: received,
    },
    forwardTrace: {
      inventoryStatus: held.length === lots.length ? 'ON_HOLD' : held.length ? 'PARTLY_ON_HOLD' : lot.status,
      remainingQuantity: left, heldQuantity: sum(held, 'quantityBase'), usedQuantity: Number(Math.max(0, received - left).toFixed(3)),
      bills: bills.slice(0, 50).map((bill) => ({
        billId: bill.billId, invoiceNumber: bill.invoiceNumber, cafeId: bill.cafeId, createdAt: bill.createdAt,
      })),
      billCount: bills.length,
    },
    traceGapCheck: { supplierLinked: Boolean(vendor), poLinked: Boolean(lot.procurementReference) },
  });
});

/**
 * 10. GET /api/v1/quality/integrity
 * Counts what is open, late or expired right now.
 */
const getQualityIntegrity = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const scope = cafeFilter(request);
  const filter = { organisationId, ...scope };
  const now = new Date();
  const [excursions, oldHolds, lateCapas, lateCleaning, openCritical, compliance, cafes] = await Promise.all([
    TemperatureLog.countDocuments({ ...filter, status: 'OUT_OF_RANGE' }),
    QualityHold.countDocuments({ ...filter, status: 'ON_HOLD', placedAt: { $lt: new Date(now.getTime() - 7 * DAY) } }),
    CapaRecord.countDocuments({ ...filter, status: { $ne: 'CLOSED' }, dueDate: { $lt: now } }),
    CleaningTask.countDocuments({
      ...filter, $or: [{ status: 'MISSED' }, { status: { $in: ['DUE', 'IN_PROGRESS'] }, dueDateTime: { $lt: now } }],
    }),
    NcrRecord.countDocuments({ ...filter, severity: 'CRITICAL', status: { $nin: ['CLOSED', 'REJECTED'] } }),
    complianceItems(organisationId, scope),
    Cafe.find({ organisationId, status: 'ACTIVE', ...scope }).select('cafeId').limit(500).lean(),
  ]);
  const licensed = new Set(compliance
    .filter((row) => row.category === 'STATUTORY_LICENCE' && /FSSAI/i.test(row.requirement) && row.status !== 'EXPIRED')
    .map((row) => row.cafeId));
  const unlicensed = cafes.filter((cafe) => !licensed.has(cafe.cafeId) && !licensed.has(null)).length;
  const expired = (category) => compliance.filter((row) => row.category === category && ['EXPIRED', 'FAILED'].includes(row.status)).length;
  const check = (rule, count, bad, good) => ({
    rule, count, status: count ? 'FAIL' : 'PASS', description: count ? `${count} ${bad}` : good,
  });
  const checks = [
    check('FSSAI licence', unlicensed, 'café(s) have no valid FSSAI licence recorded.', 'Every café has one recorded.'),
    check('Other licences', expired('STATUTORY_LICENCE'), 'licence(s) have expired.', 'None have expired.'),
    check('Pest control', expired('PEST_CONTROL'), 'café(s) are past the next visit date.', 'No visit is overdue.'),
    check('Calibration', expired('EQUIPMENT_CALIBRATION'), 'instrument(s) are overdue or failed.', 'None are overdue.'),
    check('Temperatures', excursions, 'reading(s) out of range have no action recorded.', 'Every bad reading has an action.'),
    check('Cleaning', lateCleaning, 'cleaning task(s) are late.', 'No cleaning task is late.'),
    check('Batches on hold', oldHolds, 'batch(es) have been on hold for more than 7 days.', 'None have waited longer than 7 days.'),
    check('Corrective actions', lateCapas, 'corrective action(s) are past their date.', 'None are past their date.'),
    check('Critical problems', openCritical, 'critical report(s) are still open.', 'None are open.'),
  ];
  const passed = checks.filter((row) => row.status === 'PASS').length;

  return response.status(200).json({
    success: true,
    data: {
      integrityScore: Math.round((passed / checks.length) * 100),
      totalChecks: checks.length,
      allPassed: passed === checks.length,
      checks,
      auditedAt: now.toISOString(),
    },
    correlationId: request.correlationId || null,
  });
});

// ── Food Safety Incidents & Complaints (R02-06) ──────────────────────────────
const listFoodSafetyIncidents = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const { incidentType, severity, status } = request.query;

  const filter = { organisationId, ...cafeFilter(request) };
  if (incidentType) filter.incidentType = incidentType.toUpperCase();
  if (severity) filter.severity = severity.toUpperCase();
  if (status) filter.status = status.toUpperCase();

  const incidents = await FoodSafetyIncident.find(filter).sort({ createdAt: -1 }).lean();

  return response.status(200).json({
    success: true,
    data: {
      incidents,
      totalCount: incidents.length,
    },
  });
});

const recordFoodSafetyIncident = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const cafeId = requireCafe(request);
  const {
    incidentType,
    severity = 'MEDIUM',
    customerName,
    customerContact,
    billId,
    menuItemId,
    menuItemName,
    lotId,
    description,
    sampleRetained,
    sampleStorageLocation,
  } = request.body || {};

  if (!incidentType || !description) {
    throw new ApiError(400, 'VALIDATION_FAILED', 'incidentType and description are required.');
  }

  const incidentId = await nextId(organisationId, 'FOOD_SAFETY_INCIDENT', 'FSI');

  const incident = await FoodSafetyIncident.create({
    incidentId,
    organisationId,
    cafeId,
    incidentType,
    severity,
    status: 'REPORTED',
    customerName: customerName || '',
    customerContact: customerContact || '',
    billId: billId || '',
    menuItemId: menuItemId || '',
    menuItemName: menuItemName || '',
    lotId: lotId || '',
    description,
    sampleRetained: Boolean(sampleRetained),
    sampleStorageLocation: sampleStorageLocation || '',
    reportedByUserId: userId,
    reportedAt: new Date(),
  });

  await recordRequestAudit({
    request,
    module: 'QUALITY',
    action: 'FOOD_SAFETY_INCIDENT_RECORDED',
    entityType: 'FoodSafetyIncident',
    entityId: incidentId,
    cafeId,
    metadata: {
      incidentType,
      severity,
      menuItemId,
      billId,
    },
  });

  return response.status(201).json({
    success: true,
    message: `Food safety incident ${incidentId} logged.`,
    data: { incident },
  });
});

const resolveFoodSafetyIncident = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const { incidentId } = request.params;
  const { investigationFindings, correctiveAction, status = 'RESOLVED' } = request.body || {};

  const incident = await FoodSafetyIncident.findOne({
    organisationId,
    incidentId: incidentId.toUpperCase(),
  });

  if (!incident) {
    throw new ApiError(404, 'NOT_FOUND', `Food safety incident ${incidentId} not found.`);
  }
  assertCafeAccess(request, incident.cafeId);
  const { cafeId } = incident;

  if (investigationFindings !== undefined) incident.investigationFindings = investigationFindings;
  if (correctiveAction !== undefined) incident.correctiveAction = correctiveAction;
  incident.status = status.toUpperCase();
  incident.resolvedAt = new Date();
  incident.resolvedByUserId = userId;

  await incident.save();

  await recordRequestAudit({
    request,
    module: 'QUALITY',
    action: 'FOOD_SAFETY_INCIDENT_RESOLVED',
    entityType: 'FoodSafetyIncident',
    entityId: incidentId,
    cafeId,
    metadata: {
      status: incident.status,
      correctiveAction,
    },
  });

  return response.status(200).json({
    success: true,
    message: `Incident ${incidentId} updated to ${incident.status}.`,
    data: { incident },
  });
});

module.exports = {
  getQualityOverview,
  listChecklists,
  submitChecklist,
  listTemplates,
  listTemperatures,
  recordTemperature,
  applyCorrectiveAction,
  listCleaningTasks,
  createCleaningTask,
  completeCleaningTask,
  listPestControl,
  recordPestControl,
  listCalibrations,
  recordCalibration,
  listFoodSafetyIncidents,
  recordFoodSafetyIncident,
  resolveFoodSafetyIncident,
  listQualityHolds,
  createQualityHold,
  releaseQualityHold,
  listNcrs,
  createNcr,
  closeNcr,
  listCapas,
  createCapa,
  recordCapaAction,
  verifyCapa,
  listAudits,
  createAudit,
  addLicence,
  getComplianceRegister,
  getTraceability,
  getQualityIntegrity,
};
