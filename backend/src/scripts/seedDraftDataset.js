'use strict';

/**
 * Draft dataset seeder + client correction loop.
 *
 * Generates provisional operational data (vendors, customers, assets, expenses,
 * leave, maintenance, tables, reservations, temperature logs, quality
 * checklists, hygiene inspections, cleaning tasks, wastage) together with the
 * statutory temperature rules and hygiene templates those screens need, writes
 * it to MongoDB flagged as GENERATED/DRAFT, and emits a Correction Pack
 * workbook the client can edit. A returned workbook is applied with
 * `--apply=<file>`, which flips the touched rows to CLIENT_CORRECTED/CONFIRMED.
 *
 * Usage (from backend/):
 *   node src/scripts/seedDraftDataset.js --export=./review/Zamorin_Draft_Correction_Pack.xlsx
 *   node src/scripts/seedDraftDataset.js --apply=./review/returned.xlsx
 *   node src/scripts/seedDraftDataset.js --export=... --no-write
 */

const fs = require('fs');
const path = require('path');

const { Vendor } = require('../models/Vendor');
const { Customer } = require('../models/Customer');
const { Asset } = require('../models/Asset');
const { Expense } = require('../models/Expense');
const { LeaveRequest } = require('../models/LeaveRequest');
const { MaintenanceJob } = require('../models/MaintenanceJob');
const { Reservation } = require('../models/Reservation');
const { DiningTable } = require('../models/DiningTable');
const { TemperatureLog } = require('../models/TemperatureLog');
const { QualityChecklist } = require('../models/QualityChecklist');
const { CleaningTask } = require('../models/CleaningTask');
const { HygieneInspection } = require('../models/HygieneInspection');
const { HygieneChecklistTemplate } = require('../models/HygieneChecklistTemplate');
const { FoodSafetyTemperatureRule } = require('../models/FoodSafetyTemperatureRule');
const { WastageRecord } = require('../models/WastageRecord');
const { buildDraftDataset } = require('./datasets/draftDataGenerator');
const { buildWorkbook } = require('./datasets/xlsxWriter');
const { readWorkbook } = require('./datasets/xlsxReader');

const DEFAULT_ORGANISATION_ID = 'ZAMORIN';

// ── unit helpers ─────────────────────────────────────────────────────────────

function paiseToRupees(paisa) {
  return Number(((Number(paisa) || 0) / 100).toFixed(2));
}

function rupeesToPaise(value) {
  return Math.round(Number(value || 0) * 100);
}

/** Render a Date as an IST `YYYY-MM-DD HH:mm` string for the workbook. */
function istDateTime(value) {
  if (!value) return '';
  const shifted = new Date(new Date(value).getTime() + 5.5 * 60 * 60 * 1000).toISOString();
  return `${shifted.slice(0, 10)} ${shifted.slice(11, 16)}`;
}

/** Parse `YYYY-MM-DD HH:mm` (IST) back into a Date. */
function parseIstDateTime(value) {
  const match = String(value).trim().match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2}))?$/);
  if (!match) return null;
  return new Date(`${match[1]}T${match[2]}:${match[3] || '00'}+05:30`);
}

// ── Domain specifications ────────────────────────────────────────────────────
//
// Each spec maps a MongoDB field to a Correction Pack column. `toSheet` and
// `fromSheet` convert between storage units (paise, Date) and what a human
// should see in Excel.

const DOMAIN_SPECS = [
  {
    key: 'vendors',
    sheet: 'Vendors',
    model: Vendor,
    idField: 'vendorId',
    idLabel: 'vendor_id',
    title: 'Suppliers',
    fields: [
      { key: 'name', label: 'supplier_name' },
      { key: 'tradeName', label: 'trade_name' },
      { key: 'category', label: 'category' },
      { key: 'supplierType', label: 'supplier_type' },
      { key: 'phone', label: 'phone' },
      { key: 'email', label: 'email' },
      { key: 'gstNumber', label: 'gstin' },
      { key: 'paymentTerms', label: 'payment_terms' },
      { key: 'status', label: 'status' },
    ],
  },
  {
    key: 'customers',
    sheet: 'Customers',
    model: Customer,
    idField: 'customerId',
    idLabel: 'customer_id',
    title: 'Customers',
    fields: [
      { key: 'name', label: 'name' },
      { key: 'phone', label: 'phone' },
      { key: 'email', label: 'email' },
      { key: 'tier', label: 'tier' },
      { key: 'status', label: 'status' },
      { key: 'preferredCafeId', label: 'preferred_cafe' },
      { key: 'totalVisits', label: 'total_visits', type: 'number' },
      {
        key: 'totalSpendPaisa',
        label: 'total_spend_inr',
        type: 'number',
        toSheet: (p) => Number(((p || 0) / 100).toFixed(2)),
        fromSheet: (v) => Math.round(Number(v || 0) * 100),
      },
      { key: 'pointsBalance', label: 'points_balance', type: 'number' },
      {
        key: 'lastVisitAt',
        label: 'last_visit_date',
        type: 'date',
        toSheet: (d) => (d ? new Date(d).toISOString().slice(0, 10) : ''),
        fromSheet: (v) => (v ? new Date(`${String(v).slice(0, 10)}T00:00:00.000Z`) : null),
      },
    ],
  },
  {
    key: 'assets',
    sheet: 'Assets',
    model: Asset,
    idField: 'assetId',
    idLabel: 'asset_id',
    title: 'Assets',
    fields: [
      { key: 'name', label: 'asset_name' },
      { key: 'category', label: 'category' },
      { key: 'cafeId', label: 'cafe_id' },
      { key: 'placementArea', label: 'location' },
      { key: 'manufacturer', label: 'manufacturer' },
      { key: 'model', label: 'model' },
      { key: 'serialNumber', label: 'serial_number' },
      { key: 'purchaseDate', label: 'purchase_date', type: 'date-string' },
      {
        key: 'acquisitionCostPaisa',
        label: 'cost_inr',
        type: 'number',
        toSheet: (p) => Number(((p || 0) / 100).toFixed(2)),
        fromSheet: (v) => Math.round(Number(v || 0) * 100),
      },
      { key: 'warrantyExpiryDate', label: 'warranty_expiry', type: 'date-string' },
      { key: 'nextMaintenanceDue', label: 'next_maintenance_due', type: 'date-string' },
      { key: 'condition', label: 'condition' },
      { key: 'operationalStatus', label: 'operational_status' },
    ],
  },
  {
    key: 'expenses',
    sheet: 'Expenses',
    model: Expense,
    idField: 'expenseId',
    idLabel: 'expense_id',
    title: 'Expenses',
    fields: [
      { key: 'cafeId', label: 'cafe_id' },
      { key: 'businessDate', label: 'business_date' },
      { key: 'category', label: 'category' },
      { key: 'description', label: 'description' },
      { key: 'amountPaisa', label: 'amount_inr', type: 'number', toSheet: paiseToRupees, fromSheet: rupeesToPaise },
      { key: 'paymentMethod', label: 'payment_method' },
      { key: 'vendorName', label: 'vendor_name' },
      { key: 'invoiceNumber', label: 'invoice_number' },
      { key: 'status', label: 'status' },
      { key: 'receiptStatus', label: 'receipt_status' },
    ],
    afterChanges(doc) {
      // `amount` and `totalPaisa` are derived; keep them in step with the edit.
      doc.amount = Number((doc.amountPaisa / 100).toFixed(2));
      doc.totalPaisa = doc.amountPaisa + (doc.taxPaisa || 0);
    },
  },
  {
    key: 'leaveRequests',
    sheet: 'Leave',
    model: LeaveRequest,
    idField: 'leaveId',
    idLabel: 'leave_id',
    title: 'Leave requests',
    fields: [
      { key: 'cafeId', label: 'cafe_id' },
      { key: 'userId', label: 'employee_code' },
      { key: 'leaveType', label: 'leave_type' },
      { key: 'startDate', label: 'start_date' },
      { key: 'endDate', label: 'end_date' },
      { key: 'requestedDays', label: 'days', type: 'number' },
      { key: 'reason', label: 'reason' },
      { key: 'status', label: 'status' },
      { key: 'decisionReason', label: 'decision_reason' },
    ],
  },
  {
    key: 'maintenanceJobs',
    sheet: 'Maintenance',
    model: MaintenanceJob,
    idField: 'jobId',
    idLabel: 'job_id',
    title: 'Maintenance jobs',
    fields: [
      { key: 'cafeId', label: 'cafe_id' },
      { key: 'assetId', label: 'asset_id' },
      { key: 'maintenanceType', label: 'maintenance_type' },
      { key: 'scheduledDate', label: 'scheduled_date', type: 'date-string' },
      { key: 'issueDescription', label: 'issue' },
      { key: 'workSummary', label: 'work_done' },
      { key: 'status', label: 'status' },
      { key: 'result', label: 'result' },
      { key: 'costPaisa', label: 'cost_inr', type: 'number', toSheet: paiseToRupees, fromSheet: rupeesToPaise },
      { key: 'technicianName', label: 'technician' },
      { key: 'completedAt', label: 'completed_on', type: 'date' },
    ],
  },
  {
    key: 'diningTables',
    sheet: 'Tables',
    model: DiningTable,
    idField: 'tableId',
    idLabel: 'table_id',
    title: 'Dining tables',
    fields: [
      { key: 'cafeId', label: 'cafe_id' },
      { key: 'tableNumber', label: 'table_number' },
      { key: 'section', label: 'section' },
      { key: 'seatingCapacity', label: 'seats', type: 'number' },
      { key: 'status', label: 'status' },
    ],
  },
  {
    key: 'reservations',
    sheet: 'Reservations',
    model: Reservation,
    idField: 'reservationId',
    idLabel: 'reservation_id',
    title: 'Reservations',
    fields: [
      { key: 'bookingReference', label: 'booking_reference' },
      { key: 'cafeId', label: 'cafe_id' },
      { key: 'guestName', label: 'guest_name' },
      { key: 'guestPhone', label: 'guest_phone' },
      { key: 'partySize', label: 'party_size', type: 'number' },
      { key: 'bookingTime', label: 'booking_time', type: 'datetime', toSheet: istDateTime, fromSheet: parseIstDateTime },
      { key: 'assignedTableNumber', label: 'table_number' },
      { key: 'sourceChannel', label: 'source_channel' },
      { key: 'status', label: 'status' },
      { key: 'specialRequests', label: 'special_requests' },
    ],
  },
  {
    // Statutory rule configuration — seeded so the temperature screens can
    // evaluate readings, but not part of the client correction workbook.
    key: 'temperatureRules',
    sheet: 'Temperature Rules',
    model: FoodSafetyTemperatureRule,
    idField: 'ruleId',
    idLabel: 'rule_id',
    title: 'Temperature rules',
    pack: false,
    fields: [
      { key: 'name', label: 'rule_name' },
      { key: 'foodCategory', label: 'food_category' },
      { key: 'processType', label: 'process_type' },
      { key: 'status', label: 'status' },
      { key: 'version', label: 'version', type: 'number' },
    ],
  },
  {
    // Versioned checklist definition — configuration, not correctable data.
    key: 'hygieneTemplates',
    sheet: 'Hygiene Templates',
    model: HygieneChecklistTemplate,
    idField: 'templateId',
    idLabel: 'template_id',
    title: 'Hygiene templates',
    pack: false,
    fields: [
      { key: 'title', label: 'title' },
      { key: 'frequency', label: 'frequency' },
      { key: 'status', label: 'status' },
      { key: 'version', label: 'version', type: 'number' },
    ],
  },
  {
    key: 'temperatureLogs',
    sheet: 'Temperature Logs',
    model: TemperatureLog,
    idField: 'logId',
    idLabel: 'log_id',
    title: 'Temperature logs',
    fields: [
      { key: 'cafeId', label: 'cafe_id' },
      { key: 'monitoringPointName', label: 'monitoring_point' },
      { key: 'monitoringPoint', label: 'point_type' },
      { key: 'readingCelsius', label: 'reading_c', type: 'number' },
      { key: 'minimumAllowedCelsius', label: 'min_c', type: 'number' },
      { key: 'maximumAllowedCelsius', label: 'max_c', type: 'number' },
      { key: 'status', label: 'status' },
      { key: 'recordedAt', label: 'recorded_at', type: 'datetime', toSheet: istDateTime, fromSheet: parseIstDateTime },
      { key: 'recordedByUserId', label: 'recorded_by' },
      { key: 'correctiveAction', label: 'corrective_action' },
    ],
    afterChanges(doc) {
      const out = (doc.minimumAllowedCelsius != null && doc.readingCelsius < doc.minimumAllowedCelsius) ||
        (doc.maximumAllowedCelsius != null && doc.readingCelsius > doc.maximumAllowedCelsius);
      if (!doc.isExcursion) {
        doc.status = out ? 'OUT_OF_RANGE' : 'WITHIN_RANGE';
      }
      doc.ruleEvaluationStatus = out ? 'FAIL' : 'PASS';
    },
  },
  {
    key: 'qualityChecklists',
    sheet: 'Quality Checklists',
    model: QualityChecklist,
    idField: 'checklistId',
    idLabel: 'checklist_id',
    title: 'Quality checklists',
    fields: [
      { key: 'cafeId', label: 'cafe_id' },
      { key: 'title', label: 'title' },
      { key: 'frequency', label: 'frequency' },
      { key: 'overallResult', label: 'result' },
      { key: 'inspectionDate', label: 'inspection_date', type: 'date-string' },
      { key: 'inspectedByUserId', label: 'inspected_by' },
      { key: 'actionRequired', label: 'action_required' },
    ],
  },
  {
    key: 'hygieneInspections',
    sheet: 'Hygiene Inspections',
    model: HygieneInspection,
    idField: 'inspectionId',
    idLabel: 'inspection_id',
    title: 'Hygiene inspections',
    fields: [
      { key: 'cafeId', label: 'cafe_id' },
      { key: 'templateId', label: 'template_id' },
      { key: 'overallResult', label: 'result' },
      { key: 'status', label: 'status' },
      { key: 'inspectedAt', label: 'inspected_at', type: 'datetime', toSheet: istDateTime, fromSheet: parseIstDateTime },
      { key: 'inspectedByUserId', label: 'inspected_by' },
    ],
  },
  {
    key: 'cleaningTasks',
    sheet: 'Cleaning Tasks',
    model: CleaningTask,
    idField: 'taskId',
    idLabel: 'task_id',
    title: 'Cleaning tasks',
    fields: [
      { key: 'cafeId', label: 'cafe_id' },
      { key: 'areaOrEquipment', label: 'area_or_equipment' },
      { key: 'frequency', label: 'frequency' },
      { key: 'status', label: 'status' },
      { key: 'assignedUserId', label: 'assigned_to' },
      { key: 'dueDateTime', label: 'due_at', type: 'datetime', toSheet: istDateTime, fromSheet: parseIstDateTime },
      { key: 'completedDateTime', label: 'completed_at', type: 'datetime', toSheet: istDateTime, fromSheet: parseIstDateTime },
    ],
  },
  {
    key: 'wastageRecords',
    sheet: 'Wastage',
    model: WastageRecord,
    idField: 'wastageId',
    idLabel: 'wastage_id',
    title: 'Wastage records',
    fields: [
      { key: 'cafeId', label: 'cafe_id' },
      { key: 'itemId', label: 'item_code' },
      { key: 'quantityBase', label: 'quantity', type: 'number' },
      { key: 'reasonCode', label: 'reason' },
      { key: 'estimatedValuePaisa', label: 'value_inr', type: 'number', toSheet: paiseToRupees, fromSheet: rupeesToPaise },
      { key: 'notes', label: 'notes' },
      { key: 'recorderUserId', label: 'recorded_by' },
    ],
  },
];

// ── helpers ──────────────────────────────────────────────────────────────────

function istToday() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function resolveBusinessDate() {
  const override = String(process.env.SEED_BUSINESS_DATE || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(override)) return override;
  return istToday();
}

function valueToSheet(field, value) {
  if (field.toSheet) return field.toSheet(value);
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return value;
}

function sheetToValue(field, raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (field.fromSheet) return field.fromSheet(raw);
  if (field.type === 'number') {
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }
  return String(raw).trim();
}

function dayString(value) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

/** Rebuild a date from a corrected day while keeping the stored time-of-day. */
function withDay(current, day) {
  const time = current ? new Date(current).toISOString().slice(10) : 'T00:00:00.000Z';
  return new Date(`${day}${time}`);
}

function valuesEqual(a, b) {
  if (a === null || a === undefined) return b === null || b === undefined || b === '';
  if (b === null || b === undefined) return a === '';
  if (a instanceof Date || b instanceof Date) {
    const da = a instanceof Date ? a.getTime() : new Date(a).getTime();
    const db = b instanceof Date ? b.getTime() : new Date(b).getTime();
    return da === db;
  }
  if (typeof a === 'number' || typeof b === 'number') return Number(a) === Number(b);
  return String(a).trim() === String(b).trim();
}

// ── Correction Pack ──────────────────────────────────────────────────────────

function readMeSheet({ businessDate, counts }) {
  const rows = [
    ['Document', 'Zamorin Café ERP — Draft Data Correction Pack'],
    ['Prepared for', 'Zamorin Speciality Coffee & Kitchens Pvt. Ltd.'],
    ['Generated on', businessDate],
    ['', ''],
    ['Why this exists', 'These records were generated by us so every screen has realistic data. Nothing here is taken from your books.'],
    ['What we need', 'Mark each row OK, or correct the cells that are wrong. Delete rows that should not exist.'],
    ['', ''],
    ['HOW TO REVIEW', ''],
    ['1', 'Open any data tab (Suppliers, Customers, Assets, Expenses, Leave, Maintenance, Tables, Reservations, Temperature Logs, Quality Checklists, Hygiene Inspections, Cleaning Tasks, Wastage).'],
    ['2', 'In the last column, pick "OK" if the row is right, or "WRONG" if anything in it is wrong.'],
    ['3', 'If WRONG, edit the cell that is wrong (name, rate, date, category...). Leave correct cells untouched.'],
    ['4', 'Delete any row that should not exist at all.'],
    ['5', 'Send the workbook back. We re-import it and the app updates.'],
    ['', ''],
    ['RULES', ''],
    ['Amounts', 'INR with 2 decimals (e.g. 1450.00). Do not add currency symbols.'],
    ['Dates', 'YYYY-MM-DD (e.g. 2026-12-04). Times are YYYY-MM-DD HH:mm in IST.'],
    ['IDs', 'Do not change the *_id columns — they are how we match your corrections.'],
    ['Tabs', 'Edit only the data tabs. Leave this READ ME tab alone.'],
    ['', ''],
    ['WHAT WE ASSUMED', ''],
    ['Vendors', `${counts.vendors} suppliers were invented from typical Kerala café supply categories (coffee, dairy, packaging, spice, cleaning, equipment, bakery, POS).`],
    ['Customers', `${counts.customers} customers were invented with masked phone numbers. Tiers and spend are plausible, not real.`],
    ['Assets', `${counts.assets} assets were invented per outlet using common café equipment. Costs, warranty and next-service dates are estimates.`],
    ['Expenses', `${counts.expenses} expenses were invented from typical café running costs (rent, power, water, gas, cleaning, repairs, marketing, licences). Amounts and invoice numbers are plausible, not real.`],
    ['Leave', `${counts.leaveRequests} leave requests across the team. Dates, types and reasons are invented.`],
    ['Maintenance', `${counts.maintenanceJobs} maintenance jobs — mostly completed service history, plus one open job per outlet.`],
    ['Tables / Reservations', `${counts.diningTables} dining tables and ${counts.reservations} reservations for today. Guest names and phone numbers are invented and masked.`],
    ['Temperature Logs', `${counts.temperatureLogs} chiller, freezer, cold-display and hot-holding readings over the last week, including a few excursions with corrective actions.`],
    ['Quality Checklists', `${counts.qualityChecklists} opening, closing, deep-clean and pest-control checklists.`],
    ['Hygiene Inspections', `${counts.hygieneInspections} statutory Schedule 4 hygiene inspections against our checklist templates.`],
    ['Cleaning Tasks', `${counts.cleaningTasks} cleaning and sanitation tasks across both outlets.`],
    ['Wastage', `${counts.wastageRecords} spoilage and preparation-loss write-offs. Values are an estimate, not a stocktake.`],
    ['Not included', 'Payroll, GST filings, bank balances and statutory IDs are intentionally left empty — we will not invent those.'],
    ['', ''],
    ['RETURN BY', 'Please return within 5 working days so the demo reflects your corrections.'],
  ];
  return {
    name: 'READ ME',
    headers: ['Item', 'Detail'],
    widths: [22, 118],
    rows,
  };
}

function domainSheet(spec, records) {
  const headers = [spec.idLabel, ...spec.fields.map((f) => f.label), 'OK?', 'note'];
  const rows = records.map((record) => [
    record[spec.idField],
    ...spec.fields.map((field) => valueToSheet(field, record[field.key])),
    '',
    '',
  ]);
  return {
    name: spec.sheet,
    headers,
    widths: [14, ...spec.fields.map(() => 20), 10, 40],
    rows,
    validation: { columnIndex: headers.length - 2, values: ['OK', 'WRONG'], lastRow: rows.length + 1 },
  };
}

function buildCorrectionPack({ dataset, outputPath }) {
  const workbook = buildWorkbook({
    sheets: [
      readMeSheet(dataset),
      ...DOMAIN_SPECS.filter((spec) => spec.pack !== false).map((spec) => domainSheet(spec, dataset[spec.key])),
    ],
  });
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, workbook);
  return outputPath;
}

// ── Seeding ──────────────────────────────────────────────────────────────────

async function reconcileCustomerSequence({ organisationId, logger }) {
  try {
    const { SequenceCounter } = require('../models/SequenceCounter');
    const { Customer } = require('../models/Customer');
    const maxCust = await Customer.findOne(
      { organisationId, customerId: { $regex: /^CUST-(\d+)$/ } },
      { customerId: 1 }
    )
      .sort({ customerId: -1 })
      .lean();
    let maxSuffix = 0;
    if (maxCust) {
      const match = /^CUST-(\d+)$/.exec(String(maxCust.customerId || ''));
      if (match) maxSuffix = Number(match[1]);
    }
    await SequenceCounter.updateOne(
      { organisationId, sequenceKey: 'CUSTOMER_SEQ' },
      {
        $max: { currentValue: maxSuffix },
        $setOnInsert: {
          organisationId,
          sequenceKey: 'CUSTOMER_SEQ',
          prefix: 'CUST',
          minimumDigits: 4,
        },
      },
      { upsert: true }
    );
    logger.log(`[draft-seed] customer sequence reconciled: CUSTOMER_SEQ >= ${maxSuffix}`);
  } catch (e) {
    logger.log(`[draft-seed] customer sequence reconciliation skipped: ${e.message}`);
  }
}

async function upsertDomain({ spec, rows, organisationId, logger }) {
  const Model = spec.model;
  const summary = { created: 0, updated: 0, preserved: 0 };
  for (const row of rows) {
    const id = row[spec.idField];
    const existing = await Model.findOne({ organisationId, [spec.idField]: id });
    if (!existing) {
      await Model.create({ ...row, organisationId });
      summary.created += 1;
      continue;
    }
    // Never overwrite anything the client has confirmed or corrected.
    if (existing.reviewStatus === 'CONFIRMED' || existing.dataProvenance === 'CLIENT_CORRECTED') {
      summary.preserved += 1;
      continue;
    }
    for (const field of Object.keys(row)) {
      existing[field] = row[field];
    }
    if (spec.afterChanges) spec.afterChanges(existing);
    await existing.save();
    summary.updated += 1;
  }
  if (logger) {
    logger.log(
      `[draft-seed] ${spec.key}: ${summary.created} created, ${summary.updated} refreshed, ${summary.preserved} client-verified (kept)`
    );
  }
  return summary;
}

/**
 * @param {{organisationId?:string, businessDate?:string, masterUserId?:string,
 *          logger?:Console, exportPath?:string, write?:boolean}} options
 */
async function seedDraftDataset(options = {}) {
  const organisationId = (options.organisationId || DEFAULT_ORGANISATION_ID).toUpperCase();
  const businessDate = options.businessDate || resolveBusinessDate();
  const masterUserId = options.masterUserId || process.env.INITIAL_MASTER_USER_ID || 'MU-0001';
  const logger = options.logger || console;
  const write = options.write !== false;

  const dataset = buildDraftDataset({ businessDate, organisationId, masterUserId });

  const summary = {};
  if (write) {
    for (const spec of DOMAIN_SPECS) {
      summary[spec.key] = await upsertDomain({
        spec,
        rows: dataset[spec.key],
        organisationId,
        logger,
      });
    }
    // Advance CUSTOMER_SEQ past any hard-coded CUST-#### draft IDs so the first
    // POS-created customer doesn't collide or restart at CUST-0001.
    await reconcileCustomerSequence({ organisationId, logger });
  }

  let exportPath = null;
  if (options.exportPath) {
    exportPath = buildCorrectionPack({ dataset, outputPath: options.exportPath });
    if (logger) logger.log(`[draft-seed] correction pack written to ${exportPath}`);
  }

  return {
    businessDate,
    draftSeed: dataset.draftSeed,
    counts: dataset.counts,
    summary,
    exportPath,
    skipped: !write,
  };
}

// ── Applying corrections ─────────────────────────────────────────────────────

function indexHeaders(headers) {
  const map = new Map();
  headers.forEach((header, index) => map.set(String(header || '').trim().toLowerCase(), index));
  return map;
}

async function applyCorrections({ filePath, organisationId = DEFAULT_ORGANISATION_ID, masterUserId = 'MU-0001', logger = console }) {
  const org = organisationId.toUpperCase();
  const workbook = readWorkbook(filePath);
  const sheets = new Map(workbook.sheets.map((sheet) => [sheet.name, sheet]));
  const now = new Date();
  const results = [];

  for (const spec of DOMAIN_SPECS) {
    const sheet = sheets.get(spec.sheet);
    if (!sheet || !sheet.rows.length) continue;

    const [headerRow, ...dataRows] = sheet.rows;
    const headerIndex = indexHeaders(headerRow);
    const idColumn = headerIndex.get(spec.idLabel.toLowerCase());
    const okColumn = headerIndex.get('ok?');
    const noteColumn = headerIndex.get('note');
    if (idColumn === undefined) continue;

    const domainResult = { domain: spec.key, confirmed: 0, corrected: 0, flaggedOnly: 0, unchanged: 0, missing: 0, fields: {} };

    for (const row of dataRows) {
      const id = String(row[idColumn] || '').trim().toUpperCase();
      if (!id) continue;

      const doc = await spec.model.findOne({ organisationId: org, [spec.idField]: id });
      if (!doc) {
        domainResult.missing += 1;
        continue;
      }

      const changes = {};
      for (const field of spec.fields) {
        const column = headerIndex.get(field.label.toLowerCase());
        if (column === undefined) continue;
        const incoming = sheetToValue(field, row[column]);
        const current = doc[field.key];

        // The workbook only carries the calendar day, so a date is compared at
        // day resolution and re-applied without losing the stored time.
        if (field.type === 'date') {
          const currentDay = dayString(current);
          const incomingDay = dayString(incoming);
          if (currentDay === incomingDay) continue;
          changes[field.key] = incomingDay ? withDay(current, incomingDay) : null;
          domainResult.fields[field.label] = (domainResult.fields[field.label] || 0) + 1;
          continue;
        }

        if (incoming === null && current !== null && current !== undefined && current !== '') continue;
        if (!valuesEqual(current, incoming)) {
          changes[field.key] = incoming;
          domainResult.fields[field.label] = (domainResult.fields[field.label] || 0) + 1;
        }
      }

      const verdict = String(row[okColumn] || '').trim().toUpperCase();
      const note = noteColumn !== undefined ? String(row[noteColumn] || '').trim() : '';
      const changedCount = Object.keys(changes).length;

      if (changedCount > 0) {
        Object.assign(doc, changes);
        if (spec.afterChanges) spec.afterChanges(doc);
        doc.dataProvenance = 'CLIENT_CORRECTED';
        doc.reviewStatus = 'CONFIRMED';
        doc.reviewedAt = now;
        doc.reviewedBy = masterUserId;
        if (note) doc.notes = note;
        await doc.save();
        domainResult.corrected += 1;
        continue;
      }

      if (verdict === 'OK') {
        doc.reviewStatus = 'CONFIRMED';
        doc.reviewedAt = now;
        doc.reviewedBy = masterUserId;
        if (note) doc.notes = note;
        await doc.save();
        domainResult.confirmed += 1;
        continue;
      }

      if (verdict === 'WRONG') {
        // Flagged as wrong but no replacement value supplied.
        domainResult.flaggedOnly += 1;
        results.push({ domain: spec.key, id, issue: 'FLAGGED_WITHOUT_VALUE', note });
        continue;
      }

      domainResult.unchanged += 1;
    }

    results.push(domainResult);
    logger.log(
      `[draft-seed] apply ${spec.key}: ${domainResult.corrected} corrected, ${domainResult.confirmed} confirmed, ` +
        `${domainResult.flaggedOnly} flagged-only, ${domainResult.missing} unmatched`
    );
  }

  return { filePath, results };
}

// ── CLI ──────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const args = {};
  for (const token of argv) {
    if (!token.startsWith('--')) continue;
    const [key, ...rest] = token.slice(2).split('=');
    args[key] = rest.length ? rest.join('=') : true;
  }
  return args;
}

async function main() {
  require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
  const args = parseArgs(process.argv.slice(2));
  const { connectDatabase, disconnectDatabase } = require('../config/database');
  await connectDatabase({ uri: process.env.MONGODB_URI });

  try {
    if (args.apply) {
      const result = await applyCorrections({ filePath: path.resolve(process.cwd(), String(args.apply)) });
      const logPath = `${path.resolve(process.cwd(), String(args.apply))}.review.json`;
      fs.writeFileSync(logPath, JSON.stringify(result, null, 2));
      console.log(`[draft-seed] review log written to ${logPath}`);
      return;
    }

    const exportPath = args.export
      ? path.resolve(process.cwd(), String(args.export))
      : path.resolve(__dirname, 'datasets/review/Zamorin_Draft_Correction_Pack.xlsx');

    await seedDraftDataset({
      organisationId: process.env.INITIAL_ORGANISATION_ID || DEFAULT_ORGANISATION_ID,
      exportPath,
      write: args['no-write'] !== true,
    });
  } finally {
    await disconnectDatabase();
  }
}

module.exports = {
  seedDraftDataset,
  buildCorrectionPack,
  applyCorrections,
  DOMAIN_SPECS,
};

if (require.main === module) {
  main().catch((error) => {
    console.error('[draft-seed] failed:', error);
    process.exit(1);
  });
}
