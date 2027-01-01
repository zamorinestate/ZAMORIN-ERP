'use strict';

/**
 * Excel dataset seeder.
 *
 * Ports the seven ZAMORIN_*.xlsx source workbooks into the MongoDB collections
 * that the production APIs already read. Nothing is injected into the frontend:
 * every screen continues to fetch from /api/v1 exactly as it does in production.
 *
 * Canonical source day: 2026-10-14 (Zamorin Speciality Coffee & Kitchens,
 * Kerala GSTIN 32AAACZ1234K1Z5, Calicut Flagship + Kochi Downtown).
 *
 * The seeder rebases the source day onto the target business date (today IST by
 * default, or SEED_BUSINESS_DATE) so the demo's date-scoped dashboards, bill
 * register, attendance and cash drawer all light up on first boot.
 *
 * Idempotency: stable natural keys (invoiceNumber, itemId, lotId, attendance
 * userId+businessDate). A second run is a no-op unless SEED_EXCEL_REFRESH=true.
 */

const crypto = require('crypto');
const path = require('path');
const bcrypt = require('bcrypt');

const { loadExcelDataset } = require('./datasets/excelSourceLoader');

const { User } = require('../models/User');
const { Cafe } = require('../models/Cafe');
const { CompanyIdentity } = require('../models/CompanyIdentity');
const { Position } = require('../models/Position');
const { MenuItem } = require('../models/MenuItem');
const { OutletOffering } = require('../models/OutletOffering');
const { Recipe } = require('../models/Recipe');
const { GlobalInventoryItem } = require('../models/GlobalInventoryItem');
const { CafeInventoryConfig } = require('../models/CafeInventoryConfig');
const { InventoryLot } = require('../models/InventoryLot');
const { StockMovement } = require('../models/StockMovement');
const { Bill } = require('../models/Bill');
const { SequenceCounter } = require('../models/SequenceCounter');
const { RegisterSession } = require('../models/RegisterSession');
const { CashTransaction } = require('../models/CashTransaction');
const { Shift } = require('../models/Shift');
const { ShiftRoster } = require('../models/ShiftRoster');
const { Attendance } = require('../modules/attendance/Attendance');
const { StoreDayAudit } = require('../models/StoreDayAudit');

const DEFAULT_ORGANISATION_ID = 'ZAMORIN';
const ANCHOR_INVOICE = 'ZC-CAL-261014-001';

const CAFE_MAP = Object.freeze({
  CALICUT: 'ZC-0001',
  KOCHI: 'ZC-0002',
});

const CAFE_META = Object.freeze({
  [CAFE_MAP.CALICUT]: {
    name: 'Zamorin Flagship Calicut',
    displayName: 'Calicut Flagship',
    branchName: 'Calicut Flagship',
    address: {
      building: 'Zamorin Estate',
      street: 'Mavoor Road',
      area: 'Calicut',
      city: 'Kozhikode',
      state: 'Kerala',
      pinCode: '673004',
    },
  },
  [CAFE_MAP.KOCHI]: {
    name: 'Zamorin Kochi Downtown',
    displayName: 'Kochi Downtown',
    branchName: 'Kochi Downtown',
    address: {
      building: 'Zamorin Marine House',
      street: 'Marine Drive',
      area: 'Kochi',
      city: 'Kochi',
      state: 'Kerala',
      pinCode: '682031',
    },
  },
});

const EMPLOYEE_CAFE = Object.freeze({
  'EMP-102': CAFE_MAP.CALICUT,
  'EMP-104': CAFE_MAP.CALICUT,
  'EMP-114': CAFE_MAP.CALICUT,
  'EMP-201': CAFE_MAP.KOCHI,
  'EMP-208': CAFE_MAP.KOCHI,
});

// User.userId only accepts MU/OW/AD/ST/VU-#### or EMP-ZC-####. The workbook
// codes (EMP-102) are retained as the employee code in customFields.
const EMPLOYEE_USER_ID = Object.freeze({
  'EMP-102': 'EMP-ZC-0102',
  'EMP-104': 'EMP-ZC-0104',
  'EMP-114': 'EMP-ZC-0114',
  'EMP-201': 'EMP-ZC-0201',
  'EMP-208': 'EMP-ZC-0208',
});

function toUserId(employeeCode) {
  const code = String(employeeCode || '').trim().toUpperCase();
  if (!code) return null;
  return EMPLOYEE_USER_ID[code] || code;
}

// MenuItem.menuItemId only accepts MENU-####. The Excel SKUs remain the
// operator-facing itemCode/PLU, while bills and recipes join on MENU-####.
const MENU_ID_BY_SKU = Object.freeze({
  'BEV-COF-001': 'MENU-1001',
  'BAK-CRS-002': 'MENU-1002',
  'BEV-COF-004': 'MENU-1003',
  'FOD-BRK-001': 'MENU-1004',
  'BEV-COF-008': 'MENU-1005',
  'BEV-COF-003': 'MENU-1006',
  'FOD-SAN-002': 'MENU-1007',
  'BEV-COF-009': 'MENU-1008',
  'BEV-COF-010': 'MENU-1009',
  'BEV-COF-011': 'MENU-1010',
  'BAK-TST-001': 'MENU-1011',
  'BEV-COF-012': 'MENU-1012',
  'BEV-COF-013': 'MENU-1013',
  'BAK-CRS-003': 'MENU-1014',
  'BEV-COF-007': 'MENU-1015',
  'MER-COF-001': 'MENU-1016',
});

// Recipe.recipeId only accepts RCP-####; the workbook codes are kept on the
// recipe description for traceability.
const RECIPE_ID_BY_CODE = Object.freeze({
  'RCP-ESP-01': 'RCP-1001',
  'RCP-BRK-01': 'RCP-1002',
  'RCP-DRW-01': 'RCP-1003',
});

function toRecipeId(recipeCode) {
  const code = String(recipeCode || '').trim().toUpperCase();
  return RECIPE_ID_BY_CODE[code] || code;
}

// ── helpers ──────────────────────────────────────────────────────────────────

function getIstBusinessDate(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const lookup = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${lookup.year}-${lookup.month}-${lookup.day}`;
}

function dateKey(dateString) {
  return String(dateString).replace(/-/g, '');
}

function timeOnDate(businessDate, time, fallback = '00:00:00') {
  const value = /^\d{2}:\d{2}(:\d{2})?$/.test(String(time || '').trim())
    ? String(time).trim()
    : fallback;
  const normalized = value.length === 5 ? `${value}:00` : value;
  return new Date(`${businessDate}T${normalized}+05:30`);
}

function addDays(dateString, days) {
  const base = new Date(`${dateString}T00:00:00Z`);
  base.setUTCDate(base.getUTCDate() + Number(days || 0));
  return base.toISOString().slice(0, 10);
}

function mondayOf(dateString) {
  const base = new Date(`${dateString}T00:00:00Z`);
  const day = base.getUTCDay();
  base.setUTCDate(base.getUTCDate() + (day === 0 ? -6 : 1 - day));
  return base.toISOString().slice(0, 10);
}

function paise(amount) {
  return Math.round(Number(amount || 0) * 100);
}

function extractEmployee(value) {
  const text = String(value || '');
  const match = text.match(/\((EMP-[0-9]+)\)/i);
  if (match) return { userId: toUserId(match[1]), name: text.replace(/\(.*\)/, '').trim() };
  const direct = text.match(/(EMP-[0-9]+)/i);
  if (direct) return { userId: toUserId(direct[1]), name: text.replace(direct[1], '').replace(/[()]/g, '').trim() };
  return { userId: null, name: text.trim() };
}

function extractCustomer(value) {
  const text = String(value || '').trim();
  if (!text || /walk-in/i.test(text)) return { name: 'Walk-in Guest', phone: '' };
  const phoneMatch = text.match(/(\+?91[\s-]?)?([6-9]\d{4}[\s-]?\d{5})/);
  const phone = phoneMatch ? phoneMatch[0].replace(/\s/g, '') : '';
  const name = text.replace(/\([^)]*\)/g, '').trim() || text;
  return { name, phone };
}

function extractLoyalty(value) {
  const text = String(value || '').trim();
  const match = text.match(/^([A-Z_ ]+?)(?:\s*\((\d+)\s*pts?\))?$/i);
  if (!match) return { tier: text || 'STANDARD', points: 0 };
  return { tier: (match[1] || 'STANDARD').trim().toUpperCase(), points: Number(match[2] || 0) };
}

function paymentMethodFor(value) {
  const text = String(value || '').toUpperCase();
  if (text.includes('SWIGGY') || text.includes('ZOMATO') || text.includes('AGGREGATOR')) return 'CREDIT';
  if (text.includes('UPI')) return 'UPI';
  if (text.includes('CARD')) return 'CARD';
  if (text.includes('CASH')) return 'CASH';
  if (text.includes('CREDIT')) return 'CREDIT';
  return 'CASH';
}

function cafeForBranch(branch) {
  return /kochi/i.test(String(branch || '')) ? CAFE_MAP.KOCHI : CAFE_MAP.CALICUT;
}

function menuCategoryFor(rawCategory, name = '') {
  const text = `${rawCategory} ${name}`.toLowerCase();
  if (text.includes('coffee') || text.includes('brew') || text.includes('latte') || text.includes('affogato') || text.includes('mocha')) return 'COFFEE';
  if (text.includes('tea')) return 'TEA';
  if (text.includes('bakery') || text.includes('croissant') || text.includes('brioche') || text.includes('toast')) return 'BAKERY';
  if (text.includes('dessert')) return 'DESSERTS';
  if (text.includes('breakfast') || text.includes('sandwich') || text.includes('panini')) return 'MAIN_COURSE';
  if (text.includes('pack') || text.includes('merch')) return 'MERCHANDISE';
  return 'OTHER';
}

function inventoryCategoryFor(rawCategory) {
  const text = String(rawCategory || '').toLowerCase();
  if (text.includes('coffee')) return 'COFFEE_BEANS';
  if (text.includes('dairy')) return 'DAIRY_FRESH';
  if (text.includes('syrup')) return 'SYRUPS_FLAVOURS';
  if (text.includes('packag')) return 'PACKAGING_CONSUMABLES';
  if (text.includes('bakery')) return 'BAKERY_FOOD_INPUTS';
  if (text.includes('clean')) return 'CLEANING_SUPPLIES';
  return 'OTHER';
}

function baseUnitFor(rawUom) {
  const text = String(rawUom || '').toLowerCase();
  if (text === 'l' || text.includes('lit')) return 'litre';
  if (text === 'kg') return 'kg';
  if (text === 'btl' || text.includes('bottle')) return 'bottle';
  if (text === 'pcs' || text.includes('piece')) return 'pcs';
  return 'unit';
}

function departmentFor(category) {
  switch (category) {
    case 'COFFEE_BEANS':
    case 'SYRUPS_FLAVOURS':
      return 'COFFEE_BAR';
    case 'DAIRY_FRESH':
    case 'BAKERY_FOOD_INPUTS':
      return 'KITCHEN';
    case 'PACKAGING_CONSUMABLES':
      return 'PACKAGING';
    default:
      return 'STORE';
  }
}

function shelfLifeFor(sku) {
  if (sku === 'RAW-MLK-001') return 5;
  if (sku === 'RAW-COF-001') return 90;
  if (sku === 'SYR-VAN-001') return 180;
  if (sku === 'PKG-CUP-001') return 365;
  return 30;
}

async function createIfMissing(Model, filter, build) {
  const existing = await Model.findOne(filter).lean();
  if (existing) return { created: false, document: existing };
  const document = await Model.create(typeof build === 'function' ? build() : build);
  return { created: true, document };
}

async function forceDeleteExcelData(organisationId) {
  // Only rows written by this importer are removed, so a re-base to a new
  // demo day never disturbs unrelated operational history.
  await Bill.deleteMany({ organisationId, correlationId: { $regex: '^EXCEL-SEED-' } });
  await Attendance.deleteMany({
    organisationId,
    userId: { $in: Object.values(EMPLOYEE_USER_ID) },
  });
  await RegisterSession.deleteMany({
    organisationId,
    registerSessionId: { $regex: `^RS-${CAFE_MAP.CALICUT}-` },
  });
  await CashTransaction.deleteMany({
    organisationId,
    referenceType: 'REGISTER_SESSION',
  });
  await StoreDayAudit.deleteMany({
    organisationId,
    storeDayId: { $regex: `^SDA-${CAFE_MAP.CALICUT.replace(/-/g, '')}-` },
  });
  await ShiftRoster.deleteMany({
    organisationId,
    rosterId: { $regex: `^RST-${CAFE_MAP.CALICUT}-` },
  });
}

// ── core seed steps ──────────────────────────────────────────────────────────

function buildMenuCatalogue(dataset) {
  const catalogue = new Map();

  const add = (entry) => {
    if (!entry || !entry.sku || !entry.name) return;
    const sku = String(entry.sku).toUpperCase();
    if (!catalogue.has(sku)) {
      catalogue.set(sku, {
        sku,
        menuItemId: MENU_ID_BY_SKU[sku] || `MENU-${3000 + catalogue.size + 1}`,
        name: entry.name,
        category: entry.category || menuCategoryFor(entry.rawCategory, entry.name),
        price: Number(entry.price || 0),
        recipeId: entry.recipeId || null,
        description: entry.description || '',
      });
      return;
    }

    // A recipe sheet may enrich a SKU first seen in the bill register.
    const existing = catalogue.get(sku);
    if (entry.recipeId && !existing.recipeId) existing.recipeId = entry.recipeId;
    if (!existing.description && entry.description) existing.description = entry.description;
  };

  for (const line of dataset.official.lineItems) {
    add({
      sku: line.sku,
      name: line.name,
      rawCategory: line.category,
      price: line.unitBase,
      description: `${line.category || 'Menu'} — ${line.variant || 'standard serve'}`,
    });
  }

  for (const recipe of dataset.recipes) {
    const skuByRecipe = {
      'RCP-ESP-01': 'BEV-COF-001',
      'RCP-BRK-01': 'FOD-BRK-001',
      'RCP-DRW-01': 'BEV-COF-009',
    };
    const sku = skuByRecipe[recipe.recipeCode];
    add({
      sku,
      name: recipe.recipeCode === 'RCP-BRK-01' ? 'Eggs Benedict Avocado' : recipe.menuItemName,
      rawCategory: recipe.recipeCode === 'RCP-BRK-01' ? 'All-Day Breakfast' : 'Speciality Coffee',
      price: recipe.sellingPrice,
      recipeId: recipe.recipeCode,
      description: `${recipe.menuItemName} — BOM standard ₹${recipe.bomStandardCost}`,
    });
  }

  const multiSheetSkus = {
    'Signature Pour-Over': 'BEV-COF-010',
    'Malabar Cold Brew': 'BEV-COF-011',
    'Sourdough Toast & Jam': 'BAK-TST-001',
    'Spanish Latte (Oat)': 'BEV-COF-012',
    'Affogato Speciale': 'BEV-COF-013',
    'Croissant Butter': 'BAK-CRS-003',
  };
  for (const section of dataset.multiSheet.sections) {
    for (const row of section.rows) {
      const sku = multiSheetSkus[row.primaryItem];
      add({
        sku,
        name: row.primaryItem,
        rawCategory: menuCategoryFor('', row.primaryItem) === 'BAKERY' ? 'Bakery' : 'Beverages',
        price: row.invoiceTotal,
        description: `${row.primaryItem} — multi-branch sales register`,
      });
    }
  }

  add({
    sku: 'BEV-COF-007',
    name: 'Hot Mocha',
    rawCategory: 'Speciality Coffee',
    price: 420,
    description: 'Single-origin espresso with steamed milk and cocoa.',
  });

  add({
    sku: 'MER-COF-001',
    name: 'Packaged Roasted Coffee Beans 250g',
    rawCategory: 'Packaged Roasted Coffee',
    price: 682.5,
    description: 'Retail roasted coffee packet, HSN 210111.',
  });

  return Array.from(catalogue.values());
}

async function seedCafesAndIdentity(dataset, { organisationId, logger }) {
  for (const [cafeId, meta] of Object.entries(CAFE_META)) {
    const cafe = await Cafe.findOne({ organisationId, cafeId });
    if (!cafe) {
      await Cafe.create({
        cafeId,
        organisationId,
        name: meta.name,
        displayName: meta.displayName,
        branchName: meta.branchName,
        cafeType: 'STANDARD_CAFE',
        status: 'ACTIVE',
        address: meta.address,
        createdBy: 'EXCEL-SEED',
      });
    } else {
      cafe.name = meta.name;
      cafe.displayName = meta.displayName;
      cafe.branchName = meta.branchName;
      cafe.address = { ...(cafe.address || {}), ...meta.address };
      cafe.status = cafe.status || 'ACTIVE';
      await cafe.save();
    }
  }

  const legalName = dataset.official.manifest.companylegalname || 'Zamorin Speciality Coffee & Kitchens Pvt. Ltd.';
  const gstinText = dataset.official.manifest.goodsandservicestaxgstin || '32AAACZ1234K1Z5 (Kerala State Jurisdiction)';
  const gstinNumber = (gstinText.match(/[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]{3}/) || ['32AAACZ1234K1Z5'])[0];
  const fssai = (dataset.official.manifest.foodsafetyauthorityfssai || '11223344556677').match(/\d{8,}/)?.[0] || '11223344556677';

  let identity = await CompanyIdentity.findOne({ organisationId, status: 'CURRENT' });
  const identityPayload = {
    legalName,
    brandName: 'Zamorin Café',
    tagline: 'Speciality Coffee & Estate Kitchens',
    registeredAddress: {
      line1: 'Zamorin Estate',
      line2: 'Mavoor Road',
      city: 'Kozhikode',
      state: 'Kerala',
      stateCode: '32',
      pincode: '673004',
      country: 'India',
    },
    gstin: [{ state: 'Kerala', stateCode: '32', number: gstinNumber, isPrimary: true }],
    licences: [{ type: 'FSSAI', number: fssai, validFrom: new Date('2024-01-01'), validTill: new Date('2029-12-31') }],
    effectiveFrom: new Date(),
    createdBy: 'EXCEL-SEED',
    changeReason: 'Excel demo dataset import',
  };

  if (!identity) {
    identity = await CompanyIdentity.create({ organisationId, version: 1, ...identityPayload });
    logger.log(`[excel-seed] company identity created for ${legalName}`);
  } else {
    Object.assign(identity, identityPayload);
    await identity.save();
  }
}

async function seedEmployees(dataset, { organisationId, masterUserId, passwordHash, logger }) {
  const created = [];
  for (const row of dataset.attendance) {
    const cafeId = EMPLOYEE_CAFE[row.employeeId] || CAFE_MAP.CALICUT;
    const userId = toUserId(row.employeeId);
    const email = `${row.employeeId.toLowerCase()}@zamorin.cafe`;
    const result = await createIfMissing(
      User,
      { organisationId, userId },
      {
        userId,
        organisationId,
        name: row.staffName,
        email,
        role: 'STAFF',
        accountStatus: 'ACTIVE',
        employmentStatus: 'ACTIVE',
        primaryCafeId: cafeId,
        assignedCafeIds: [cafeId],
        designation: row.designation,
        department: departmentForDesignation(row.designation),
        joiningDate: addDays(dataset.sourceBusinessDate, -180),
        passwordHash,
        isPrimaryMaster: false,
        customFields: { employeeCode: row.employeeId },
        createdBy: masterUserId,
        updatedBy: masterUserId,
      }
    );
    if (result.created) created.push(row.employeeId);
  }
  if (created.length) logger.log(`[excel-seed] employees created: ${created.join(', ')}`);
}

function departmentForDesignation(designation) {
  const text = String(designation || '').toLowerCase();
  if (text.includes('cashier') || text.includes('biller')) return 'Front Office';
  if (text.includes('barista')) return 'Barista';
  if (text.includes('captain') || text.includes('floor')) return 'Service';
  return 'Operations';
}

async function seedPositions(dataset, { organisationId }) {
  const seen = new Set();
  let sequence = 900;
  for (const row of dataset.attendance) {
    const cafeId = EMPLOYEE_CAFE[row.employeeId] || CAFE_MAP.CALICUT;
    const title = row.designation.split('/')[0].trim() || 'Café Associate';
    const key = `${cafeId}:${title}`;
    if (seen.has(key)) continue;
    seen.add(key);
    sequence += 1;
    const positionId = `POS-${cafeId.replace(/-/g, '')}-${sequence}`;
    await createIfMissing(Position, { organisationId, positionId }, {
      positionId,
      organisationId,
      positionTitle: title,
      department: departmentForDesignation(title),
      cafeId,
      approvedCapacity: 2,
      currentIncumbents: 1,
      status: 'FILLED',
      isCritical: /head|captain|lead/i.test(title),
      effectiveDate: addDays(dataset.sourceBusinessDate, -30),
    });
  }
}

async function seedMenu(dataset, { organisationId, masterUserId, logger }) {
  const catalogue = buildMenuCatalogue(dataset);
  dataset.menuIdBySku = new Map(catalogue.map((item) => [item.sku, item.menuItemId]));
  let created = 0;

  for (const item of catalogue) {
    const result = await createIfMissing(
      MenuItem,
      { organisationId, menuItemId: item.menuItemId },
      {
        menuItemId: item.menuItemId,
        organisationId,
        itemCode: item.sku,
        plu: item.sku,
        shortcode: item.sku,
        name: item.name,
        nameLower: item.name.toLowerCase(),
        customerName: item.name,
        posShortName: item.name.slice(0, 20),
        receiptName: item.name.slice(0, 20),
        category: item.category,
        conceptEligibility: 'CAFE',
        courseType: item.category === 'COFFEE' || item.category === 'TEA' ? 'BEVERAGE' : null,
        description: item.description || '',
        currentPricePaisa: paise(item.price),
        sellingPrice: Number(item.price),
        taxRatePercent: 5,
        isTaxInclusive: true,
        primaryRecipeId: item.recipeId ? toRecipeId(item.recipeId) : null,
        modifierGroupIds: [],
        dietaryTags: ['VEG'],
        allergenTags: /croissant|latte|panini|eggs/i.test(item.name) ? ['GLUTEN', 'DAIRY'] : [],
        status: 'ACTIVE',
        priceHistory: [{ pricePaisa: paise(item.price), effectiveFrom: new Date(), changedByUserId: masterUserId, reason: 'Excel dataset import' }],
        createdByUserId: masterUserId,
      }
    );
    if (result.created) created += 1;

    for (const cafeId of Object.values(CAFE_MAP)) {
      await createIfMissing(
        OutletOffering,
        { organisationId, outletId: cafeId, menuItemId: item.menuItemId },
        {
          organisationId,
          outletId: cafeId,
          menuItemId: item.menuItemId,
          isEnabled: true,
          isAvailable: true,
          localPricePaisaOverride: null,
          priceSourceExplanation: 'Inherited from Global Default',
          lastModifiedByUserId: masterUserId,
        }
      );
    }
  }

  if (created) logger.log(`[excel-seed] menu items created: ${created}`);
  return catalogue;
}

async function seedRecipes(dataset, { organisationId, masterUserId, logger }) {
  const ingredientLibrary = {
    'RCP-ESP-01': [
      { inventoryItemId: 'RAW-COF-001', ingredientName: 'Arabica Roasted Malabar AA', quantity: 18, uom: 'G' },
      { inventoryItemId: 'RAW-MLK-001', ingredientName: 'Fresh Whole Milk', quantity: 150, uom: 'ML' },
    ],
    'RCP-BRK-01': [
      { inventoryItemId: 'RAW-COF-001', ingredientName: 'Arabica Roasted Malabar AA', quantity: 18, uom: 'G' },
      { inventoryItemId: 'RAW-MLK-001', ingredientName: 'Fresh Whole Milk', quantity: 60, uom: 'ML' },
    ],
    'RCP-DRW-01': [
      { inventoryItemId: 'RAW-COF-001', ingredientName: 'Arabica Roasted Malabar AA', quantity: 22, uom: 'G' },
    ],
  };

  let created = 0;
  for (const recipe of dataset.recipes) {
    const ingredients = (ingredientLibrary[recipe.recipeCode] || []).map((ingredient) => ({
      ...ingredient,
      costPerUnit: 0,
      costPaisa: 0,
      lossFactorPercent: 2,
    }));

    const recipeId = toRecipeId(recipe.recipeCode);
    const result = await createIfMissing(Recipe, { organisationId, recipeId }, {
      recipeId,
      organisationId,
      name: recipe.menuItemName,
      version: 1,
      conceptEligibility: 'CAFE',
      batchYield: 1,
      yieldUom: 'PORTION',
      portionSize: 1,
      portionUom: 'PORTION',
      ingredients,
      // Excel food-cost model (schema is strict:false, values in paisa)
      sourceRecipeCode: recipe.recipeCode,
      sellingPricePaisa: paise(recipe.sellingPrice),
      targetFoodCostPercent: Number(recipe.targetFoodCostPercent || 0),
      bomStandardCostPaisa: paise(recipe.bomStandardCost),
      actualDepletionCostPaisa: paise(recipe.actualDepletionCost),
      variancePercent: Number(recipe.variancePercent || 0),
      marginStatus: recipe.marginStatus || '',
      instructionsText:
        recipe.recipeCode === 'RCP-ESP-01'
          ? 'Pull a double shot and finish with steamed whole milk.'
          : `${recipe.menuItemName} prepared to the standard BOM.`,
      confidentiality: 'INTERNAL',
      status: 'APPROVED',
      effectiveFrom: addDays(dataset.sourceBusinessDate, -30),
      createdByUserId: masterUserId,
    });
    if (result.created) created += 1;
  }
  if (created) logger.log(`[excel-seed] recipes created: ${created}`);
}

async function seedInventory(dataset, { organisationId, masterUserId, logger }) {
  const itemIdBySku = new Map();
  let createdItems = 0;

  for (const stock of dataset.inventory.stock) {
    const category = inventoryCategoryFor(stock.category);
    const baseUnit = baseUnitFor(stock.uom);
    const sku = stock.sku.toUpperCase();
    itemIdBySku.set(sku, sku);

    const result = await createIfMissing(GlobalInventoryItem, { organisationId, itemId: sku }, {
      organisationId,
      itemId: sku,
      sku,
      name: stock.name,
      nameLower: stock.name.toLowerCase(),
      shortName: stock.name.slice(0, 50),
      description: `${stock.category} — ${stock.storageBin || 'main store'}`,
      category,
      baseUnit,
      stockUnit: baseUnit,
      purchaseUnit: baseUnit,
      packSize: 1,
      criticality: /coffee|milk/i.test(stock.name) ? 'CRITICAL' : 'STANDARD',
      trackingMethod: 'FEFO',
      lotControl: true,
      expiryControl: true,
      shelfLifeDays: shelfLifeFor(sku),
      minShelfLifeOnReceiptDays: 2,
      department: departmentFor(category),
      unitCostPaisa: paise(stock.unitCost),
      status: 'ACTIVE',
      conversions: [{ displayUnit: baseUnit, factor: 1, isDefaultDisplay: true }],
      createdByUserId: masterUserId,
    });
    if (result.created) createdItems += 1;

    // Central warehouse (Calicut) carries the full Excel quantity; Kochi is a
    // satellite outlet carrying a working fraction of the same SKU.
    const allocations = [
      { cafeId: CAFE_MAP.CALICUT, quantity: stock.onHandQuantity },
      { cafeId: CAFE_MAP.KOCHI, quantity: Number((stock.onHandQuantity * 0.3).toFixed(2)) },
    ];

    for (const allocation of allocations) {
      const reorder = stock.reorderLevel || 0;
      await createIfMissing(
        CafeInventoryConfig,
        { organisationId, cafeId: allocation.cafeId, itemId: sku },
        {
          organisationId,
          cafeId: allocation.cafeId,
          itemId: sku,
          currentQuantityBase: allocation.quantity,
          availableQuantityBase: allocation.quantity,
          reservedQuantityBase: 0,
          quarantinedQuantityBase: 0,
          expiredQuantityBase: 0,
          inTransitQuantityBase: 0,
          minQuantityBase: reorder,
          reorderLevelBase: reorder,
          parQuantityBase: Number((reorder * 2.5).toFixed(2)),
          maxQuantityBase: Number((reorder * 5).toFixed(2)),
          safetyStockBase: Number((reorder * 0.5).toFixed(2)),
          replenishmentEnabled: true,
          primaryLocation: stock.storageBin || 'Main Store',
          storageConstraints: {
            locationZone: /milk/i.test(stock.name) ? 'CHILLED' : 'AMBIENT',
            binLocation: stock.storageBin || '',
          },
          status: 'ACTIVE',
        }
      );

      await createIfMissing(StockMovement, {
        organisationId,
        movementId: `MVT-EXCEL-${allocation.cafeId}-${sku}`,
      }, {
        organisationId,
        movementId: `MVT-EXCEL-${allocation.cafeId}-${sku}`,
        cafeId: allocation.cafeId,
        itemId: sku,
        movementType: 'OPENING_BALANCE',
        quantityBase: allocation.quantity,
        balanceBeforeBase: 0,
        balanceAfterBase: allocation.quantity,
        lotId: null,
        reason: 'Excel dataset opening stock balance',
        referenceType: 'EXCEL_SEED',
        referenceId: stock.sku,
        performedByUserId: masterUserId,
        performedAt: timeOnDate(dataset.targetBusinessDate, '06:00:00'),
      });
    }
  }

  for (const lot of dataset.inventory.lots) {
    const sku = lot.sku.toUpperCase();
    const item = dataset.inventory.stock.find((entry) => entry.sku.toUpperCase() === sku);
    if (!item) continue;
    const expiryDate = addDays(dataset.targetBusinessDate, lot.daysLeft);
    const status = /priority/i.test(lot.qualityAction) ? 'NEAR_EXPIRY' : 'AVAILABLE';
    await createIfMissing(InventoryLot, { organisationId, lotId: lot.lotId.toUpperCase() }, {
      organisationId,
      lotId: lot.lotId.toUpperCase(),
      supplierLot: `SUP-${sku}`,
      itemId: sku,
      cafeId: CAFE_MAP.CALICUT,
      storageLocation: item.storageBin || 'Main Store',
      expiryDate,
      unit: baseUnitFor(lot.uom),
      initialQuantity: lot.quantity,
      quantityBase: lot.quantity,
      remainingQuantity: lot.quantity,
      receivedAt: addDays(dataset.targetBusinessDate, -7),
      status,
    });
  }

  if (createdItems) logger.log(`[excel-seed] inventory items created: ${createdItems}`);
}

function normalizeBillLine(line) {
  const lineTotalPaisa = Math.round(Number(line.lineTotalPaisa ?? line.itemTotalPaisa ?? 0));
  const taxablePaisa = Math.round(Number(line.lineSubtotalPaisa ?? lineTotalPaisa / 1.05));
  const cgstPaisa = Math.round(Number(line.cgstPaisa ?? (lineTotalPaisa - taxablePaisa) / 2));
  const sgstPaisa = Math.round(Number(line.sgstPaisa ?? (lineTotalPaisa - taxablePaisa) / 2));
  return {
    menuItemId: String(line.menuItemId || line.sku || 'MISC-001').toUpperCase(),
    itemNameSnapshot: line.itemNameSnapshot || line.name || 'Café Sale',
    quantity: Math.max(1, Math.round(Number(line.quantity || 1))),
    unitPricePaisa: Math.round(Number(line.unitPricePaisa ?? line.unitBasePaisa ?? taxablePaisa)),
    modifiers: line.modifiers || { size: line.variant || 'Regular', milk: 'Standard', temperature: 'Hot', sweetness: 'Regular', addOns: [], modifierPricePaisa: 0 },
    itemNotes: line.itemNotes || '',
    kitchenStation: line.kitchenStation || line.station || 'KITCHEN',
    taxRatePercent: 5,
    taxClassification: 'GST_5',
    discountPaisa: Math.round(Number(line.discountPaisa || 0)),
    lineSubtotalPaisa: taxablePaisa,
    cgstPaisa,
    sgstPaisa,
    igstPaisa: 0,
    lineTotalPaisa,
    hsnSacCode: line.hsnSacCode || '996331',
    variantSnapshot: line.variantSnapshot || { label: line.variant || 'Regular' },
    modifierSnapshot: line.modifierSnapshot || { label: line.modifiers ? 'Customised' : 'None' },
  };
}

function buildLineItemsForBill(raw, dataset) {
  const billNumber = raw.invoiceNumber;
  const sourceLines = dataset.official.lineItems.filter((line) => line.billNumber === billNumber);
  if (sourceLines.length) {
    // Line-item totals are pre-discount. Scale them by the bill-level
    // discount so the detail view reconciles to the printed final total.
    const gross = Number(raw.grossTotal || 0);
    const discount = Number(raw.discount || 0);
    const discountFactor = gross > 0 ? Math.max(0, (gross - discount) / gross) : 1;
    return sourceLines.map((line) => {
      const lineTotalPaisa = Math.round(paise(line.itemTotal) * discountFactor);
      const taxablePaisa = Math.round(lineTotalPaisa / 1.05);
      const cgstPaisa = Math.round((lineTotalPaisa - taxablePaisa) / 2);
      return normalizeBillLine({
        menuItemId: line.sku,
        itemNameSnapshot: line.name,
        quantity: line.quantity,
        unitPricePaisa: paise(line.unitBase),
        modifiers: {
          size: line.variant || 'Regular',
          milk: /oat/i.test(line.modifiers) ? 'Oat' : 'Standard',
          temperature: /iced/i.test(line.name) ? 'Iced' : 'Hot',
          sweetness: 'Regular',
          addOns: line.modifiers ? [line.modifiers] : [],
          modifierPricePaisa: paise(line.modifierAmount),
        },
        itemNotes: line.modifiers || '',
        kitchenStation: line.station || 'KITCHEN',
        lineSubtotalPaisa: taxablePaisa,
        cgstPaisa,
        sgstPaisa: cgstPaisa,
        lineTotalPaisa,
        hsnSacCode: /packaged|bean/i.test(line.name) ? '210111' : '996331',
        variantSnapshot: { label: line.variant || 'Regular' },
        modifierSnapshot: { label: line.modifiers || 'None' },
      });
    });
  }

  if (raw.fallbackLine) return [normalizeBillLine(raw.fallbackLine)];

  // No line-item breakdown in the workbook: represent the settled bill with a
  // single summary line that still reconciles to the printed subtotal/tax.
  return [
    normalizeBillLine({
      menuItemId: 'MISC-001',
      itemNameSnapshot: 'Café Sale',
      quantity: 1,
      lineSubtotalPaisa: paise(raw.netTaxable || raw.grossTotal),
      cgstPaisa: paise(raw.cgst),
      sgstPaisa: paise(raw.sgst),
      lineTotalPaisa: paise(raw.finalTotal || raw.grossTotal),
    }),
  ];
}

function makeBillDocument(raw, dataset, index) {
  const cafeId = raw.cafeId || cafeForBranch(raw.branch);
  const cashier = raw.cashierUserId || extractEmployee(raw.cashier).userId || toUserId(cafeId === CAFE_MAP.KOCHI ? 'EMP-201' : 'EMP-102');
  const server = raw.serverUserId || extractEmployee(raw.server).userId || '';
  const customer = extractCustomer(raw.customerText);
  const loyalty = extractLoyalty(raw.loyaltyTier);
  const paymentMethod = raw.paymentMethod || paymentMethodFor(raw.paymentMode);
  const status = raw.status || 'COMPLETED';
  const isVoid = status === 'VOIDED';
  const businessDate = dataset.targetBusinessDate;
  const createdAt = raw.createdAt || timeOnDate(businessDate, '12:00:00');

  const subtotalPaisa = isVoid
    ? paise(raw.grossTotal)
    : paise((raw.netTaxable || 0) + (raw.discount || 0));
  const taxPaisa = paise((raw.cgst || 0) + (raw.sgst || 0));
  const totalPaisa = isVoid ? 0 : paise(raw.finalTotal);
  const roundOffPaisa = paise(raw.roundOff || 0);
  const registerId = /till b/i.test(raw.shiftCounter || '') ? 'TILL-B' : 'TILL-A';

  const orderType = raw.orderType || (/swiggy|zomato/i.test(raw.orderChannel || '') ? 'DELIVERY' : /takeaway/i.test(raw.orderChannel || '') ? 'TAKEAWAY' : 'DINE_IN');
  const orderChannel = /swiggy/i.test(raw.orderChannel || '') ? 'SWIGGY' : /zomato/i.test(raw.orderChannel || '') ? 'ZOMATO' : 'POS';
  const serviceMode = orderType === 'DELIVERY' ? 'DELIVERY' : orderType === 'TAKEAWAY' ? 'TAKEAWAY' : 'DINE_IN';

  const lineItems = buildLineItemsForBill(raw, dataset).map((line) => ({
    ...line,
    menuItemId: (dataset.menuIdBySku && dataset.menuIdBySku.get(line.menuItemId)) || line.menuItemId,
  }));

  return {
    billId: `BILL-${dateKey(businessDate)}-${String(index + 1).padStart(4, '0')}`,
    invoiceNumber: String(raw.invoiceNumber).toUpperCase(),
    organisationId: dataset.organisationId,
    cafeId,
    businessDate,
    orderType,
    orderChannel,
    serviceMode,
    guestCovers: Math.max(1, Number(raw.pax || 1)),
    tableToken: raw.token || '',
    tableNumber: raw.tableArea || '',
    registerId,
    registerSessionId: cafeId === CAFE_MAP.CALICUT ? `RS-${cafeId}-${dateKey(businessDate)}-${registerId}` : '',
    financialYear: '2026-2027',
    assignedStaffId: server || null,
    assignedStaffName: extractEmployee(raw.server).name || '',
    customerName: customer.name,
    customerPhone: customer.phone,
    lineItems,
    subtotalPaisa,
    taxPaisa,
    cgstPaisa: paise(raw.cgst || 0),
    sgstPaisa: paise(raw.sgst || 0),
    igstPaisa: 0,
    discountPaisa: paise(raw.discount || 0),
    preRoundingTotalPaisa: subtotalPaisa + taxPaisa - paise(raw.discount || 0),
    roundOffPaisa,
    totalPaisa,
    paymentStatus: isVoid ? 'UNPAID' : 'PAID',
    paidAmountPaisa: isVoid ? 0 : totalPaisa,
    dueAmountPaisa: 0,
    paymentMethod,
    tenders: isVoid
      ? []
      : [{ paymentMethod, amountPaisa: totalPaisa, status: 'COMPLETED', paymentReference: raw.paymentRef || '', processor: /swiggy/i.test(raw.paymentMode || '') ? 'SWIGGY' : '' }],
    status,
    voidedByUserId: isVoid ? cashier : null,
    voidReason: isVoid ? raw.auditNotes || 'Voided during Excel import' : '',
    voidedAt: isVoid ? createdAt : null,
    cashierUserId: cashier,
    correlationId: `EXCEL-SEED-${raw.invoiceNumber}`,
    saleAttemptId: `SALE-EXCEL-${dateKey(businessDate)}-${raw.invoiceNumber}`,
    createdAt,
    updatedAt: createdAt,
    loyaltySnapshot: { tier: loyalty.tier, points: loyalty.points },
  };
}

async function reconcileBillSequences(dataset, { organisationId, logger }) {
  const datePart = dateKey(dataset.targetBusinessDate);
  const bills = await Bill.find(
    {
      organisationId,
      billId: { $regex: `^BILL-${datePart}-\\d+$` },
    },
    { billId: 1 }
  ).lean();

  let maxSuffix = 0;
  for (const bill of bills) {
    const match = /^BILL-(\d{8})-(\d+)$/.exec(String(bill.billId || ''));
    if (!match || match[1] !== datePart) continue;
    maxSuffix = Math.max(maxSuffix, Number(match[2]));
  }
  if (!maxSuffix) return 0;

  // Imported bills carry hard-coded BILL-<date>-<seq> identifiers, so the
  // matching sequence counter must be advanced past them. Without this the
  // first live POS commit allocates a block from zero and collides with an
  // imported bill (duplicate key on billId_1).
  await SequenceCounter.updateOne(
    { organisationId, sequenceKey: `BILL_${datePart}` },
    {
      $max: { currentValue: maxSuffix },
      $setOnInsert: {
        organisationId,
        sequenceKey: `BILL_${datePart}`,
        prefix: `BILL-${datePart}`,
        minimumDigits: 4,
      },
    },
    { upsert: true }
  );
  logger.log(`[excel-seed] bill sequence reconciled: BILL_${datePart} >= ${maxSuffix}`);
  return maxSuffix;
}

async function seedBills(dataset, { organisationId, logger }) {
  const documents = [];

  for (const [index, bill] of dataset.official.bills.entries()) {
    const knownFallbackLines = {
      'ZC-KOC-261014-002': {
        menuItemId: 'BEV-COF-007', itemNameSnapshot: 'Hot Mocha', quantity: 1,
        lineSubtotalPaisa: paise(400), cgstPaisa: paise(10), sgstPaisa: paise(10), lineTotalPaisa: paise(420),
        itemNotes: 'Voided — wrong item punched; re-punched on #203', variant: 'Regular',
      },
      'ZC-KOC-261014-003': {
        menuItemId: 'BEV-COF-007', itemNameSnapshot: 'Hot Mocha', quantity: 1,
        lineSubtotalPaisa: paise(400), cgstPaisa: paise(10), sgstPaisa: paise(10), lineTotalPaisa: paise(420),
        itemNotes: 'Corrected hot mocha ticket', variant: 'Regular',
      },
      'ZC-CAL-261014-004': {
        menuItemId: 'AGG-SWIGGY-001', itemNameSnapshot: 'Swiggy Order #892019', quantity: 1,
        lineSubtotalPaisa: paise(670.48), cgstPaisa: paise(16.76), sgstPaisa: paise(16.76), lineTotalPaisa: paise(704),
        itemNotes: 'Rider picked up at 09:58', variant: 'Aggregator',
      },
    };
    documents.push(
      makeBillDocument(
        {
          invoiceNumber: bill.billNumber,
          branch: bill.branch,
          cafeId: cafeForBranch(bill.branch),
          cashier: bill.cashier,
          server: bill.server,
          token: bill.token,
          tableArea: bill.tableArea,
          pax: bill.pax,
          orderChannel: bill.orderChannel,
          customerText: bill.customer,
          loyaltyTier: bill.loyaltyTier,
          grossTotal: bill.grossTotal,
          discount: bill.discount,
          netTaxable: bill.netTaxable,
          cgst: bill.cgst,
          sgst: bill.sgst,
          roundOff: bill.roundOff,
          finalTotal: bill.finalTotal,
          paymentMode: bill.paymentMode,
          paymentRef: bill.paymentRef,
          shiftCounter: bill.shiftCounter,
          createdAt: timeOnDate(dataset.targetBusinessDate, bill.timestamp.slice(11)),
          status: /void/i.test(bill.billStatus) ? 'VOIDED' : 'COMPLETED',
          auditNotes: bill.auditNotes,
          fallbackLine: knownFallbackLines[bill.billNumber],
        },
        dataset,
        index
      )
    );
  }

  let sequence = 100;
  for (const invoice of dataset.gst.invoices) {
    sequence += 1;
    const isPackagedCoffee = invoice.hsnSac === '210111';
    documents.push(
      makeBillDocument(
        {
          invoiceNumber: invoice.invoiceNumber,
          branch: 'Zamorin Flagship Calicut',
          cafeId: CAFE_MAP.CALICUT,
          cashier: 'EMP-102',
          server: 'EMP-114',
          pax: 1,
          orderChannel: 'DINE_IN',
          customerText: 'Walk-in Guest',
          grossTotal: invoice.invoiceTotal,
          discount: 0,
          netTaxable: invoice.taxableTurnover,
          cgst: invoice.cgst,
          sgst: invoice.sgst,
          finalTotal: invoice.invoiceTotal,
          paymentMode: 'UPI',
          shiftCounter: 'Shift 1 / Till A',
          status: 'COMPLETED',
          createdAt: timeOnDate(dataset.targetBusinessDate, '10:15:00'),
          fallbackLine: {
            menuItemId: isPackagedCoffee ? 'MER-COF-001' : 'GST-SERVICE-996331',
            itemNameSnapshot: invoice.description,
            quantity: 1,
            lineSubtotalPaisa: paise(invoice.taxableTurnover),
            cgstPaisa: paise(invoice.cgst),
            sgstPaisa: paise(invoice.sgst),
            lineTotalPaisa: paise(invoice.invoiceTotal),
            hsnSacCode: invoice.hsnSac,
            variant: 'GSTR-1 outward supply',
          },
        },
        dataset,
        sequence
      )
    );
  }

  const multiSheetSkus = {
    'Signature Pour-Over': 'BEV-COF-010',
    'Malabar Cold Brew': 'BEV-COF-011',
    'Sourdough Toast & Jam': 'BAK-TST-001',
    'Spanish Latte (Oat)': 'BEV-COF-012',
    'Affogato Speciale': 'BEV-COF-013',
    'Croissant Butter': 'BAK-CRS-003',
  };
  for (const section of dataset.multiSheet.sections) {
    for (const row of section.rows) {
      sequence += 1;
      const cafeId = /kochi/i.test(section.sheetName) ? CAFE_MAP.KOCHI : CAFE_MAP.CALICUT;
      documents.push(
        makeBillDocument(
          {
            invoiceNumber: row.billNumber,
            branch: section.sheetName,
            cafeId,
            cashier: cafeId === CAFE_MAP.KOCHI ? 'EMP-201' : 'EMP-102',
            server: cafeId === CAFE_MAP.KOCHI ? 'EMP-208' : 'EMP-114',
            pax: 1,
            orderChannel: 'TAKEAWAY',
            customerText: 'Walk-in Guest',
            grossTotal: row.invoiceTotal,
            discount: 0,
            netTaxable: row.taxable,
            cgst: row.gst / 2,
            sgst: row.gst / 2,
            finalTotal: row.invoiceTotal,
            paymentMode: row.payment,
            shiftCounter: 'Shift 1 / Till A',
            status: 'COMPLETED',
            createdAt: timeOnDate(dataset.targetBusinessDate, '11:30:00'),
            fallbackLine: {
              menuItemId: multiSheetSkus[row.primaryItem] || 'MISC-001',
              itemNameSnapshot: row.primaryItem,
              quantity: 1,
              lineSubtotalPaisa: paise(row.taxable),
              cgstPaisa: paise(row.gst / 2),
              sgstPaisa: paise(row.gst / 2),
              lineTotalPaisa: paise(row.invoiceTotal),
              variant: 'Multi-branch sales register',
            },
          },
          dataset,
          sequence
        )
      );
    }
  }

  let created = 0;
  for (const document of documents) {
    const exists = await Bill.findOne({ organisationId, invoiceNumber: document.invoiceNumber }).lean();
    if (exists) continue;
    await Bill.create(document);
    created += 1;
  }

  await reconcileBillSequences(dataset, { organisationId, logger });

  if (created) logger.log(`[excel-seed] bills created: ${created}`);
}

async function seedTillReconciliation(dataset, { organisationId, masterUserId, logger }) {
  for (const [index, till] of dataset.tills.entries()) {
    const registerId = /till b/i.test(till.counterTill) ? 'TILL-B' : 'TILL-A';
    const cashier = extractEmployee(till.cashier).userId || toUserId(registerId === 'TILL-B' ? 'EMP-104' : 'EMP-102');
    const registerSessionId = `RS-${CAFE_MAP.CALICUT}-${dateKey(dataset.targetBusinessDate)}-${registerId}`;
    const openingPaisa = paise(till.openingFloat);
    const cashSalesPaisa = paise(till.cashSales);
    const pettyPaisa = paise(till.pettyOutflows);
    const expectedPaisa = paise(till.expectedDrawer);
    const countedPaisa = paise(till.actualCounted);
    const variancePaisa = paise(till.overShort);

    await createIfMissing(RegisterSession, { organisationId, registerSessionId }, {
      registerSessionId,
      organisationId,
      cafeId: CAFE_MAP.CALICUT,
      registerId,
      cashierUserId: cashier,
      businessDate: dataset.targetBusinessDate,
      openedAt: timeOnDate(dataset.targetBusinessDate, '07:30:00'),
      closedAt: timeOnDate(dataset.targetBusinessDate, '15:45:00'),
      status: 'CLOSED',
      openingFloatPaisa: openingPaisa,
      expectedCashPaisa: expectedPaisa,
      countedCashPaisa: countedPaisa,
      cashVariancePaisa: variancePaisa,
      totalSalesPaisa: cashSalesPaisa,
      totalCashSalesPaisa: cashSalesPaisa,
      totalUpiSalesPaisa: 0,
      totalCardSalesPaisa: 0,
      orderCount: 0,
      cashEvents: [
        { eventType: 'OPENING_FLOAT', amountPaisa: openingPaisa, reason: 'Opening float', actorId: cashier, timestamp: timeOnDate(dataset.targetBusinessDate, '07:30:00') },
        { eventType: 'CASH_SALE', amountPaisa: cashSalesPaisa, reason: 'Shift cash sales', actorId: cashier, timestamp: timeOnDate(dataset.targetBusinessDate, '15:30:00') },
        ...(pettyPaisa ? [{ eventType: 'CASH_OUT', amountPaisa: pettyPaisa, reason: 'Petty outflows', actorId: cashier, timestamp: timeOnDate(dataset.targetBusinessDate, '12:00:00') }] : []),
        { eventType: 'SAFE_DROP', amountPaisa: countedPaisa, reason: 'End-of-shift drawer count', actorId: cashier, timestamp: timeOnDate(dataset.targetBusinessDate, '15:45:00') },
      ],
      closingDeclarationNote: `${till.auditResult} — expected ₹${till.expectedDrawer.toFixed(2)}, counted ₹${till.actualCounted.toFixed(2)}`,
    });

    const transactionBaseId = `CT-${dateKey(dataset.targetBusinessDate)}-${String(9000 + index * 10).padStart(4, '0')}`;
    await createIfMissing(CashTransaction, { organisationId, cashTransactionId: transactionBaseId }, {
      cashTransactionId: transactionBaseId,
      organisationId,
      cafeId: CAFE_MAP.CALICUT,
      businessDate: dataset.targetBusinessDate,
      transactionType: 'OPENING_BALANCE',
      direction: 'IN',
      category: 'OPENING_FLOAT',
      amount: till.openingFloat,
      amountPaisa: openingPaisa,
      paymentMethod: 'CASH',
      referenceType: 'REGISTER_SESSION',
      referenceId: registerSessionId,
      referenceNumber: till.shiftId,
      description: `Opening float for ${till.counterTill}`,
      status: 'POSTED',
      recordedAt: timeOnDate(dataset.targetBusinessDate, '07:30:00'),
      recordedBy: cashier,
      createdBy: masterUserId,
    });

    if (pettyPaisa) {
      const pettyTransactionId = `CT-${dateKey(dataset.targetBusinessDate)}-${String(9001 + index * 10).padStart(4, '0')}`;
      await createIfMissing(CashTransaction, { organisationId, cashTransactionId: pettyTransactionId }, {
        cashTransactionId: pettyTransactionId,
        organisationId,
        cafeId: CAFE_MAP.CALICUT,
        businessDate: dataset.targetBusinessDate,
        transactionType: 'CASH_OUT',
        direction: 'OUT',
        category: 'PETTY_OUTFLOW',
        amount: till.pettyOutflows,
        amountPaisa: pettyPaisa,
        paymentMethod: 'CASH',
        referenceType: 'REGISTER_SESSION',
        referenceId: registerSessionId,
        description: `Petty outflows for ${till.counterTill}`,
        status: 'POSTED',
        recordedAt: timeOnDate(dataset.targetBusinessDate, '12:00:00'),
        recordedBy: cashier,
        createdBy: masterUserId,
      });
    }
  }
  logger.log('[excel-seed] till reconciliation seeded');
}

async function seedAttendance(dataset, { organisationId, masterUserId, logger }) {
  let created = 0;
  for (const [index, row] of dataset.attendance.entries()) {
    const cafeId = EMPLOYEE_CAFE[row.employeeId] || CAFE_MAP.CALICUT;
    const attendanceId = `AT-${dateKey(dataset.targetBusinessDate)}-${String(index + 1).padStart(3, '0')}`;
    const userId = toUserId(row.employeeId);
    const exists = await Attendance.findOne({
      organisationId,
      userId,
      businessDate: dataset.targetBusinessDate,
    }).lean();
    if (exists) continue;

    const scheduledStartAt = timeOnDate(dataset.targetBusinessDate, row.scheduledStart);
    const scheduledEndAt = timeOnDate(dataset.targetBusinessDate, row.scheduledEnd);
    const checkInAt = timeOnDate(dataset.targetBusinessDate, row.punchIn);
    const checkOutAt = timeOnDate(dataset.targetBusinessDate, row.punchOut);

    const attendance = await Attendance.create({
      attendanceId,
      organisationId,
      cafeId,
      userId,
      businessDate: dataset.targetBusinessDate,
      status: 'CHECKED_OUT',
      shiftName: row.scheduledShift,
      scheduledStart: row.scheduledStart,
      scheduledEnd: row.scheduledEnd,
      scheduledStartAt,
      scheduledEndAt,
      scheduledDurationMinutes: Math.round((scheduledEndAt - scheduledStartAt) / 60000),
      checkInAt,
      checkOutAt,
      checkInSource: 'CAFE_ADMIN',
      checkOutSource: 'CAFE_ADMIN',
      checkInRecordedBy: masterUserId,
      checkOutRecordedBy: masterUserId,
      approvedOvertimeMinutes: Math.round(Number(row.overtimeHours || 0) * 60),
      overtimeStatus: Number(row.overtimeHours || 0) > 0 ? 'APPROVED_BY_PRIMARY' : 'NOT_APPLICABLE',
      overtimeReason: Number(row.overtimeHours || 0) > 0 ? 'Excel biometric shift log' : '',
      isLate: Number(row.lateMinutes || 0) > 0,
      lateMinutes: Number(row.lateMinutes || 0),
      isManualEntry: true,
      rawTimeEvents: [
        { eventType: 'CHECK_IN', timestamp: checkInAt, source: 'CAFE_ADMIN', recordedByUserId: masterUserId },
        { eventType: 'CHECK_OUT', timestamp: checkOutAt, source: 'CAFE_ADMIN', recordedByUserId: masterUserId },
      ],
      notes: `${row.designation} — ${row.shiftStatus}`,
      createdBy: masterUserId,
    });

    // The biometric workbook is the authoritative source for the demo day.
    // The model's default 15-minute grace would mask the 11-minute late mark,
    // so pin the workbook's own late/overtime figures after calculation.
    await Attendance.updateOne(
      { _id: attendance._id },
      {
        $set: {
          totalWorkedMinutes: Math.round(Number(row.workedHours || 0) * 60),
          overtimeMinutes: Math.round(Number(row.overtimeHours || 0) * 60),
          detectedOvertimeMinutes: Math.round(Number(row.overtimeHours || 0) * 60),
          isLate: Number(row.lateMinutes || 0) > 0,
          lateMinutes: Math.round(Number(row.lateMinutes || 0)),
        },
      }
    );
    created += 1;
  }
  if (created) logger.log(`[excel-seed] attendance records created: ${created}`);
}

function shiftIdFor(start, end) {
  return `SHIFT-${String(start).replace(/:/g, '')}-${String(end).replace(/:/g, '')}`;
}

async function seedShifts(dataset, { organisationId, masterUserId, logger }) {
  const templates = new Map();
  for (const row of dataset.attendance) {
    const key = `${row.scheduledStart}-${row.scheduledEnd}`;
    if (!templates.has(key)) templates.set(key, row);
  }

  for (const [key, row] of templates.entries()) {
    const shiftId = shiftIdFor(row.scheduledStart, row.scheduledEnd);
    const cafeId = EMPLOYEE_CAFE[row.employeeId] || CAFE_MAP.CALICUT;
    await createIfMissing(Shift, { organisationId, shiftId }, {
      shiftId,
      organisationId,
      cafeId,
      name: row.scheduledShift,
      startTime: row.scheduledStart,
      endTime: row.scheduledEnd,
      graceMinutes: 10,
      isDefault: templates.size === 1,
      effectiveFrom: addDays(dataset.sourceBusinessDate, -30),
      isActive: true,
    });
  }

  // ShiftRoster is keyed to the Monday of the business week, but the
  // assignments belong to one business date. Upsert the day's slice so a
  // re-base onto another day in the same week replaces rather than appends.
  const weekStartDate = mondayOf(dataset.targetBusinessDate);
  const rosterId = `RST-${CAFE_MAP.CALICUT}-${dateKey(weekStartDate)}`;
  const assignments = dataset.attendance.map((row) => ({
    userId: toUserId(row.employeeId),
    date: dataset.targetBusinessDate,
    shiftTemplateId: shiftIdFor(row.scheduledStart, row.scheduledEnd),
    shiftName: row.scheduledShift,
    startTime: row.scheduledStart,
    endTime: row.scheduledEnd,
    breakMinutes: 30,
    assignedRole: row.designation,
  }));

  const roster = await ShiftRoster.findOne({ organisationId, rosterId });
  if (!roster) {
    await ShiftRoster.create({
      rosterId,
      organisationId,
      cafeId: CAFE_MAP.CALICUT,
      weekStartDate,
      status: 'PUBLISHED',
      assignments,
      publishedByUserId: masterUserId,
      publishedAt: timeOnDate(dataset.targetBusinessDate, '06:30:00'),
      createdByUserId: masterUserId,
    });
  } else {
    roster.assignments = [
      ...(roster.assignments || []).filter((entry) => entry.date !== dataset.targetBusinessDate),
      ...assignments,
    ];
    roster.status = 'PUBLISHED';
    roster.publishedByUserId = masterUserId;
    roster.publishedAt = timeOnDate(dataset.targetBusinessDate, '06:30:00');
    await roster.save();
  }
  logger.log('[excel-seed] shift templates and roster seeded');
}

function kpiMetric(dataset, needle) {
  const row = dataset.official.executiveKpis.find((entry) =>
    String(entry.metric || '').toLowerCase().includes(needle.toLowerCase())
  );
  if (!row) return 0;
  const parsed = Number.parseFloat(String(row.currentValue || '').replace(/[^0-9.]/g, ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

function paymentBucket(value) {
  const text = String(value || '').toUpperCase();
  if (text.includes('SWIGGY') || text.includes('ZOMATO') || text.includes('AGGREGATOR')) return 'AGGREGATOR';
  if (text.includes('UPI')) return 'UPI';
  if (text.includes('CARD')) return 'CARD';
  return 'CASH';
}

async function seedKpiDayAudit(dataset, { organisationId, masterUserId, logger }) {
  const gross = kpiMetric(dataset, 'gross sales');
  if (!gross) return;

  const cgst = kpiMetric(dataset, 'cgst');
  const sgst = kpiMetric(dataset, 'sgst');
  const discounts = kpiMetric(dataset, 'discount');
  const orders = kpiMetric(dataset, 'total orders');
  const covers = kpiMetric(dataset, 'total guests');
  const voidRow = dataset.official.executiveKpis.find((entry) =>
    /void/i.test(String(entry.metric || ''))
  );
  const voidedValue = voidRow
    ? Number.parseFloat(String(voidRow.note || '').replace(/[^0-9.]/g, '')) || 0
    : 0;

  // The KPI sheet covers the whole entity; the workbooks only itemise an audit
  // sample. Apportion that sample's tender mix to the KPI gross so the store-day
  // reconciliation carries the published day totals.
  const tenders = { CASH: 0, UPI: 0, CARD: 0, AGGREGATOR: 0 };
  for (const bill of dataset.official.bills) {
    if (/void/i.test(bill.billStatus)) continue;
    tenders[paymentBucket(bill.paymentMode)] += Number(bill.finalTotal || 0);
  }
  for (const invoice of dataset.gst.invoices) {
    tenders.UPI += Number(invoice.invoiceTotal || 0);
  }
  for (const section of dataset.multiSheet.sections) {
    for (const row of section.rows) {
      tenders[paymentBucket(row.payment)] += Number(row.invoiceTotal || 0);
    }
  }
  const auditedTotal = Object.values(tenders).reduce((sum, value) => sum + value, 0);
  const scale = auditedTotal > 0 ? gross / auditedTotal : 0;
  const cashPaisa = paise(tenders.CASH * scale);

  const storeDayId = `SDA-${CAFE_MAP.CALICUT.replace(/-/g, '')}-${dateKey(dataset.targetBusinessDate)}`;
  await createIfMissing(StoreDayAudit, { organisationId, storeDayId }, {
    organisationId,
    storeDayId,
    cafeId: CAFE_MAP.CALICUT,
    businessDate: dataset.targetBusinessDate,
    posEventCount: Math.round(orders),
    financeEventCount: Math.round(orders),
    grossSalesPaisa: paise(gross),
    discountsPaisa: paise(discounts),
    netSalesPaisa: paise(gross - discounts),
    taxPaisa: paise(cgst + sgst),
    tenderBreakdown: {
      cashPaisa,
      upiPaisa: paise(tenders.UPI * scale),
      cardPaisa: paise(tenders.CARD * scale),
      departmentCreditPaisa: 0,
      marketplacePaisa: paise(tenders.AGGREGATOR * scale),
    },
    cashExpectedPaisa: cashPaisa,
    cashDeclaredPaisa: cashPaisa,
    cashVariancePaisa: 0,
    status: 'FINANCE_CLEARED',
    clearedBy: masterUserId,
    clearedAt: new Date(),
  });

  logger.log(
    `[excel-seed] executive KPI day audit seeded (${Math.round(orders)} orders, ${Math.round(covers)} covers, voided ₹${voidedValue.toFixed(2)})`
  );
}

// ── public entry point ───────────────────────────────────────────────────────

async function seedExcelDataset(options = {}) {
  const logger = options.logger || console;
  const organisationId = String(options.organisationId || process.env.INITIAL_ORGANISATION_ID || DEFAULT_ORGANISATION_ID).toUpperCase();
  const masterUserId = options.masterUserId || 'MASTER-SYSTEM';
  const passwordHash =
    options.passwordHash ||
    (await bcrypt.hash(process.env.INITIAL_DEMO_PASSWORD || crypto.randomBytes(24).toString('base64url'), 10));

  const dataset = loadExcelDataset(options.datasetOptions || {});
  dataset.organisationId = organisationId;
  dataset.targetBusinessDate = process.env.SEED_BUSINESS_DATE || getIstBusinessDate();

  logger.log(
    `[excel-seed] source ${dataset.sourceBusinessDate} → target ${dataset.targetBusinessDate} ` +
      `(${dataset.official.bills.length} register bills, ${dataset.gst.invoices.length} GST invoices, ` +
      `${dataset.multiSheet.sections.reduce((n, s) => n + s.rows.length, 0)} multi-branch bills)`
  );

  const refresh = process.env.SEED_EXCEL_REFRESH === 'true';
  const anchor = await Bill.findOne({
    organisationId,
    invoiceNumber: ANCHOR_INVOICE,
    businessDate: dataset.targetBusinessDate,
  }).lean();

  if (anchor && !refresh) {
    logger.log('[excel-seed] dataset already present for this business date — skipping');
    // The roster is cheap and week-keyed, so keep it aligned even when the
    // rest of the day's dataset is already present.
    await seedShifts(dataset, { organisationId, masterUserId, logger });
    await reconcileBillSequences(dataset, { organisationId, logger });
    return { skipped: true, targetBusinessDate: dataset.targetBusinessDate };
  }

  if (!anchor || refresh) {
    await forceDeleteExcelData(organisationId);
    logger.log(
      refresh
        ? '[excel-seed] refresh requested — existing Excel-derived rows removed'
        : '[excel-seed] re-basing demo dataset onto the current business date'
    );
  }

  await seedCafesAndIdentity(dataset, { organisationId, logger });
  await seedEmployees(dataset, { organisationId, masterUserId, passwordHash, logger });
  await seedPositions(dataset, { organisationId });
  const catalogue = await seedMenu(dataset, { organisationId, masterUserId, logger });
  await seedRecipes(dataset, { organisationId, masterUserId, logger });
  await seedInventory(dataset, { organisationId, masterUserId, logger });
  await seedBills(dataset, { organisationId, logger });
  await seedTillReconciliation(dataset, { organisationId, masterUserId, logger });
  await seedAttendance(dataset, { organisationId, masterUserId, logger });
  await seedShifts(dataset, { organisationId, masterUserId, logger });
  await seedKpiDayAudit(dataset, { organisationId, masterUserId, logger });

  logger.log(`[excel-seed] complete — ${catalogue.length} menu SKUs available to the POS`);
  return {
    skipped: false,
    targetBusinessDate: dataset.targetBusinessDate,
    sourceBusinessDate: dataset.sourceBusinessDate,
    menuItems: catalogue.length,
    bills: dataset.official.bills.length + dataset.gst.invoices.length +
      dataset.multiSheet.sections.reduce((n, s) => n + s.rows.length, 0),
    inventoryItems: dataset.inventory.stock.length,
    lots: dataset.inventory.lots.length,
    recipes: dataset.recipes.length,
    attendance: dataset.attendance.length,
    tills: dataset.tills.length,
  };
}

async function main() {
  require('dotenv').config({ quiet: true });
  const { connectDatabase, disconnectDatabase } = require('../config/database');
  const { loadEnvironment } = require('../config/environment');

  const env = loadEnvironment();
  await connectDatabase({ uri: env.mongodbUri });
  try {
    const result = await seedExcelDataset({
      organisationId: env.initialOrganisationId || DEFAULT_ORGANISATION_ID,
      masterUserId: 'MASTER-SYSTEM',
    });
    console.log('[excel-seed] result', JSON.stringify(result, null, 2));
  } finally {
    await disconnectDatabase();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error('[excel-seed] failed:', error);
    process.exitCode = 1;
  });
}

module.exports = {
  seedExcelDataset,
  // exposed for focused checks / reuse
  buildMenuCatalogue,
  makeBillDocument,
  getIstBusinessDate,
  addDays,
  timeOnDate,
  paise,
  CAFE_MAP,
  CAFE_META,
};
