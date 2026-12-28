'use strict';

/**
 * Excel seed source loader.
 *
 * Reads the seven ZAMORIN_*.xlsx workbooks that ship with the repository and
 * normalizes every sheet into plain records. The seeder consumes these records;
 * nothing in the frontend is hardcoded.
 *
 * The workbooks are the canonical demo dataset for one operating day:
 *   2026-10-14 — Zamorin Speciality Coffee & Kitchens (Kerala GSTIN 32AAACZ1234K1Z5)
 *   Calicut Flagship + Kochi Downtown.
 */

const fs = require('fs');
const path = require('path');

const { readWorkbook } = require('./xlsxReader');

const SOURCE_FILES = Object.freeze({
  official: 'ZAMORIN_OFFICIAL_EXCEL_TEMPLATE.xlsx',
  gst: 'ZAMORIN_GST_TAX_FILING_TEMPLATE.xlsx',
  inventory: 'ZAMORIN_INVENTORY_STOCK_EXPIRY_TEMPLATE.xlsx',
  multiSheet: 'ZAMORIN_MULTI_SHEET_EXCEL_TEMPLATE.xlsx',
  recipe: 'ZAMORIN_RECIPE_BOM_FOOD_COST_TEMPLATE.xlsx',
  till: 'ZAMORIN_TILL_PAYMENT_RECONCILIATION_TEMPLATE.xlsx',
  workforce: 'ZAMORIN_WORKFORCE_ATTENDANCE_TEMPLATE.xlsx',
});

function candidateSourceDirectories() {
  const dirs = [];
  if (process.env.SEED_EXCEL_DIR) dirs.push(path.resolve(process.env.SEED_EXCEL_DIR));
  // backend/src/scripts/datasets -> repo root
  dirs.push(path.resolve(__dirname, '../../../../'));
  dirs.push(path.resolve(__dirname, 'source'));
  dirs.push(path.resolve(process.cwd()));
  return Array.from(new Set(dirs));
}

function resolveSourceDirectory() {
  for (const dir of candidateSourceDirectories()) {
    if (!dir || !fs.existsSync(dir)) continue;
    const hasAll = Object.values(SOURCE_FILES).every((file) => fs.existsSync(path.join(dir, file)));
    if (hasAll) return dir;
  }
  const searched = candidateSourceDirectories().join(', ');
  throw new Error(
    `Excel seed sources not found. Expected the seven ZAMORIN_*.xlsx files in one of: ${searched}. ` +
      'Set SEED_EXCEL_DIR to the directory that contains them.'
  );
}

function clean(value) {
  return value == null ? '' : String(value).trim();
}

function normalizeKey(value) {
  return clean(value).toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function parseNumber(value, fallback = 0) {
  if (value == null || value === '') return fallback;
  const normalized = String(value)
    .replace(/[\u20b9,]/g, '')
    .replace(/[^0-9.+-]/g, '');
  const parsed = Number.parseFloat(normalized);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parsePercent(value, fallback = 0) {
  // Handles "22.0%", "'+0.77%", "-₹10".
  return parseNumber(value, fallback);
}

function rupeesToPaisa(value) {
  return Math.round(parseNumber(value, 0) * 100);
}

function findSheet(workbook, matcher) {
  const normalized = normalizeKey(matcher);
  return (
    workbook.sheets.find((sheet) => normalizeKey(sheet.name) === normalized) ||
    workbook.sheets.find((sheet) => normalizeKey(sheet.name).includes(normalized)) ||
    null
  );
}

function findHeaderRow(rows, requiredTokens) {
  const tokens = requiredTokens.map(normalizeKey);
  for (let index = 0; index < rows.length; index += 1) {
    const rowKeys = (rows[index] || []).map(normalizeKey);
    if (tokens.every((token) => rowKeys.some((key) => key.includes(token)))) {
      return index;
    }
  }
  return -1;
}

function rowsToObjects(rows, headerIndex) {
  if (headerIndex < 0 || headerIndex >= rows.length) return [];
  const headers = (rows[headerIndex] || []).map(clean);
  const records = [];
  for (let index = headerIndex + 1; index < rows.length; index += 1) {
    const row = rows[index] || [];
    const record = {};
    let hasValue = false;
    for (let column = 0; column < headers.length; column += 1) {
      const header = headers[column];
      if (!header) continue;
      const value = clean(row[column]);
      record[header] = value;
      if (value !== '') hasValue = true;
    }
    if (!hasValue) continue;
    records.push(record);
  }
  return records;
}

function pick(record, ...keys) {
  for (const key of keys) {
    if (record && Object.prototype.hasOwnProperty.call(record, key)) {
      const value = record[key];
      if (value != null && String(value).trim() !== '') return value;
    }
  }
  // fallback: normalized header comparison
  if (record) {
    const wanted = keys.map(normalizeKey);
    for (const [key, value] of Object.entries(record)) {
      if (wanted.includes(normalizeKey(key)) && value != null && String(value).trim() !== '') {
        return value;
      }
    }
  }
  return '';
}

function isTotalRow(record) {
  const first = Object.values(record || {})[0] || '';
  const text = String(first).toUpperCase();
  return /^(TOTAL|TOTALS|AUDIT TOTALS|ITEM TOTALS|HSN TOTAL|ALL-TOTAL|OUTLET-)/.test(text);
}

function loadOfficial(workbook) {
  const dashboardSheet = findSheet(workbook, 'Executive Dashboard');
  const billSheet = findSheet(workbook, 'Bill Audit Register');
  const lineSheet = findSheet(workbook, 'Line-Item Breakdown');
  const manifestSheet = findSheet(workbook, 'Audit & System Manifest');

  const executiveKpis = [];
  if (dashboardSheet) {
    const header = findHeaderRow(dashboardSheet.rows, ['EXECUTIVE KPI METRIC', 'CURRENT VALUE']);
    for (const record of rowsToObjects(dashboardSheet.rows, header)) {
      const metric = clean(pick(record, 'EXECUTIVE KPI METRIC', 'Metric'));
      if (!metric || /^EXECUTIVE KPI METRIC$/i.test(metric)) continue;
      executiveKpis.push({
        metric,
        currentValue: pick(record, 'CURRENT VALUE'),
        benchmarkTarget: pick(record, 'BENCHMARK TARGET'),
        note: pick(record, 'PERFORMANCE VARIANCE / AUDIT NOTE', 'Audit Note'),
      });
    }
  }

  const bills = [];
  if (billSheet) {
    const header = findHeaderRow(billSheet.rows, ['Bill Number', 'Final Total']);
    for (const record of rowsToObjects(billSheet.rows, header)) {
      const billNumber = clean(pick(record, 'Bill Number'));
      if (!billNumber || isTotalRow(record) || /^(AUDIT TOTALS|Bill Number)$/i.test(billNumber)) continue;
      bills.push({
        serial: parseNumber(pick(record, 'Sl. No.')),
        timestamp: clean(pick(record, 'Timestamp (IST)')),
        billNumber,
        token: clean(pick(record, 'Token #')),
        branch: clean(pick(record, 'Branch / Outlet')),
        tableArea: clean(pick(record, 'Table / Area')),
        pax: parseNumber(pick(record, 'Pax'), 1),
        cashier: clean(pick(record, 'Biller / Cashier')),
        server: clean(pick(record, 'Captain / Server')),
        orderChannel: clean(pick(record, 'Order Channel')),
        customer: clean(pick(record, 'Customer Name & Mobile')),
        loyaltyTier: clean(pick(record, 'Loyalty Tier')),
        grossTotal: parseNumber(pick(record, 'Gross Total (INR)')),
        discountCode: clean(pick(record, 'Discount Code')),
        discount: parseNumber(pick(record, 'Discount (INR)')),
        serviceCharge: parseNumber(pick(record, 'Service Chg (INR)')),
        netTaxable: parseNumber(pick(record, 'Net Taxable (INR)')),
        cgst: parseNumber(pick(record, 'CGST 2.5% (INR)')),
        sgst: parseNumber(pick(record, 'SGST 2.5% (INR)')),
        roundOff: parseNumber(pick(record, 'Round Off (INR)')),
        finalTotal: parseNumber(pick(record, 'Final Total (INR)')),
        paymentMode: clean(pick(record, 'Payment Mode')),
        paymentRef: clean(pick(record, 'Payment Ref / UTR')),
        billStatus: clean(pick(record, 'Bill Status')),
        shiftCounter: clean(pick(record, 'Shift / Counter')),
        reprintCount: parseNumber(pick(record, 'Reprint Count')),
        auditNotes: clean(pick(record, 'Audit Notes / Void Reason')),
      });
    }
  }

  const lineItems = [];
  if (lineSheet) {
    const header = findHeaderRow(lineSheet.rows, ['Item SKU / Code', 'Item Name']);
    for (const record of rowsToObjects(lineSheet.rows, header)) {
      const sku = clean(pick(record, 'Item SKU / Code'));
      if (!sku || isTotalRow(record) || /^Item SKU/i.test(sku)) continue;
      lineItems.push({
        serial: parseNumber(pick(record, 'Sl. No.')),
        billNumber: clean(pick(record, 'Bill Number')),
        sku,
        name: clean(pick(record, 'Item Name')),
        category: clean(pick(record, 'Category')),
        variant: clean(pick(record, 'Variant / Size')),
        modifiers: clean(pick(record, 'Add-ons & Modifiers')),
        quantity: parseNumber(pick(record, 'Quantity'), 1),
        unitBase: parseNumber(pick(record, 'Unit Base (INR)')),
        modifierAmount: parseNumber(pick(record, 'Modifier (INR)')),
        itemTotal: parseNumber(pick(record, 'Item Total (INR)')),
        kotPunchTime: clean(pick(record, 'KOT Punch Time')),
        station: clean(pick(record, 'KDS Station')),
        status: clean(pick(record, 'Item Status')),
      });
    }
  }

  const manifest = {};
  if (manifestSheet) {
    const header = findHeaderRow(manifestSheet.rows, ['AUDIT ATTRIBUTE', 'SYSTEM VALUE']);
    for (const record of rowsToObjects(manifestSheet.rows, header)) {
      const attribute = clean(pick(record, 'AUDIT ATTRIBUTE'));
      if (!attribute) continue;
      manifest[normalizeKey(attribute)] = clean(pick(record, 'SYSTEM VALUE / REGULATORY BINDING'));
    }
  }

  return { executiveKpis, bills, lineItems, manifest };
}

function loadGst(workbook) {
  const outwardSheet = findSheet(workbook, 'GSTR-1 Outward Supplies');
  const hsnSheet = findSheet(workbook, 'HSN Summary');

  const invoices = [];
  if (outwardSheet) {
    const header = findHeaderRow(outwardSheet.rows, ['Invoice Number', 'Invoice Date']);
    for (const record of rowsToObjects(outwardSheet.rows, header)) {
      const invoiceNumber = clean(pick(record, 'Invoice Number'));
      if (!invoiceNumber || isTotalRow(record) || /^Invoice Number$/i.test(invoiceNumber)) continue;
      invoices.push({
        serial: parseNumber(pick(record, 'Sl.')),
        invoiceNumber,
        invoiceDate: clean(pick(record, 'Invoice Date')),
        placeOfSupply: clean(pick(record, 'Place of Supply')),
        hsnSac: clean(pick(record, 'HSN / SAC Code')),
        description: clean(pick(record, 'Item / Service Description')),
        taxableTurnover: parseNumber(pick(record, 'Taxable Turnover (INR)')),
        gstRate: clean(pick(record, 'GST Rate')),
        cgst: parseNumber(pick(record, 'CGST 2.5% (INR)')),
        sgst: parseNumber(pick(record, 'SGST 2.5% (INR)')),
        invoiceTotal: parseNumber(pick(record, 'Invoice Total (INR)')),
      });
    }
  }

  const hsnSummary = [];
  if (hsnSheet) {
    const header = findHeaderRow(hsnSheet.rows, ['HSN Code', 'Total Taxable']);
    for (const record of rowsToObjects(hsnSheet.rows, header)) {
      const hsnCode = clean(pick(record, 'HSN Code'));
      if (!hsnCode || isTotalRow(record) || /^HSN Code$/i.test(hsnCode)) continue;
      hsnSummary.push({
        hsnCode,
        description: clean(pick(record, 'Description')),
        uqc: clean(pick(record, 'UQC / UOM')),
        quantity: parseNumber(pick(record, 'Total Quantity')),
        taxable: parseNumber(pick(record, 'Total Taxable (INR)')),
        cgst: parseNumber(pick(record, 'CGST Amount (INR)')),
        sgst: parseNumber(pick(record, 'SGST Amount (INR)')),
      });
    }
  }

  return { invoices, hsnSummary };
}

function loadInventory(workbook) {
  const valuationSheet = findSheet(workbook, 'Stock Valuation');
  const lotSheet = findSheet(workbook, 'Batch & Expiry Tracker');

  const stock = [];
  if (valuationSheet) {
    const header = findHeaderRow(valuationSheet.rows, ['Item SKU', 'On Hand Qty']);
    for (const record of rowsToObjects(valuationSheet.rows, header)) {
      const sku = clean(pick(record, 'Item SKU'));
      if (!sku || isTotalRow(record) || /^Item SKU$/i.test(sku)) continue;
      stock.push({
        sku,
        name: clean(pick(record, 'Material Description')),
        category: clean(pick(record, 'Category')),
        storageBin: clean(pick(record, 'Storage Bin')),
        onHandQuantity: parseNumber(pick(record, 'On Hand Qty')),
        uom: clean(pick(record, 'UOM')),
        unitCost: parseNumber(pick(record, 'Unit Cost (INR)')),
        totalValuation: parseNumber(pick(record, 'Total Valuation (INR)')),
        reorderLevel: parseNumber(pick(record, 'Reorder Level')),
        stockHealth: clean(pick(record, 'Stock Health')),
      });
    }
  }

  const lots = [];
  if (lotSheet) {
    const header = findHeaderRow(lotSheet.rows, ['Batch / Lot #', 'Item SKU']);
    for (const record of rowsToObjects(lotSheet.rows, header)) {
      const lotId = clean(pick(record, 'Batch / Lot #'));
      if (!lotId || isTotalRow(record) || /^Batch \/ Lot/i.test(lotId)) continue;
      lots.push({
        lotId,
        sku: clean(pick(record, 'Item SKU')),
        name: clean(pick(record, 'Item Description')),
        expiryDate: clean(pick(record, 'Expiry Date')),
        daysLeft: parseNumber(pick(record, 'Days Left')),
        quantity: parseNumber(pick(record, 'Remaining Qty')),
        uom: clean(pick(record, 'UOM')),
        qualityAction: clean(pick(record, 'Quality Action')),
      });
    }
  }

  return { stock, lots };
}

function loadMultiSheet(workbook) {
  const sections = [];
  const consolidated = [];

  for (const sheet of workbook.sheets) {
    const key = normalizeKey(sheet.name);
    if (!key.includes('sheet')) continue;
    const header = findHeaderRow(sheet.rows, ['BILL NUMBER', 'INVOICE TOTAL']);
    if (header < 0) continue;

    const rows = [];
    for (const record of rowsToObjects(sheet.rows, header)) {
      const billNumber = clean(pick(record, 'BILL NUMBER', 'Bill Number'));
      if (!billNumber || /^BILL NUMBER$/i.test(billNumber)) continue;
      const entry = {
        billNumber,
        primaryItem: clean(pick(record, 'PRIMARY ITEM', 'Primary Item')),
        payment: clean(pick(record, 'PAYMENT', 'Payment')),
        taxable: parseNumber(pick(record, 'TAXABLE (INR)')),
        gst: parseNumber(pick(record, 'GST (5%)')),
        invoiceTotal: parseNumber(pick(record, 'INVOICE TOTAL (INR)')),
      };
      if (key.includes('consolidated')) consolidated.push(entry);
      else rows.push(entry);
    }

    if (rows.length || consolidated.length) {
      sections.push({ sheetName: sheet.name, rows });
    }
  }

  return { sections, consolidated };
}

function loadRecipes(workbook) {
  const sheet = findSheet(workbook, 'Recipe Food Cost');
  const recipes = [];
  if (!sheet) return recipes;
  const header = findHeaderRow(sheet.rows, ['Recipe Code', 'Menu Item Name']);
  for (const record of rowsToObjects(sheet.rows, header)) {
    const recipeCode = clean(pick(record, 'Recipe Code'));
    if (!recipeCode || isTotalRow(record) || /^Recipe Code$/i.test(recipeCode)) continue;
    recipes.push({
      recipeCode,
      menuItemName: clean(pick(record, 'Menu Item Name')),
      sellingPrice: parseNumber(pick(record, 'Selling Price (INR)')),
      targetFoodCostPercent: parsePercent(pick(record, 'Target FC %')),
      bomStandardCost: parseNumber(pick(record, 'BOM Standard Cost (INR)')),
      actualDepletionCost: parseNumber(pick(record, 'Actual Depletion Cost (INR)')),
      variancePercent: parsePercent(pick(record, 'Variance %')),
      marginStatus: clean(pick(record, 'Margin Status')),
    });
  }
  return recipes;
}

function loadTills(workbook) {
  const sheet = findSheet(workbook, 'Cash Till Reconcile');
  const tills = [];
  if (!sheet) return tills;
  const header = findHeaderRow(sheet.rows, ['Shift ID', 'Opening Float']);
  for (const record of rowsToObjects(sheet.rows, header)) {
    const shiftId = clean(pick(record, 'Shift ID'));
    if (!shiftId || isTotalRow(record) || /^Shift ID$/i.test(shiftId)) continue;
    tills.push({
      shiftId,
      counterTill: clean(pick(record, 'Counter Till')),
      cashier: clean(pick(record, 'Cashier In-Charge')),
      openingFloat: parseNumber(pick(record, 'Opening Float (INR)')),
      cashSales: parseNumber(pick(record, 'Cash Sales (INR)')),
      pettyOutflows: parseNumber(pick(record, 'Petty Outflows (INR)')),
      expectedDrawer: parseNumber(pick(record, 'Expected Drawer (INR)')),
      actualCounted: parseNumber(pick(record, 'Actual Counted (INR)')),
      overShort: parseNumber(pick(record, 'Over / Short (INR)')),
      auditResult: clean(pick(record, 'Audit Result')),
    });
  }
  return tills;
}

function parseShiftWindow(value) {
  // "Morning (07:30-15:30)" / "Full Day (08:00-20:00)"
  const match = clean(value).match(/(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})/);
  if (!match) return { start: '07:00', end: '15:30' };
  return { start: match[1].padStart(5, '0'), end: match[2].padStart(5, '0') };
}

function loadAttendance(workbook) {
  const sheet = findSheet(workbook, 'Daily Shift Log');
  const attendance = [];
  if (!sheet) return attendance;
  const header = findHeaderRow(sheet.rows, ['Employee ID', 'Staff Name']);
  for (const record of rowsToObjects(sheet.rows, header)) {
    const employeeId = clean(pick(record, 'Employee ID'));
    if (!employeeId || isTotalRow(record) || /^Employee ID$/i.test(employeeId)) continue;
    const scheduledShift = clean(pick(record, 'Scheduled Shift'));
    const window = parseShiftWindow(scheduledShift);
    attendance.push({
      employeeId,
      staffName: clean(pick(record, 'Staff Name')),
      designation: clean(pick(record, 'Designation / Station')),
      scheduledShift,
      scheduledStart: window.start,
      scheduledEnd: window.end,
      punchIn: clean(pick(record, 'Punch In')),
      punchOut: clean(pick(record, 'Punch Out')),
      workedHours: parseNumber(pick(record, 'Worked Hours')),
      overtimeHours: parseNumber(pick(record, 'Overtime (Hrs)')),
      lateMinutes: parseNumber(pick(record, 'Late Mins')),
      shiftStatus: clean(pick(record, 'Shift Status')),
    });
  }
  return attendance;
}

function detectSourceBusinessDate(dataset) {
  const candidates = [
    dataset.official.manifest.period,
    dataset.official.bills[0] && dataset.official.bills[0].timestamp.slice(0, 10),
    dataset.gst.invoices[0] && dataset.gst.invoices[0].invoiceDate,
    dataset.attendance[0] && null,
  ].filter(Boolean);

  for (const candidate of candidates) {
    const match = String(candidate).match(/(\d{4}-\d{2}-\d{2})/);
    if (match) return match[1];
  }
  return '2026-10-14';
}

function loadExcelDataset(options = {}) {
  const sourceDir = options.sourceDir ? path.resolve(options.sourceDir) : resolveSourceDirectory();
  const workbooks = {};
  for (const [key, file] of Object.entries(SOURCE_FILES)) {
    workbooks[key] = readWorkbook(path.join(sourceDir, file));
  }

  const dataset = {
    sourceDir,
    files: SOURCE_FILES,
    official: loadOfficial(workbooks.official),
    gst: loadGst(workbooks.gst),
    inventory: loadInventory(workbooks.inventory),
    multiSheet: loadMultiSheet(workbooks.multiSheet),
    recipes: loadRecipes(workbooks.recipe),
    tills: loadTills(workbooks.till),
    attendance: loadAttendance(workbooks.workforce),
  };

  dataset.sourceBusinessDate = detectSourceBusinessDate(dataset);
  return dataset;
}

module.exports = {
  SOURCE_FILES,
  loadExcelDataset,
  resolveSourceDirectory,
  candidateSourceDirectories,
  // exported helpers for focused checks
  _internal: {
    clean,
    normalizeKey,
    parseNumber,
    parsePercent,
    rupeesToPaisa,
    findHeaderRow,
    rowsToObjects,
    parseShiftWindow,
  },
};
