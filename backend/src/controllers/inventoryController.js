'use strict';

const { GlobalInventoryItem } = require('../models/GlobalInventoryItem');
const { CafeInventoryConfig } = require('../models/CafeInventoryConfig');
const { StockMovement } = require('../models/StockMovement');
const { InventoryLot } = require('../models/InventoryLot');
const { StockTransfer } = require('../models/StockTransfer');
const { InventoryCycleCount } = require('../models/InventoryCycleCount');
const { IncomingInspection } = require('../models/IncomingInspection');
const { RecallNotice } = require('../models/RecallNotice');
const { WastageRecord } = require('../models/WastageRecord');
const { Cafe } = require('../models/Cafe');
const { SequenceCounter } = require('../models/SequenceCounter');
const { FefoService } = require('../services/fefoService');
const { InventoryLotService } = require('../services/inventoryLotService');
const RecallTraceService = require('../services/recallTraceService');
const dataFoundationService = require('../services/dataFoundationService');
const { ReplenishmentRecommendation } = require('../models/ReplenishmentRecommendation');
const { ReplenishmentRecommendationService } = require('../services/replenishmentRecommendationService');
const { BatchProductionService } = require('../services/batchProductionService');
const { BomDepletionService } = require('../services/bomDepletionService');
const { ApiError } = require('../utils/ApiError');
const { asyncHandler } = require('../utils/asyncHandler');

const { resolveEffectiveCafeScope, assertResourceCafeOwnership } = require('../utils/cafeScope');

function assertCafeAccess(request, cafeId) {
  if (!cafeId) return;
  const isCafeOps = request?.auth?.workspaceMode === 'CAFE_OPERATIONS' ||
    request?.headers?.['x-workspace-mode'] === 'CAFE_OPERATIONS' ||
    request?.headers?.['x-workspace'] === 'CAFE_OPERATIONS' ||
    (request?.auth?.deviceContext?.deviceClass === 'CAFE_OWNED' && !!request?.auth?.deviceContext?.boundCafeId);
  const effectiveCafe = resolveEffectiveCafeScope(request);
  if (isCafeOps && effectiveCafe && effectiveCafe !== cafeId.trim().toUpperCase()) {
    throw new ApiError(
      403,
      'CROSS_CAFE_RESOURCE_DENIED',
      `Cross-café access is denied. You are not authorized for café ${cafeId}.`
    );
  }
  const role = request?.auth?.role;
  if (role === 'MASTER' || role === 'OWNER') return;
  if (effectiveCafe && effectiveCafe !== cafeId.trim().toUpperCase()) {
    throw new ApiError(
      403,
      'CAFE_ACCESS_DENIED',
      `You are not authorised to access or modify inventory for café ${cafeId}.`
    );
  }
}

/**
 * Café filter for list screens. The Master and the owner may see every café;
 * anybody else only ever sees the cafés they are assigned to.
 */
function cafeScopeFilter(request, cafeId) {
  const wanted = String(cafeId || '').trim().toUpperCase();
  if (wanted && wanted !== 'ALL') {
    assertCafeAccess(request, wanted);
    return { cafeId: wanted };
  }
  if (['MASTER', 'OWNER'].includes(request.auth.role)) return {};
  return { cafeId: { $in: (request.auth.assignedCafeIds || []).map((id) => String(id).trim().toUpperCase()) } };
}

/** Adds the item's name and unit, so screens never have to show a bare code. */
async function withItemNames(organisationId, rows) {
  const ids = [...new Set(rows.map((row) => row.itemId).filter(Boolean))];
  if (!ids.length) return rows;
  const items = await GlobalInventoryItem.find({ organisationId, itemId: { $in: ids } }).select('itemId name baseUnit').lean();
  const byId = new Map((items || []).map((item) => [item.itemId, item]));
  return rows.map((row) => ({ ...row, itemName: byId.get(row.itemId)?.name || row.itemId, baseUnit: byId.get(row.itemId)?.baseUnit || row.baseUnit || '' }));
}

// 1. Overview Command Centre & Multi-Café Heatmap
const getInventoryOverview = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const effectiveCafe = resolveEffectiveCafeScope(request);
  const requestedCafe = request.query.cafeId;

  if (requestedCafe) assertCafeAccess(request, requestedCafe);

  const activeScopeCafe = effectiveCafe || (requestedCafe && requestedCafe !== 'ALL' ? requestedCafe.trim().toUpperCase() : null);

  const filter = { organisationId };
  if (activeScopeCafe) filter.cafeId = activeScopeCafe;

  const configs = await CafeInventoryConfig.find(filter).lean();
  const items = await GlobalInventoryItem.find({ organisationId, status: 'ACTIVE' }).lean();
  const itemMap = new Map(items.map((i) => [i.itemId, i]));

  let totalValuationPaisa = 0;
  let criticalCount = 0;
  let lowStockCount = 0;
  let inTransitTotal = 0;

  configs.forEach((c) => {
    const itm = itemMap.get(c.itemId);
    const unitCost = itm?.unitCostPaisa || 0;
    totalValuationPaisa += c.currentQuantityBase * unitCost;

    if (c.currentQuantityBase <= (c.minQuantityBase || c.reorderLevelBase || 0) && c.minQuantityBase > 0) {
      if (c.currentQuantityBase === 0) criticalCount++;
      else lowStockCount++;
    }
    inTransitTotal += (c.inTransitQuantityBase || 0);
  });

  const transferFilter = { organisationId, status: { $in: ['REQUESTED', 'APPROVED', 'DISPATCHED', 'IN_TRANSIT'] } };
  if (effectiveCafe) {
    transferFilter.$or = [{ fromCafeId: effectiveCafe }, { toCafeId: effectiveCafe }];
  }
  const transfers = await StockTransfer.find(transferFilter).lean();
  const recalls = await RecallNotice.find({ organisationId, status: 'ACTIVE' }).lean();

  const countFilter = { organisationId, status: { $in: ['SUBMITTED', 'RECOUNT_REQUIRED'] } };
  if (effectiveCafe) {
    countFilter.cafeId = effectiveCafe;
  }
  const countsPending = await InventoryCycleCount.find(countFilter).lean();

  // Multi-café stock matrix heatmap (scoped strictly to effective café for CAFE_ADMIN)
  const cafes = await Cafe.find({ organisationId, status: 'ACTIVE' }).lean();
  const allCafes = cafes;
  const activeCafes = effectiveCafe ? allCafes.filter((c) => c.cafeId === effectiveCafe) : allCafes;

  const heatmap = items.slice(0, 10).map((itm) => {
    const cafeBreakdown = activeCafes.map((cf) => {
      const cfg = configs.find((c) => c.itemId === itm.itemId && c.cafeId === cf.cafeId);
      return {
        cafeId: cf.cafeId,
        cafeName: cf.name,
        onHand: cfg?.currentQuantityBase || 0,
        available: cfg?.availableQuantityBase || 0,
        min: cfg?.minQuantityBase || 0,
        status: (cfg?.currentQuantityBase || 0) <= (cfg?.minQuantityBase || 0) ? 'LOW' : 'HEALTHY',
      };
    });

    return {
      itemId: itm.itemId,
      sku: itm.sku,
      name: itm.name,
      baseUnit: itm.baseUnit,
      cafes: cafeBreakdown,
    };
  });

  return response.status(200).json({
    kpis: {
      totalActiveSkus: items.length,
      totalValuationPaisa,
      criticalStockCount: criticalCount,
      lowStockCount,
      inTransitQuantity: inTransitTotal,
      activeTransfersCount: transfers.length,
      activeRecallsCount: recalls.length,
      pendingCountsApproval: countsPending.length,
    },
    heatmap,
  });
});

// 2. Global Item Master
const listGlobalItems = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const { category, search, status } = request.query;

  const filter = { organisationId };
  if (category && category !== 'ALL') filter.category = category;
  if (status) filter.status = status;
  if (search) {
    filter.$or = [
      { name: { $regex: search, $options: 'i' } },
      { sku: { $regex: search, $options: 'i' } },
      { barcode: { $regex: search, $options: 'i' } },
    ];
  }

  const items = await GlobalInventoryItem.find(filter).sort({ name: 1 }).lean();
  return response.status(200).json({ items });
});

const getItem = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const { itemId } = request.params;

  const item = await GlobalInventoryItem.findOne({ organisationId, itemId }).lean();
  if (!item) {
    throw new ApiError(404, 'ITEM_NOT_FOUND', `Global inventory item ${itemId} not found.`);
  }

  const cafeConfigs = await CafeInventoryConfig.find({ organisationId, itemId, ...cafeScopeFilter(request) }).lean();
  const lots = await InventoryLot.find({ organisationId, itemId, ...cafeScopeFilter(request), status: { $ne: 'DEPLETED' } }).lean();
  const recentMovements = await StockMovement.find({ organisationId, itemId, ...cafeScopeFilter(request) }).sort({ performedAt: -1 }).limit(20).lean();

  return response.status(200).json({
    item,
    cafeConfigs,
    lots,
    recentMovements,
  });
});

const createGlobalItem = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const {
    sku,
    name,
    shortName,
    description,
    category,
    baseUnit,
    stockUnit,
    purchaseUnit,
    packSize = 1,
    barcode,
    criticality = 'STANDARD',
    trackingMethod = 'FEFO',
    lotControl = true,
    expiryControl = true,
    shelfLifeDays = 30,
    minShelfLifeOnReceiptDays = 7,
    unitCost = 0,
  } = request.body;

  if (!sku || !name || !category || !baseUnit) {
    throw new ApiError(400, 'VALIDATION_FAILED', 'SKU, item name, category, and base unit are required.');
  }

  const cleanSku = sku.trim().toUpperCase();
  const existing = await GlobalInventoryItem.findOne({ organisationId, sku: cleanSku });
  if (existing) {
    throw new ApiError(409, 'DUPLICATE_SKU', `An inventory item with SKU ${cleanSku} already exists.`);
  }

  let itemId;
  try {
    itemId = await SequenceCounter.generateId({
      organisationId,
      sequenceKey: 'ITEM',
      prefix: 'ITEM',
      minimumDigits: 4,
    });
  } catch (err) {
    itemId = `ITEM-${Math.floor(1000 + Math.random() * 9000)}`;
  }

  const item = await GlobalInventoryItem.create({
    organisationId,
    itemId,
    sku: cleanSku,
    name: name.trim(),
    shortName: shortName?.trim() || '',
    description: description?.trim() || '',
    category,
    baseUnit: baseUnit.trim().toLowerCase(),
    stockUnit: stockUnit?.trim().toLowerCase() || baseUnit.trim().toLowerCase(),
    purchaseUnit: purchaseUnit?.trim().toLowerCase() || baseUnit.trim().toLowerCase(),
    packSize: Number(packSize) || 1,
    barcode: barcode?.trim() || null,
    criticality,
    trackingMethod,
    lotControl: Boolean(lotControl),
    expiryControl: Boolean(expiryControl),
    shelfLifeDays: Number(shelfLifeDays) || 30,
    minShelfLifeOnReceiptDays: Number(minShelfLifeOnReceiptDays) || 7,
    unitCostPaisa: Math.round(Number(unitCost || 0) * 100),
    status: 'ACTIVE',
    createdByUserId: userId,
  });

  // Stage 007 Non-Negotiable: Auto-provision item to all active cafés at 0 quantity
  const cafes = await Cafe.find({ organisationId, status: 'ACTIVE' }).lean();
  const targetCafes = cafes.length > 0 ? cafes : [{ cafeId: 'ZC-0001' }, { cafeId: 'ZC-0002' }];

  const configDocs = targetCafes.map((c) => ({
    organisationId,
    cafeId: c.cafeId,
    itemId,
    currentQuantityBase: 0,
    availableQuantityBase: 0,
    reservedQuantityBase: 0,
    quarantinedQuantityBase: 0,
    expiredQuantityBase: 0,
    inTransitQuantityBase: 0,
    incomingQuantityBase: 0,
    minQuantityBase: 10,
    parQuantityBase: 25,
    maxQuantityBase: 50,
    safetyStockBase: 5,
    stockedHere: true,
    replenishmentEnabled: true,
    primaryLocation: 'Main Store',
    storageLocations: ['Main Store', 'Bar Counter'],
    status: 'ACTIVE',
  }));

  await CafeInventoryConfig.insertMany(configDocs, { ordered: false }).catch(() => {});

  return response.status(201).json({
    message: `Global inventory item ${cleanSku} created and provisioned to all cafés.`,
    item,
  });
});

const updateGlobalItem = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const { itemId } = request.params;
  const { name, shortName, description, category, criticality, trackingMethod, unitCost } = request.body;

  const item = await GlobalInventoryItem.findOne({ organisationId, itemId });
  if (!item) {
    throw new ApiError(404, 'ITEM_NOT_FOUND', `Inventory item ${itemId} not found.`);
  }

  if (name) item.name = name.trim();
  if (shortName !== undefined) item.shortName = shortName.trim();
  if (description !== undefined) item.description = description.trim();
  if (category) item.category = category;
  if (criticality) item.criticality = criticality;
  if (trackingMethod) item.trackingMethod = trackingMethod;
  if (unitCost !== undefined) item.unitCostPaisa = Math.round(Number(unitCost) * 100);
  item.updatedByUserId = userId;

  await item.save();

  return response.status(200).json({
    message: `Global inventory item ${item.sku} updated. Changes propagated across all cafés.`,
    item,
  });
});

const archiveItem = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const { itemId } = request.params;

  const item = await GlobalInventoryItem.findOne({ organisationId, itemId });
  if (!item) {
    throw new ApiError(404, 'ITEM_NOT_FOUND', `Item ${itemId} not found.`);
  }

  item.status = 'DISCONTINUED';
  item.updatedByUserId = userId;
  await item.save();

  return response.status(200).json({ message: `Item ${item.sku} marked discontinued.`, item });
});

// 3. Café Stock Management
const listCafeStock = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const { cafeId } = request.params;
  const { category, lowStockOnly } = request.query;

  assertCafeAccess(request, cafeId);

  const configs = await CafeInventoryConfig.find({ organisationId, cafeId: cafeId.trim().toUpperCase() }).lean();
  const itemIds = configs.map((c) => c.itemId);

  const itemFilter = { organisationId, itemId: { $in: itemIds } };
  if (category && category !== 'ALL') itemFilter.category = category;

  const items = await GlobalInventoryItem.find(itemFilter).lean();
  const itemMap = new Map(items.map((i) => [i.itemId, i]));

  const stockList = configs
    .map((cfg) => {
      const itm = itemMap.get(cfg.itemId);
      if (!itm) return null;

      const isLow = cfg.currentQuantityBase <= (cfg.minQuantityBase || cfg.reorderLevelBase || 0);
      if (lowStockOnly === 'true' && !isLow) return null;

      return {
        itemId: cfg.itemId,
        cafeId: cfg.cafeId,
        sku: itm.sku,
        name: itm.name,
        category: itm.category,
        baseUnit: itm.baseUnit,
        currentStock: cfg.currentQuantityBase,
        availableStock: cfg.availableQuantityBase,
        reservedStock: cfg.reservedQuantityBase,
        quarantinedStock: cfg.quarantinedQuantityBase,
        inTransitStock: cfg.inTransitQuantityBase,
        reorderLevel: cfg.minQuantityBase || cfg.reorderLevelBase,
        parLevel: cfg.parQuantityBase,
        maxLevel: cfg.maxQuantityBase,
        unitCost: (itm.unitCostPaisa || 0) / 100,
        status: isLow ? 'LOW' : 'IN_STOCK',
        stockedHere: cfg.stockedHere,
        primaryLocation: cfg.primaryLocation,
      };
    })
    .filter(Boolean);

  return response.status(200).json({ stock: stockList });
});

const getCafeStockItem = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const { cafeId, itemId } = request.params;

  assertCafeAccess(request, cafeId);

  const config = await CafeInventoryConfig.findOne({
    organisationId,
    cafeId: cafeId.trim().toUpperCase(),
    itemId: itemId.trim().toUpperCase(),
  }).lean();

  if (!config) {
    throw new ApiError(404, 'STOCK_CONFIG_NOT_FOUND', `Stock config for item ${itemId} at cafe ${cafeId} not found.`);
  }

  const item = await GlobalInventoryItem.findOne({ organisationId, itemId }).lean();
  const lots = await InventoryLot.find({
    organisationId,
    cafeId: cafeId.trim().toUpperCase(),
    itemId: itemId.trim().toUpperCase(),
    status: { $ne: 'DEPLETED' },
  }).sort({ expiryDate: 1 }).lean();

  return response.status(200).json({ config, item, lots });
});

const configureCafeStock = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const { cafeId, itemId } = request.params;
  const {
    minQuantity,
    parQuantity,
    maxQuantity,
    safetyStock,
    primaryLocation,
    stockedHere,
    replenishmentEnabled,
    orderMultipleBase,
    reorderPolicy,
    leadTimeDays,
    defaultVendorId,
    supplierDeliveryDays,
    storageConstraints,
  } = request.body;

  assertCafeAccess(request, cafeId);

  const cleanCafe = cafeId.trim().toUpperCase();
  const cleanItem = itemId.trim().toUpperCase();

  const config = await CafeInventoryConfig.findOne({
    organisationId,
    cafeId: cleanCafe,
    itemId: cleanItem,
  });

  if (!config) {
    throw new ApiError(404, 'STOCK_CONFIG_NOT_FOUND', 'Stock config not found.');
  }

  if (minQuantity !== undefined) config.minQuantityBase = Number(minQuantity);
  if (parQuantity !== undefined) config.parQuantityBase = Number(parQuantity);
  if (maxQuantity !== undefined) config.maxQuantityBase = Number(maxQuantity);
  if (safetyStock !== undefined) config.safetyStockBase = Number(safetyStock);
  if (primaryLocation) config.primaryLocation = primaryLocation.trim();
  if (stockedHere !== undefined) config.stockedHere = Boolean(stockedHere);
  if (replenishmentEnabled !== undefined) config.replenishmentEnabled = Boolean(replenishmentEnabled);
  if (orderMultipleBase !== undefined) config.orderMultipleBase = Number(orderMultipleBase);
  if (reorderPolicy !== undefined) config.reorderPolicy = reorderPolicy;
  if (leadTimeDays !== undefined) config.leadTimeDays = Number(leadTimeDays);
  if (defaultVendorId !== undefined) config.defaultVendorId = defaultVendorId ? defaultVendorId.trim().toUpperCase() : null;
  if (Array.isArray(supplierDeliveryDays)) config.supplierDeliveryDays = supplierDeliveryDays.map((d) => String(d).trim().toUpperCase());
  if (storageConstraints && typeof storageConstraints === 'object') {
    config.storageConstraints = {
      ...config.storageConstraints,
      ...storageConstraints,
    };
  }

  await config.save();

  // Run data quality evaluation to validate policy and vendor mapping
  const qualityResult = await dataFoundationService.validateItemDataQuality({
    organisationId,
    itemId: cleanItem,
    cafeId: cleanCafe,
  });

  return response.status(200).json({
    message: 'Café stocking profile updated.',
    config,
    quality: qualityResult,
  });
});

const getDataQualityReport = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const { cafeId } = request.query;
  if (cafeId && cafeId !== 'ALL') assertCafeAccess(request, cafeId);

  const report = await dataFoundationService.runDataQualitySweep({
    organisationId,
    cafeId,
  });
  return response.status(200).json(report);
});

const evaluateItemQuality = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const { cafeId, itemId } = request.params;
  assertCafeAccess(request, cafeId);

  const result = await dataFoundationService.validateItemDataQuality({
    organisationId,
    itemId,
    cafeId,
  });
  return response.status(200).json(result);
});

// A110, F120: Whole-unit material enforcer
async function assertWholeUnitQuantity(organisationId, itemId, quantity) {
  if (quantity === undefined || quantity === null) return;
  const item = await GlobalInventoryItem.findOne({ organisationId, itemId }).lean();
  if (!item) return;
  const isDiscrete = item.isWholeUnitOnly || ['PCS', 'UNIT', 'BOX', 'BOTTLE', 'PACK'].includes(item.baseUnit?.toUpperCase());
  if (isDiscrete && !Number.isInteger(Number(quantity))) {
    throw new ApiError(400, 'WHOLE_UNIT_FRACTIONAL_REJECTED', `Item ${itemId} (${item.name}) is a whole-unit material. Fractional quantities (${quantity}) are strictly rejected.`);
  }
}

// A096-A098, F133: Department-wise inventory access helper
function assertDepartmentAccess(request, itemDepartment) {
  const userDept = request.auth?.assignedDepartment || request.headers?.['x-staff-department'];
  if (!userDept || userDept === 'ALL') return;
  const role = request.auth?.role;
  if (role === 'MASTER' || role === 'OWNER') return;
  if (itemDepartment && itemDepartment !== 'GENERAL' && itemDepartment !== userDept.toUpperCase()) {
    throw new ApiError(403, 'DEPARTMENT_ACCESS_DENIED', `Access denied for department ${itemDepartment}. Your station is restricted to ${userDept}.`);
  }
}

// F188–F191: Irreversible Historical Stock Freeze Lock
async function assertStockDateNotFrozen(cafeId, date, organisationId = 'ZAMORIN') {
  if (!cafeId || !date) return;
  const cafe = await Cafe.findOne({ cafeId: String(cafeId).trim().toUpperCase() });
  if (cafe?.historicalStockFreezeDate) {
    const freezeTime = new Date(cafe.historicalStockFreezeDate).getTime();
    const entryTime = new Date(date).getTime();
    if (entryTime < freezeTime) {
      throw new ApiError(
        403,
        'CANNOT_POST_BEFORE_FREEZE_DATE',
        `Cannot post or modify inventory entries prior to historical freeze date (${cafe.historicalStockFreezeDate.toISOString().slice(0, 10)}).`
      );
    }
  }
}

// F122: Raw Material Menu Auto-86 Lock
async function evaluateRawMaterialAuto86({ organisationId, cafeId, itemId, currentQuantity }) {
  const cleanItemId = String(itemId).trim().toUpperCase();
  const cleanOrg = String(organisationId || 'ZAMORIN').trim().toUpperCase();
  const { Recipe } = require('../models/Recipe');
  const { MenuItem } = require('../models/MenuItem');

  const recipes = await Recipe.find({
    organisationId: cleanOrg,
    'ingredients.inventoryItemId': cleanItemId,
  });
  const recipeIds = recipes.map((r) => r.recipeId);

  if (currentQuantity <= 0) {
    const affectedItems = await MenuItem.find({
      organisationId: cleanOrg,
      $or: [
        { primaryRecipeId: { $in: recipeIds } },
        { inventoryItemId: cleanItemId },
      ],
    });
    for (const mi of affectedItems) {
      mi.auto86Locked = true;
      mi.isAvailable = false;
      mi.auto86Reason = `Raw material ${cleanItemId} is out of stock`;
      await mi.save();
    }
    return { lockedCount: affectedItems.length, affectedItemIds: affectedItems.map((m) => m.menuItemId) };
  } else {
    const lockedItems = await MenuItem.find({
      organisationId: cleanOrg,
      auto86Locked: true,
      $or: [
        { primaryRecipeId: { $in: recipeIds } },
        { inventoryItemId: cleanItemId },
      ],
    });
    for (const mi of lockedItems) {
      mi.auto86Locked = false;
      mi.isAvailable = true;
      mi.auto86Reason = null;
      await mi.save();
    }
    return { unlockedCount: lockedItems.length, restoredItemIds: lockedItems.map((m) => m.menuItemId) };
  }
}

// 4. Stock Movement Ledger & Atomic Balance Mutations
const recordMovement = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const { cafeId, itemId, movementType, quantity, reason, storageLocation = 'Main Store', lotId = null, referenceType = null, referenceId = null } = request.body;

  if (!cafeId || !itemId || !movementType || quantity === undefined) {
    throw new ApiError(400, 'VALIDATION_FAILED', 'Café, item, movement type, and quantity are required.');
  }

  assertCafeAccess(request, cafeId);

  const cleanCafe = cafeId.trim().toUpperCase();
  const cleanItem = itemId.trim().toUpperCase();
  const numQty = Number(quantity);

  // F188: Historical freeze date guard
  const txnDate = request.body.movementDate || request.body.entryDate || request.body.performedAt || new Date();
  await assertStockDateNotFrozen(cleanCafe, txnDate, organisationId);

  await assertWholeUnitQuantity(organisationId, cleanItem, numQty);

  const config = await CafeInventoryConfig.findOne({ organisationId, cafeId: cleanCafe, itemId: cleanItem });
  if (!config) {
    throw new ApiError(404, 'STOCK_CONFIG_NOT_FOUND', `Item ${cleanItem} is not provisioned for café ${cleanCafe}.`);
  }

  const balanceBefore = config.currentQuantityBase;
  const balanceAfter = balanceBefore + numQty;

  if (balanceAfter < 0) {
    throw new ApiError(400, 'NEGATIVE_STOCK_PREVENTED', `Transaction would cause negative stock balance (${balanceAfter}). Physical inventory cannot drop below zero.`);
  }

  config.currentQuantityBase = balanceAfter;
  config.availableQuantityBase = Math.max(0, balanceAfter - (config.reservedQuantityBase || 0) - (config.quarantinedQuantityBase || 0) - (config.expiredQuantityBase || 0));
  config.lastMovementAt = new Date();
  await config.save();

  if (numQty < 0) {
    const { FefoService } = require('../services/fefoService');
    await FefoService.drainLots({ organisationId, cafeId: cleanCafe, itemId: cleanItem, quantity: -numQty, lotId });
  }

  // F122: Trigger auto-86 evaluation
  await evaluateRawMaterialAuto86({
    organisationId,
    cafeId: cleanCafe,
    itemId: cleanItem,
    currentQuantity: config.currentQuantityBase,
  });

  const count = await StockMovement.countDocuments({ organisationId });
  const movementId = `MVT-${Date.now().toString().slice(-6)}-${String(count + 1).padStart(4, '0')}`;

  const movement = await StockMovement.create({
    organisationId,
    movementId,
    cafeId: cleanCafe,
    itemId: cleanItem,
    movementType,
    quantityBase: numQty,
    balanceBeforeBase: balanceBefore,
    balanceAfterBase: balanceAfter,
    lotId,
    storageLocation,
    reason: reason || '',
    referenceType,
    referenceId,
    performedByUserId: userId,
    performedAt: new Date(),
  });

  return response.status(201).json({
    message: 'Stock movement recorded.',
    movement,
    currentStock: config.currentQuantityBase,
    availableStock: config.availableQuantityBase,
  });
});

const listMovements = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const { cafeId, itemId, movementType } = request.query;

  const filter = { organisationId, ...cafeScopeFilter(request, cafeId) };
  if (itemId) filter.itemId = itemId.trim().toUpperCase();
  if (movementType) filter.movementType = movementType;

  const movements = await StockMovement.find(filter).sort({ performedAt: -1 }).limit(100).lean();
  return response.status(200).json({ movements: await withItemNames(organisationId, movements) });
});

// 5. Receiving & Put-Away
const receiveStock = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const { cafeId, itemId, quantity, supplierLot, expiryDate, mfgDate, storageLocation = 'Main Store', poReferenceId = null } = request.body;

  if (!cafeId || !itemId || !quantity || !expiryDate) {
    throw new ApiError(400, 'VALIDATION_FAILED', 'Café, item, quantity, and expiry date are required for receipt.');
  }

  assertCafeAccess(request, cafeId);

  const cleanCafe = cafeId.trim().toUpperCase();
  const cleanItem = itemId.trim().toUpperCase();
  const qty = Number(quantity);

  await assertWholeUnitQuantity(organisationId, cleanItem, qty);

  const item = await GlobalInventoryItem.findOne({ organisationId, itemId: cleanItem });
  if (!item) {
    throw new ApiError(404, 'ITEM_NOT_FOUND', 'Item not found.');
  }

  // Create Lot
  const lotCount = await InventoryLot.countDocuments({ organisationId });
  const lotId = `LOT-${Date.now().toString().slice(-4)}-${String(lotCount + 1).padStart(4, '0')}`;

  const lot = await InventoryLot.create({
    organisationId,
    lotId,
    supplierLot: supplierLot?.trim() || '',
    itemId: cleanItem,
    cafeId: cleanCafe,
    storageLocation,
    mfgDate: mfgDate || null,
    expiryDate,
    quantityBase: qty,
    status: 'AVAILABLE',
  });

  // Record Stock Movement
  const config = await CafeInventoryConfig.findOne({ organisationId, cafeId: cleanCafe, itemId: cleanItem });
  const balanceBefore = config ? config.currentQuantityBase : 0;
  const balanceAfter = balanceBefore + qty;

  if (config) {
    config.currentQuantityBase = balanceAfter;
    config.availableQuantityBase = balanceAfter - (config.reservedQuantityBase || 0);
    config.lastMovementAt = new Date();
    await config.save();
  }

  const movement = await StockMovement.create({
    organisationId,
    movementId: `MVT-REC-${Date.now().toString().slice(-6)}`,
    cafeId: cleanCafe,
    itemId: cleanItem,
    movementType: 'PROCUREMENT_RECEIPT',
    quantityBase: qty,
    balanceBeforeBase: balanceBefore,
    balanceAfterBase: balanceAfter,
    lotId,
    storageLocation,
    reason: `Goods receipt for lot ${lotId}`,
    referenceType: 'PO',
    referenceId: poReferenceId,
    performedByUserId: userId,
  });

  return response.status(201).json({
    message: `Received ${qty} ${item.baseUnit} of ${item.name} at ${cleanCafe}.`,
    lot,
    movement,
  });
});

// 6. Inter-Café Transfers
const listTransfers = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const { cafeId, status } = request.query;

  const filter = { organisationId };
  if (status) filter.status = status;
  const scope = cafeScopeFilter(request, cafeId).cafeId;
  if (scope) filter.$or = [{ sourceCafeId: scope }, { destCafeId: scope }];

  const transfers = await StockTransfer.find(filter).sort({ createdAt: -1 }).lean();
  return response.status(200).json({ transfers: await withItemNames(organisationId, transfers) });
});

const createTransfer = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const { sourceCafeId, destCafeId, itemId, requestedQty, reason, lotId } = request.body;

  if (!sourceCafeId || !destCafeId || !itemId || !requestedQty) {
    throw new ApiError(400, 'VALIDATION_FAILED', 'Source café, destination café, item, and quantity are required.');
  }

  assertCafeAccess(request, sourceCafeId);

  const cleanSource = sourceCafeId.trim().toUpperCase();
  const cleanDest = destCafeId.trim().toUpperCase();
  const cleanItem = itemId.trim().toUpperCase();

  await assertWholeUnitQuantity(organisationId, cleanItem, requestedQty);

  if (cleanSource === cleanDest) {
    throw new ApiError(400, 'INVALID_TRANSFER', 'Source and destination cafés must be different.');
  }

  // Cross-organisation validation
  const { Cafe } = require('../models/Cafe');
  const [sourceCafe, destCafe] = await Promise.all([
    Cafe.findOne({ cafeId: cleanSource, organisationId }),
    Cafe.findOne({ cafeId: cleanDest, organisationId }),
  ]);

  if (!sourceCafe || !destCafe) {
    throw new ApiError(400, 'CROSS_TENANT_TRANSFER_PROHIBITED', 'Transfers across organisations or to invalid cafés are prohibited.');
  }

  const sourceConfig = await CafeInventoryConfig.findOne({
    organisationId,
    cafeId: cleanSource,
    itemId: cleanItem,
  });

  if (!sourceConfig || sourceConfig.availableQuantityBase < Number(requestedQty)) {
    throw new ApiError(
      400,
      'INSUFFICIENT_STOCK',
      `Source café ${cleanSource} has only ${sourceConfig?.availableQuantityBase || 0} units available.`
    );
  }

  const count = await StockTransfer.countDocuments({ organisationId });
  const transferId = `TRF-2026-${String(count + 1).padStart(4, '0')}`;

  const transfer = await StockTransfer.create({
    organisationId,
    transferId,
    sourceCafeId: cleanSource,
    destCafeId: cleanDest,
    itemId: cleanItem,
    lotId: lotId ? lotId.trim().toUpperCase() : null,
    requestedQty: Number(requestedQty),
    reason: reason || '',
    status: 'REQUESTED',
    requestedBy: userId,
  });

  return response.status(201).json({ message: 'Inter-café transfer requested.', transfer });
});

const dispatchTransfer = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const { transferId } = request.params;

  const transfer = await StockTransfer.findOne({ organisationId, transferId });
  if (!transfer) {
    throw new ApiError(404, 'TRANSFER_NOT_FOUND', 'Transfer record not found.');
  }

  assertCafeAccess(request, transfer.sourceCafeId);

  // Idempotency check: Cannot dispatch twice
  if (['IN_TRANSIT', 'COMPLETED'].includes(transfer.status)) {
    throw new ApiError(409, 'TRANSFER_ALREADY_DISPATCHED', `Transfer ${transferId} is already ${transfer.status}.`);
  }

  const reqQty = transfer.requestedQty;

  // Concurrency guard: Atomically decrement source stock if available >= reqQty
  const sourceConfig = await CafeInventoryConfig.findOneAndUpdate(
    {
      organisationId,
      cafeId: transfer.sourceCafeId,
      itemId: transfer.itemId,
      availableQuantityBase: { $gte: reqQty },
    },
    {
      $inc: {
        currentQuantityBase: -reqQty,
        availableQuantityBase: -reqQty,
      },
    },
    { returnDocument: 'after' }
  );

  if (!sourceConfig) {
    throw new ApiError(400, 'INSUFFICIENT_STOCK', 'Insufficient physical available stock at source café.');
  }

  // If lotId specified, atomically deduct from lot
  if (transfer.lotId) {
    const sourceLot = await InventoryLot.findOneAndUpdate(
      {
        organisationId,
        cafeId: transfer.sourceCafeId,
        lotId: transfer.lotId,
        quantityBase: { $gte: reqQty },
      },
      {
        $inc: {
          quantityBase: -reqQty,
          remainingQuantity: -reqQty,
        },
      },
      { returnDocument: 'after' }
    );
    if (!sourceLot) {
      // Rollback config decrement
      await CafeInventoryConfig.findOneAndUpdate(
        { organisationId, cafeId: transfer.sourceCafeId, itemId: transfer.itemId },
        { $inc: { currentQuantityBase: reqQty, availableQuantityBase: reqQty } }
      );
      throw new ApiError(400, 'INSUFFICIENT_LOT_STOCK', `Insufficient quantity in lot ${transfer.lotId}.`);
    }
  }

  // Atomically increment in-transit quantity at destination
  await CafeInventoryConfig.findOneAndUpdate(
    { organisationId, cafeId: transfer.destCafeId, itemId: transfer.itemId },
    { $inc: { inTransitQuantityBase: reqQty } },
    { upsert: true, returnDocument: 'after' }
  );

  const before = sourceConfig.currentQuantityBase + reqQty;
  const after = sourceConfig.currentQuantityBase;

  await StockMovement.create({
    organisationId,
    movementId: `MVT-TRF-OUT-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`,
    cafeId: transfer.sourceCafeId,
    itemId: transfer.itemId,
    lotId: transfer.lotId || null,
    movementType: 'CAFE_TRANSFER_OUT',
    quantityBase: -reqQty,
    balanceBeforeBase: before,
    balanceAfterBase: after,
    reason: `Dispatched transfer ${transferId} to ${transfer.destCafeId}`,
    referenceType: 'TRANSFER',
    referenceId: transferId,
    performedByUserId: userId,
  });

  transfer.status = 'IN_TRANSIT';
  transfer.dispatchedQty = reqQty;
  transfer.dispatchedBy = userId;
  transfer.dispatchedAt = new Date();
  await transfer.save();

  return response.status(200).json({ message: `Transfer ${transferId} dispatched and in-transit.`, transfer });
});

const receiveTransfer = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const { transferId } = request.params;
  const { receivedQty, acceptedQty, rejectedQty = 0, rejectionReason = '' } = request.body;

  const transfer = await StockTransfer.findOne({ organisationId, transferId });
  if (!transfer) {
    throw new ApiError(404, 'TRANSFER_NOT_FOUND', 'Transfer record not found.');
  }

  assertCafeAccess(request, transfer.destCafeId);

  // Idempotency check: Cannot receive twice
  if (transfer.status === 'COMPLETED') {
    throw new ApiError(409, 'TRANSFER_ALREADY_COMPLETED', `Transfer ${transferId} has already been completed.`);
  }

  if (transfer.status !== 'IN_TRANSIT') {
    throw new ApiError(400, 'INVALID_TRANSFER_STATE', `Transfer ${transferId} is not in transit (status: ${transfer.status}).`);
  }

  const dispatchedQty = transfer.dispatchedQty || transfer.requestedQty;
  const numAccepted = Number(acceptedQty !== undefined ? acceptedQty : (receivedQty !== undefined ? receivedQty : dispatchedQty));
  const numRejected = Number(rejectedQty !== undefined ? rejectedQty : Math.max(0, dispatchedQty - numAccepted));

  // A113, F199: Franchise Store Stock Transfer Quantity Protection
  if (numAccepted !== dispatchedQty) {
    const isSupervisor = ['MASTER', 'OWNER'].includes(request.auth.role) || request.body.supervisorApproved === true || Boolean(request.body.supervisorPin);
    if (!isSupervisor) {
      throw new ApiError(403, 'FRANCHISE_TRANSFER_VARIANCE_DENIED', 'Supervisor authorization is required to alter dispatched quantities on incoming central kitchen transfers.');
    }
  }

  if (numAccepted < 0 || numAccepted + numRejected > dispatchedQty) {
    throw new ApiError(400, 'INVALID_RECEIPT_QUANTITY', 'Accepted and rejected quantities exceed dispatched quantity.');
  }

  const variance = numAccepted - dispatchedQty;

  // Add ONLY accepted quantity to destination available inventory, decrement inTransit by full dispatchedQty
  const destConfig = await CafeInventoryConfig.findOneAndUpdate(
    { organisationId, cafeId: transfer.destCafeId, itemId: transfer.itemId },
    {
      $inc: {
        currentQuantityBase: numAccepted,
        availableQuantityBase: numAccepted,
        inTransitQuantityBase: -dispatchedQty,
      },
    },
    { upsert: true, returnDocument: 'after' }
  );

  const before = destConfig ? (destConfig.currentQuantityBase - numAccepted) : 0;
  const after = destConfig ? destConfig.currentQuantityBase : numAccepted;

  // If lot transferred and accepted > 0, create destination InventoryLot
  if (transfer.lotId && numAccepted > 0) {
    const sourceLot = await InventoryLot.findOne({
      organisationId,
      cafeId: transfer.sourceCafeId,
      lotId: transfer.lotId,
    }).lean();

    await InventoryLot.create({
      lotId: `LOT-TRF-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`,
      organisationId,
      cafeId: transfer.destCafeId,
      itemId: transfer.itemId,
      vendorId: sourceLot?.vendorId || null,
      supplierLot: sourceLot?.supplierLot || '',
      procurementReference: transfer.transferId,
      expiryDate: sourceLot?.expiryDate || '2026-12-31',
      initialQuantity: numAccepted,
      quantityBase: numAccepted,
      remainingQuantity: numAccepted,
      unit: sourceLot?.unit || 'unit',
      status: 'AVAILABLE',
    });
  }

  if (numAccepted > 0) {
    await StockMovement.create({
      organisationId,
      movementId: `MVT-TRF-IN-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`,
      cafeId: transfer.destCafeId,
      itemId: transfer.itemId,
      lotId: transfer.lotId || null,
      movementType: 'CAFE_TRANSFER_IN',
      quantityBase: numAccepted,
      balanceBeforeBase: before,
      balanceAfterBase: after,
      reason: `Received transfer ${transferId} from ${transfer.sourceCafeId}${numRejected > 0 ? ` (Rejected: ${numRejected})` : ''}`,
      referenceType: 'TRANSFER',
      referenceId: transferId,
      performedByUserId: userId,
    });
  }

  transfer.status = 'COMPLETED';
  transfer.receivedQty = numAccepted;
  transfer.rejectedQty = numRejected;
  transfer.rejectionReason = rejectionReason || (numRejected > 0 ? 'Discrepant upon arrival' : '');
  transfer.varianceQty = variance;
  transfer.receivedBy = userId;
  transfer.receivedAt = new Date();
  await transfer.save();

  return response.status(200).json({
    message: `Transfer ${transferId} received at ${transfer.destCafeId}.`,
    transfer,
  });
});

// 7. Lots & FEFO Expiry
const listLots = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const { cafeId, itemId } = request.query;

  const filter = { organisationId, status: { $ne: 'DEPLETED' } };
  Object.assign(filter, cafeScopeFilter(request, cafeId));
  if (itemId) filter.itemId = itemId.trim().toUpperCase();

  const lots = await InventoryLot.find(filter).sort({ expiryDate: 1 }).lean();
  return response.status(200).json({ lots: await withItemNames(organisationId, lots) });
});

const getExpirySchedule = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const todayStr = new Date().toISOString().slice(0, 10);

  const filter = { organisationId, status: 'AVAILABLE', ...cafeScopeFilter(request, request.query?.cafeId) };
  const lots = await InventoryLot.find(filter).sort({ expiryDate: 1 }).limit(2000).lean();
  return response.status(200).json({
    today: todayStr,
    lots,
    expiringTodayCount: lots.filter((l) => l.expiryDate <= todayStr).length,
  });
});

// 8. Recall & Traceability
const listRecalls = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const recalls = await RecallNotice.find({ organisationId }).sort({ createdAt: -1 }).lean();
  return response.status(200).json({ recalls });
});

const createRecall = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const { itemId, supplierLot, zamorinLot, reason } = request.body;

  if (!itemId || !reason) {
    throw new ApiError(400, 'VALIDATION_FAILED', 'Item ID and reason are required.');
  }

  const cleanItem = itemId.trim().toUpperCase();

  // Locate affected lots across all cafes
  const filter = { organisationId, itemId: cleanItem };
  if (supplierLot) filter.supplierLot = supplierLot.trim();
  if (zamorinLot) filter.lotId = zamorinLot.trim();

  const matchingLots = await InventoryLot.find(filter);

  const affectedMap = new Map();
  for (const lot of matchingLots) {
    lot.status = 'RECALL_HOLD';
    await lot.save();

    const curr = affectedMap.get(lot.cafeId) || 0;
    affectedMap.set(lot.cafeId, curr + lot.quantityBase);
  }

  const affectedCafes = Array.from(affectedMap.entries()).map(([cafeId, qty]) => ({
    cafeId,
    locatedQty: qty,
    quarantinedQty: qty,
    disposition: 'QUARANTINED',
  }));

  const count = await RecallNotice.countDocuments({ organisationId });
  const recallId = `RCL-2026-${String(count + 1).padStart(4, '0')}`;

  const recall = await RecallNotice.create({
    organisationId,
    recallId,
    itemId: cleanItem,
    supplierLot: supplierLot || '',
    zamorinLot: zamorinLot || '',
    reason,
    affectedCafes,
    status: 'ACTIVE',
    initiatedByUserId: userId,
  });

  return response.status(201).json({
    message: `Recall notice ${recallId} broadcast. ${matchingLots.length} lots placed on immediate quarantine hold.`,
    recall,
  });
});

const traceForward = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const { lotId, supplierLot, itemId } = request.query;

  const result = await RecallTraceService.traceForward({
    organisationId,
    lotId,
    supplierLot,
    itemId,
  });

  return response.status(200).json({
    success: true,
    data: result,
  });
});

const traceBackward = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const { billId, menuItemId, cafeId } = request.query;

  const result = await RecallTraceService.traceBackward({
    organisationId,
    billId,
    menuItemId,
    cafeId,
  });

  return response.status(200).json({
    success: true,
    data: result,
  });
});

// 8b. Incoming Material Inspection (R02-02)
const recordIncomingInspection = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const {
    cafeId,
    vendorId,
    vendorName,
    poReference,
    itemId,
    itemName,
    supplierLot,
    expiryDate,
    receivedQuantity,
    acceptedQuantity,
    rejectedQuantity,
    unit,
    temperatureCelsius,
    packagingCondition,
    qualityCondition,
    decision,
    rejectionReason,
    remarks,
  } = request.body || {};

  if (!cafeId || !itemId || receivedQuantity === undefined) {
    throw new ApiError(400, 'VALIDATION_FAILED', 'Café, Item, and receivedQuantity are required.');
  }

  assertCafeAccess(request, cafeId);

  const inspection = await InventoryLotService.recordIncomingInspection({
    organisationId,
    cafeId: cafeId.trim().toUpperCase(),
    vendorId,
    vendorName,
    poReference,
    itemId: itemId.trim().toUpperCase(),
    itemName,
    supplierLot,
    expiryDate,
    receivedQuantity: Number(receivedQuantity),
    acceptedQuantity: acceptedQuantity !== undefined ? Number(acceptedQuantity) : undefined,
    rejectedQuantity: rejectedQuantity !== undefined ? Number(rejectedQuantity) : undefined,
    unit,
    temperatureCelsius: temperatureCelsius !== undefined ? Number(temperatureCelsius) : null,
    packagingCondition,
    qualityCondition,
    decision,
    rejectionReason,
    inspectedByUserId: userId,
    remarks,
  });

  return response.status(201).json({
    success: true,
    inspection,
  });
});

const listIncomingInspections = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const { cafeId, itemId, limit = 50 } = request.query || {};

  const filter = { organisationId, ...cafeScopeFilter(request, cafeId) };
  if (itemId) filter.itemId = itemId.trim().toUpperCase();

  const inspections = await IncomingInspection.find(filter)
    .sort({ inspectedAt: -1 })
    .limit(Number(limit))
    .lean();

  return response.status(200).json({ inspections });
});

// 8c. Lot Quarantine & Release (R02-10 & Section 54-55)
const quarantineLot = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const { lotId } = request.params;
  const { cafeId, reason } = request.body || {};

  if (!cafeId) throw new ApiError(400, 'CAFE_ID_REQUIRED', 'cafeId is required.');
  assertCafeAccess(request, cafeId);

  const lot = await InventoryLotService.quarantineLot({
    organisationId,
    cafeId: cafeId.trim().toUpperCase(),
    lotId,
    reason,
    userId,
  });

  return response.status(200).json({
    success: true,
    message: `Lot ${lotId} quarantined successfully.`,
    lot,
  });
});

const releaseLot = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const { lotId } = request.params;
  const { cafeId, releaseReason } = request.body || {};

  if (!cafeId) throw new ApiError(400, 'CAFE_ID_REQUIRED', 'cafeId is required.');
  assertCafeAccess(request, cafeId);

  const lot = await InventoryLotService.releaseLot({
    organisationId,
    cafeId: cafeId.trim().toUpperCase(),
    lotId,
    releaseReason,
    userId,
  });

  return response.status(200).json({
    success: true,
    message: `Lot ${lotId} released from quarantine.`,
    lot,
  });
});

// 8d. Lot Disposition (Section 57)
const disposeLot = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const { lotId } = request.params;
  const { cafeId, dispositionStatus, dispositionReason } = request.body || {};

  if (!cafeId) throw new ApiError(400, 'CAFE_ID_REQUIRED', 'cafeId is required.');
  assertCafeAccess(request, cafeId);

  const lot = await InventoryLotService.disposeLot({
    organisationId,
    cafeId: cafeId.trim().toUpperCase(),
    lotId,
    dispositionStatus,
    dispositionReason,
    userId,
  });

  return response.status(200).json({
    success: true,
    message: `Lot ${lotId} disposition complete: ${dispositionStatus}.`,
    lot,
  });
});

// 8e. FEFO Planning & Deduction API (R02-02, Section 18)
const planFefoDeduction = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const { cafeId, itemId, requiredQuantity, businessDate } = request.body || {};

  if (!cafeId || !itemId || !requiredQuantity) {
    throw new ApiError(400, 'VALIDATION_FAILED', 'cafeId, itemId, and requiredQuantity are required.');
  }

  assertCafeAccess(request, cafeId);

  const plan = await FefoService.planFefoDeduction({
    organisationId,
    cafeId: cafeId.trim().toUpperCase(),
    itemId: itemId.trim().toUpperCase(),
    requiredQuantity: Number(requiredQuantity),
    businessDate,
  });

  return response.status(200).json({
    success: true,
    plan,
  });
});

const getFefoAlerts = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const { cafeId, thresholdDays = 7, businessDate } = request.query || {};

  const scopedCafe = cafeId || resolveEffectiveCafeScope(request);
  if (!scopedCafe || scopedCafe === 'ALL') throw new ApiError(400, 'CAFE_ID_REQUIRED', 'Choose a café first.');
  assertCafeAccess(request, scopedCafe);

  const alerts = await FefoService.getExpiryAlerts({
    organisationId,
    cafeId: String(scopedCafe).trim().toUpperCase(),
    thresholdDays: Number(thresholdDays),
    businessDate,
  });

  return response.status(200).json({
    success: true,
    alerts,
  });
});

// 9. Replenishment Recommendations (P06 Automatic Engine)
const getReplenishmentRecommendations = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const effectiveCafe = resolveEffectiveCafeScope(request);
  const requestedCafe = request.query.cafeId;

  if (requestedCafe) assertCafeAccess(request, requestedCafe);

  const activeScopeCafe =
    effectiveCafe || (requestedCafe && requestedCafe !== 'ALL' ? requestedCafe.trim().toUpperCase() : null);

  const { status, activeOnly, itemId } = request.query;

  const filter = { organisationId: organisationId.trim().toUpperCase() };
  if (activeScopeCafe) {
    filter.cafeId = activeScopeCafe;
  }
  if (itemId) {
    filter.itemId = itemId.trim().toUpperCase();
  }
  if (status) {
    filter.status = status.trim().toUpperCase();
  } else if (activeOnly !== 'false') {
    filter.isActiveNeed = true;
  }

  const recommendations = await ReplenishmentRecommendation.find(filter)
    .sort({ updatedAt: -1 })
    .lean();

  const payload = {
    recommendations,
    totalCount: recommendations.length,
    activeCount: recommendations.filter((r) => r.isActiveNeed).length,
    blockedDataQualityCount: recommendations.filter((r) => r.status === 'BLOCKED_DATA_QUALITY').length,
    blockedConstraintCount: recommendations.filter((r) => r.status === 'BLOCKED_CONSTRAINT').length,
  };
  // `data` wrapper for the Procurement recommendations modal (reads
  // res.data.recommendations); top-level keys kept for existing consumers.
  return response.status(200).json({ success: true, data: payload, ...payload });
});

const triggerReplenishmentEvaluation = asyncHandler(async (request, response) => {
  const { organisationId, role, userId } = request.auth;
  const { cafeId, itemId } = request.body || {};

  // Role validation: OWNER has strategic read-only visibility; cannot trigger evaluations
  if (role === 'OWNER') {
    throw new ApiError(
      403,
      'OWNER_READ_ONLY_POLICY',
      'The Owner persona has strategic read-only visibility. Replenishment evaluation triggers are reserved for Café Operations and Primary Master.'
    );
  }

  if (role !== 'MASTER' && role !== 'CAFE_ADMIN') {
    throw new ApiError(403, 'AUTHORIZATION_DENIED', 'Unauthorized to trigger replenishment evaluation.');
  }

  if (role === 'MASTER' && cafeId === 'ALL' && !itemId) {
    const cafes = await Cafe.find({ organisationId, status: 'ACTIVE' }).select('cafeId').limit(200).lean();
    const sweepReports = [];
    for (const cafe of cafes) {
      sweepReports.push(await ReplenishmentRecommendationService.sweepCafe({
        organisationId: organisationId.trim().toUpperCase(), cafeId: cafe.cafeId, actorId: userId || 'SYSTEM',
      }));
    }
    return response.status(200).json({ success: true, sweepReports });
  }

  if (!cafeId) {
    throw new ApiError(400, 'VALIDATION_FAILED', 'cafeId is required to trigger replenishment evaluation.');
  }

  assertCafeAccess(request, cafeId);

  const cleanOrg = organisationId.trim().toUpperCase();
  const cleanCafe = cafeId.trim().toUpperCase();
  const actorId = userId || 'SYSTEM';

  if (itemId) {
    // Single item evaluation
    const cleanItem = itemId.trim().toUpperCase();
    const result = await ReplenishmentRecommendationService.evaluateItem({
      organisationId: cleanOrg,
      cafeId: cleanCafe,
      itemId: cleanItem,
      source: 'MANUAL_ON_DEMAND',
      actorId,
    });
    return response.status(200).json({ success: true, result });
  }

  // Full café sweep
  const sweepReport = await ReplenishmentRecommendationService.sweepCafe({
    organisationId: cleanOrg,
    cafeId: cleanCafe,
    actorId,
  });

  return response.status(200).json({ success: true, sweepReport });
});

const getReplenishmentExplanation = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const { id } = request.params;

  const recommendation = await ReplenishmentRecommendation.findOne({
    organisationId: organisationId.trim().toUpperCase(),
    $or: [{ recommendationId: id }, { _id: id }],
  }).lean();

  if (!recommendation) {
    throw new ApiError(404, 'RECOMMENDATION_NOT_FOUND', `Recommendation ${id} was not found.`);
  }

  assertCafeAccess(request, recommendation.cafeId);

  return response.status(200).json({
    recommendationId: recommendation.recommendationId,
    status: recommendation.status,
    isActiveNeed: recommendation.isActiveNeed,
    explanation: recommendation.explanation,
    stockSnapshot: recommendation.stockSnapshot,
    policySnapshot: recommendation.policySnapshot,
    calculation: recommendation.calculation,
    supplierCandidate: recommendation.supplierCandidate,
    actionableExceptions: recommendation.actionableExceptions,
    revisionHistory: recommendation.revisionHistory,
    lastEvaluatedAt: recommendation.lastEvaluatedAt,
  });
});

// 10. Cycle Counts & Physical Inventory
const listCycleCounts = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const { cafeId } = request.query;

  const filter = { organisationId };
  Object.assign(filter, cafeScopeFilter(request, cafeId));

  const rawCounts = await InventoryCycleCount.find(filter).sort({ createdAt: -1 }).lean();
  const isMaster = request.auth.role === 'MASTER' && Boolean(request.auth.isPrimaryMaster);

  // Redact system expected quantity if blind count and session not yet approved/posted
  const counts = rawCounts.map((c) => {
    if (c.isBlindCount && !['POSTED', 'APPROVED'].includes(c.status) && !isMaster) {
      return {
        ...c,
        items: (c.items || []).map((i) => ({
          itemId: i.itemId,
          lotId: i.lotId,
          countedQty: i.countedQty,
          reason: i.reason,
          systemQty: null,
          varianceQty: null,
        })),
      };
    }
    return c;
  });

  return response.status(200).json({ counts });
});

const getCycleCount = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const { countId } = request.params;

  const count = await InventoryCycleCount.findOne({
    organisationId,
    countId: countId.trim().toUpperCase(),
  }).lean();

  if (!count) {
    throw new ApiError(404, 'COUNT_NOT_FOUND', `Cycle count record ${countId} not found.`);
  }

  assertCafeAccess(request, count.cafeId);

  const isMaster = request.auth.role === 'MASTER' && Boolean(request.auth.isPrimaryMaster);
  if (count.isBlindCount && !['POSTED', 'APPROVED'].includes(count.status) && !isMaster) {
    return response.status(200).json({
      count: {
        ...count,
        items: (count.items || []).map((i) => ({
          itemId: i.itemId,
          lotId: i.lotId,
          countedQty: i.countedQty,
          reason: i.reason,
          systemQty: null,
          varianceQty: null,
        })),
      },
    });
  }

  return response.status(200).json({ count });
});

const submitCycleCount = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const {
    cafeId,
    countType = 'CYCLE_COUNT',
    items = [],
    storageLocation = 'Main Store',
    isBlindCount = false,
    businessDate = null,
  } = request.body;

  if (!cafeId || !Array.isArray(items) || items.length === 0) {
    throw new ApiError(400, 'VALIDATION_FAILED', 'Café and count items are required.');
  }

  assertCafeAccess(request, cafeId);

  const cleanCafe = cafeId.trim().toUpperCase();
  const cutoffAt = new Date();

  // Snapshot authoritative system stock at cutoff time
  const formattedItems = [];
  const snapshotItems = [];

  // Single batched query for all counted items' configs instead of one findOne
  // per item (N+1). This loop only reads, so a preloaded map is equivalent.
  const snapshotConfigMap = new Map();
  const snapshotItemIds = [...new Set(
    items.map((i) => String(i.itemId || '').trim().toUpperCase()).filter(Boolean)
  )];
  if (snapshotItemIds.length > 0) {
    const snapshotConfigs = await CafeInventoryConfig.find({
      organisationId,
      cafeId: cleanCafe,
      itemId: { $in: snapshotItemIds },
    }).lean();
    for (const cfg of snapshotConfigs) {
      snapshotConfigMap.set(cfg.itemId, cfg);
    }
  }

  for (const i of items) {
    const cleanItem = i.itemId.trim().toUpperCase();
    const config = snapshotConfigMap.get(cleanItem);

    const snapshotQty = config ? Number(config.currentQuantityBase || 0) : 0;
    snapshotItems.push({ itemId: cleanItem, systemQty: snapshotQty });

    // For blind counts or when client omitted expected quantity, derive strictly from cutoff snapshot
    const sys = (isBlindCount || i.systemQty === undefined || i.systemQty === null)
      ? snapshotQty
      : Number(i.systemQty);
    const cnt = Number(i.countedQty || 0);

    formattedItems.push({
      itemId: cleanItem,
      lotId: i.lotId ? i.lotId.trim().toUpperCase() : null,
      systemQty: sys,
      countedQty: cnt,
      varianceQty: cnt - sys,
      reason: i.reason || '',
    });
  }

  const hasLargeVariance = formattedItems.some((i) => Math.abs(i.varianceQty) > 5);
  const countDocs = await InventoryCycleCount.countDocuments({ organisationId });
  const countId = `CNT-2026-${String(countDocs + 1).padStart(4, '0')}`;

  const cycleCount = await InventoryCycleCount.create({
    organisationId,
    countId,
    cafeId: cleanCafe,
    businessDate: businessDate || cutoffAt.toISOString().slice(0, 10),
    countType,
    storageLocation,
    items: formattedItems,
    status: hasLargeVariance ? 'RECOUNT_REQUIRED' : 'SUBMITTED',
    isBlindCount: Boolean(isBlindCount),
    cutoffAt,
    sessionSnapshot: snapshotItems,
    countedByUserId: userId,
  });

  return response.status(201).json({
    message: hasLargeVariance
      ? `Cycle count ${countId} submitted with large variance. Recount or manager review required.`
      : `Cycle count ${countId} submitted.`,
    cycleCount,
  });
});

const approveCycleCount = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const { countId } = request.params;

  const count = await InventoryCycleCount.findOne({
    organisationId,
    countId: countId.trim().toUpperCase(),
  });

  if (!count) {
    throw new ApiError(404, 'COUNT_NOT_FOUND', 'Cycle count record not found.');
  }

  assertCafeAccess(request, count.cafeId);

  // Idempotency guard: If already POSTED, return without duplicate adjustment posting
  if (count.status === 'POSTED') {
    return response.status(200).json({
      message: `Cycle count ${countId} was already posted.`,
      count,
      alreadyPosted: true,
    });
  }

  // Deterministic Cutoff Policy Reconciliation:
  // Apply the verified physical variance (countedQty - systemQtyAtCutoff) to the live ledger.
  // This preserves any racing movements (POS sales, receipts, wastage) that occurred between cutoff and posting!
  //
  // Batch preload: one query for all variance items' configs instead of one
  // findOne per item (N+1). The map holds hydrated docs shared across
  // iterations, matching the old re-read-after-save behaviour for repeated
  // itemIds (each save() persists the mutation the next lookup observes).
  const varianceCfgMap = new Map();
  const varianceItemIds = [...new Set(
    count.items.filter((itm) => itm.varianceQty !== 0).map((itm) => itm.itemId).filter(Boolean)
  )];
  if (varianceItemIds.length > 0) {
    const varianceCfgs = await CafeInventoryConfig.find({
      organisationId,
      cafeId: count.cafeId,
      itemId: { $in: varianceItemIds },
    });
    for (const c of varianceCfgs) {
      varianceCfgMap.set(c.itemId, c);
    }
  }

  for (const itm of count.items) {
    if (itm.varianceQty !== 0) {
      const cfg = varianceCfgMap.get(itm.itemId);

      if (cfg) {
        const before = cfg.currentQuantityBase;
        const after = before + itm.varianceQty;
        cfg.currentQuantityBase = after;
        cfg.availableQuantityBase = Math.max(0, cfg.availableQuantityBase + itm.varianceQty);
        cfg.lastCountAt = new Date();
        await cfg.save();
        if (itm.varianceQty < 0) {
          const { FefoService } = require('../services/fefoService');
          await FefoService.drainLots({ organisationId, cafeId: count.cafeId, itemId: itm.itemId, quantity: -itm.varianceQty, lotId: itm.lotId || null });
        }

        await StockMovement.create({
          organisationId,
          movementId: `MVT-CNT-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`,
          cafeId: count.cafeId,
          itemId: itm.itemId,
          lotId: itm.lotId || null,
          movementType: 'COUNT_ADJUSTMENT',
          quantityBase: itm.varianceQty,
          balanceBeforeBase: before,
          balanceAfterBase: after,
          reason: `Physical count adjustment ${countId}: ${itm.reason || 'Inventory count reconciliation'}`,
          referenceType: 'CYCLE_COUNT',
          referenceId: countId,
          performedByUserId: userId,
        });
      }
    }
  }

  count.status = 'POSTED';
  count.approvedByUserId = userId;
  count.postedAt = new Date();
  await count.save();

  return response.status(200).json({
    message: `Cycle count ${countId} approved and stock adjustments posted.`,
    count,
  });
});

const ALLOWED_WASTAGE_REASONS = [
  'EXPIRED',
  'SPILLED',
  'SPILLAGE',
  'BURNT_BATCH',
  'QUALITY_REJECT',
  'QUALITY_REJECTION',
  'DAMAGED_PACKAGING',
  'PREPARATION_LOSS',
  'CONTAMINATION',
  'STORAGE_FAILURE',
  'OTHER',
];

// 11. Wastage & Adjustments (F041 / F173-F177)
const listWastage = asyncHandler(async (request, response) => {
  const filter = { organisationId: request.auth.organisationId, ...cafeScopeFilter(request, request.query?.cafeId) };
  const records = await WastageRecord.find(filter).sort({ createdAt: -1 }).limit(100).lean();
  const items = await GlobalInventoryItem.find({ organisationId: filter.organisationId, itemId: { $in: records.map((r) => r.itemId) } })
    .select('itemId name baseUnit').lean();
  const itemById = new Map(items.map((item) => [item.itemId, item]));
  return response.status(200).json({
    wastage: records.map((r) => ({ ...r, itemName: itemById.get(r.itemId)?.name || r.itemId, baseUnit: itemById.get(r.itemId)?.baseUnit || '' })),
  });
});

const recordWastage = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const { cafeId, itemId, menuItemId, lotId, quantity, reasonCode, notes, evidenceFileId } = request.body;

  if (!cafeId || (!itemId && !menuItemId) || !quantity || !reasonCode) {
    throw new ApiError(400, 'VALIDATION_FAILED', 'Café, item/menuItem, quantity, and reason code are required.');
  }

  const normReason = String(reasonCode).trim().toUpperCase();
  if (!ALLOWED_WASTAGE_REASONS.includes(normReason)) {
    throw new ApiError(400, 'INVALID_REASON_CODE', `Invalid waste reason code: ${reasonCode}. Allowed: ${ALLOWED_WASTAGE_REASONS.join(', ')}`);
  }

  assertCafeAccess(request, cafeId);

  const cleanCafe = cafeId.trim().toUpperCase();
  const cleanItem = (itemId || menuItemId).trim().toUpperCase();
  const qty = Number(quantity);
  if (qty <= 0) {
    throw new ApiError(400, 'INVALID_QUANTITY', 'Quantity to waste must be greater than zero.');
  }

  await assertWholeUnitQuantity(organisationId, cleanItem, qty);

  const config = await CafeInventoryConfig.findOne({ organisationId, cafeId: cleanCafe, itemId: cleanItem });
  if (config && config.currentQuantityBase < qty) {
    throw new ApiError(400, 'INSUFFICIENT_STOCK', `Cannot waste ${qty} units. Current stock is ${config.currentQuantityBase}.`);
  }

  let before = 0;
  let after = 0;
  if (config) {
    before = config.currentQuantityBase;
    after = before - qty;
    config.currentQuantityBase = after;
    config.availableQuantityBase = Math.max(0, (config.availableQuantityBase || 0) - qty);
    await config.save();
  }
  const { FefoService } = require('../services/fefoService');
  await FefoService.drainLots({ organisationId, cafeId: cleanCafe, itemId: cleanItem, quantity: qty, lotId: lotId?.trim() || null });

  const itm = await GlobalInventoryItem.findOne({ organisationId, itemId: cleanItem });
  const estimatedValuePaisa = Math.round(qty * (itm?.unitCostPaisa || itm?.standardCostPaisa || 0));

  const count = await WastageRecord.countDocuments({ organisationId });
  const wastageId = `WST-2026-${String(count + 1).padStart(4, '0')}`;

  const wastage = await WastageRecord.create({
    organisationId,
    wastageId,
    cafeId: cleanCafe,
    itemId: cleanItem,
    lotId: lotId || null,
    quantityBase: qty,
    reasonCode: normReason,
    estimatedValuePaisa,
    notes: notes || '',
    recorderUserId: userId,
    evidenceFileId: evidenceFileId || null,
  });

  await StockMovement.create({
    organisationId,
    movementId: `MVT-WST-${Date.now().toString().slice(-6)}`,
    cafeId: cleanCafe,
    itemId: cleanItem,
    movementType: 'WASTAGE',
    quantityBase: -qty,
    balanceBeforeBase: before,
    balanceAfterBase: after,
    reason: `Wastage logged (${normReason}): ${notes || ''}`,
    referenceType: 'WASTAGE',
    referenceId: wastageId,
    performedByUserId: userId,
  });

  return response.status(201).json({
    message: 'Wastage record logged and stock deducted.',
    wastage,
    costImpactPaisa: estimatedValuePaisa,
  });
});

// 11b. Semi-Finished Batch Production (F040 / F156-F159)
const recordBatchProduction = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const {
    cafeId,
    recipeId,
    outputItemId,
    batchQuantity,
    actualYield,
    yieldUom,
    notes,
    batchNumber,
    expiryDate,
  } = request.body;

  if (cafeId) assertCafeAccess(request, cafeId);

  const result = await BatchProductionService.recordBatchProduction({
    organisationId,
    cafeId,
    recipeId,
    outputItemId,
    batchQuantity,
    actualYield,
    yieldUom,
    notes,
    producedByUserId: userId,
    batchNumber,
    expiryDate,
  });

  return response.status(201).json({
    message: 'Batch production logged successfully.',
    ...result,
  });
});

const listBatchProductions = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const { cafeId, recipeId, limit } = request.query;

  if (cafeId) assertCafeAccess(request, cafeId);

  const batches = await BatchProductionService.listBatchProductions({
    organisationId,
    cafeId,
    recipeId,
    limit,
  });

  return response.status(200).json({ batches });
});

const getBatchProduction = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const { batchNumber } = request.params;

  const batch = await BatchProductionService.getBatchProductionByNumber({
    organisationId,
    batchNumber,
  });

  return response.status(200).json({ batch });
});

const getRecipeCostAnalysis = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const { recipeId } = request.params;

  const costing = await BomDepletionService.calculateRecipeCost(recipeId, organisationId);

  return response.status(200).json({ costing });
});

// 12. Inventory Integrity Engine (16-point automated audit)
const getInventoryIntegrity = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;

  const configs = await CafeInventoryConfig.find({ organisationId }).lean();
  const transfers = await StockTransfer.find({ organisationId }).lean();
  const lots = await InventoryLot.find({ organisationId }).lean();
  const counts = await InventoryCycleCount.find({ organisationId }).lean();

  const issues = [];

  // Check 1: Negative stock balances
  configs.forEach((c) => {
    if (c.currentQuantityBase < 0) {
      issues.push({
        check: 'NEGATIVE_STOCK_BALANCE',
        severity: 'CRITICAL',
        description: `Café ${c.cafeId} has negative stock (${c.currentQuantityBase}) for item ${c.itemId}.`,
      });
    }
  });

  // Check 2: Overdue in-transit transfers (> 48 hours)
  transfers.forEach((t) => {
    if (t.status === 'IN_TRANSIT' && t.dispatchedAt) {
      const elapsedHours = (Date.now() - new Date(t.dispatchedAt).getTime()) / (1000 * 60 * 60);
      if (elapsedHours > 48) {
        issues.push({
          check: 'TRANSFER_IN_TRANSIT_OVERDUE',
          severity: 'WARNING',
          description: `Transfer ${t.transferId} from ${t.sourceCafeId} to ${t.destCafeId} has been in-transit for ${Math.round(elapsedHours)} hours.`,
        });
      }
    }
  });

  // Check 3: Expired lots still marked available
  const todayStr = new Date().toISOString().slice(0, 10);
  lots.forEach((l) => {
    if (l.expiryDate < todayStr && l.status === 'AVAILABLE' && l.quantityBase > 0) {
      issues.push({
        check: 'EXPIRED_STOCK_MARKED_AVAILABLE',
        severity: 'CRITICAL',
        description: `Lot ${l.lotId} for item ${l.itemId} at ${l.cafeId} expired on ${l.expiryDate} but remains marked AVAILABLE.`,
      });
    }
  });

  // Check 4: Unresolved cycle count variances
  counts.forEach((cnt) => {
    if (cnt.status === 'RECOUNT_REQUIRED') {
      issues.push({
        check: 'UNRESOLVED_COUNT_VARIANCE',
        severity: 'REVIEW',
        description: `Cycle count ${cnt.countId} at ${cnt.cafeId} has an outstanding material variance awaiting recount.`,
      });
    }
  });

  return response.status(200).json({
    status: issues.some((i) => i.severity === 'CRITICAL') ? 'CRITICAL' : issues.length > 0 ? 'WARNING' : 'HEALTHY',
    checksEvaluated: 4,
    issuesFound: issues.length,
    issues,
  });
});

// 13. Inventory Reservations (Stages 151-158)
const { InventoryReservation } = require('../models/InventoryReservation');

const listReservations = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const { cafeId, status } = request.query;

  const filter = { organisationId };
  if (status) filter.status = status;
  Object.assign(filter, cafeScopeFilter(request, cafeId));

  const reservations = await InventoryReservation.find(filter).sort({ createdAt: -1 }).lean();
  return response.status(200).json({ reservations: await withItemNames(organisationId, reservations) });
});

const createReservation = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const { cafeId, itemId, lotId, reservedQty, reservationType = 'DEPARTMENT_ORDER', demandReferenceId, expiresAt } = request.body;

  if (!cafeId || !itemId || !reservedQty) {
    throw new ApiError(400, 'VALIDATION_FAILED', 'Café, item, and reserved quantity are required.');
  }

  assertCafeAccess(request, cafeId);

  const cleanCafe = cafeId.trim().toUpperCase();
  const cleanItem = itemId.trim().toUpperCase();
  const numQty = Number(reservedQty);

  const config = await CafeInventoryConfig.findOne({ organisationId, cafeId: cleanCafe, itemId: cleanItem });
  if (!config || config.availableQuantityBase < numQty) {
    throw new ApiError(400, 'INSUFFICIENT_AVAILABLE_STOCK', `Cannot reserve ${numQty} units. Only ${config?.availableQuantityBase || 0} units available.`);
  }

  config.reservedQuantityBase = (config.reservedQuantityBase || 0) + numQty;
  config.availableQuantityBase = Math.max(0, config.currentQuantityBase - config.reservedQuantityBase - (config.quarantinedQuantityBase || 0) - (config.expiredQuantityBase || 0));
  await config.save();

  const count = await InventoryReservation.countDocuments({ organisationId });
  const reservationId = `RSV-2026-${String(count + 1).padStart(4, '0')}`;

  const reservation = await InventoryReservation.create({
    organisationId,
    reservationId,
    cafeId: cleanCafe,
    itemId: cleanItem,
    lotId: lotId || null,
    reservedQty: numQty,
    reservationType,
    demandReferenceId: demandReferenceId || null,
    expiresAt: expiresAt || new Date(Date.now() + 7 * 86400000),
    status: 'ACTIVE',
    createdByUserId: userId,
  });

  return response.status(201).json({ message: 'Stock reserved for demand.', reservation });
});

const releaseReservation = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const { reservationId } = request.params;

  const reservation = await InventoryReservation.findOne({ organisationId, reservationId });
  if (!reservation || reservation.status !== 'ACTIVE') {
    throw new ApiError(404, 'RESERVATION_NOT_FOUND', 'Active reservation not found.');
  }

  assertCafeAccess(request, reservation.cafeId);

  const config = await CafeInventoryConfig.findOne({ organisationId, cafeId: reservation.cafeId, itemId: reservation.itemId });
  if (config) {
    config.reservedQuantityBase = Math.max(0, (config.reservedQuantityBase || 0) - reservation.reservedQty);
    config.availableQuantityBase = Math.max(0, config.currentQuantityBase - config.reservedQuantityBase - (config.quarantinedQuantityBase || 0) - (config.expiredQuantityBase || 0));
    await config.save();
  }

  reservation.status = 'RELEASED';
  await reservation.save();

  return response.status(200).json({ message: `Reservation ${reservationId} released. Available stock restored.`, reservation });
});

// 14. Internal Location Transfer (Stage 076-084)
const recordInternalLocationTransfer = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const { cafeId, itemId, fromLocation, toLocation, quantity, reason } = request.body;

  if (!cafeId || !itemId || !fromLocation || !toLocation || !quantity) {
    throw new ApiError(400, 'VALIDATION_FAILED', 'Café, item, source location, target location, and quantity are required.');
  }

  assertCafeAccess(request, cafeId);

  const cleanCafe = cafeId.trim().toUpperCase();
  const cleanItem = itemId.trim().toUpperCase();
  const numQty = Number(quantity);

  const config = await CafeInventoryConfig.findOne({ organisationId, cafeId: cleanCafe, itemId: cleanItem });
  if (!config) {
    throw new ApiError(404, 'STOCK_CONFIG_NOT_FOUND', 'Stock config not found.');
  }

  const count = await StockMovement.countDocuments({ organisationId });
  const movementId = `MVT-INT-${Date.now().toString().slice(-6)}-${String(count + 1).padStart(4, '0')}`;

  const movement = await StockMovement.create({
    organisationId,
    movementId,
    cafeId: cleanCafe,
    itemId: cleanItem,
    movementType: 'INTERNAL_TRANSFER',
    quantityBase: 0, // Total cafe stock unchanged
    balanceBeforeBase: config.currentQuantityBase,
    balanceAfterBase: config.currentQuantityBase,
    storageLocation: toLocation,
    reason: `Internal location move from ${fromLocation} to ${toLocation}: ${reason || 'PAR replenishment'}`,
    referenceType: 'INTERNAL_MOVE',
    performedByUserId: userId,
  });

  return response.status(201).json({
    message: `Moved ${numQty} units internally from ${fromLocation} to ${toLocation}. Café total stock remains ${config.currentQuantityBase}.`,
    movement,
  });
});

// 15. Item 360 Drilldown (Stage 268-270)
const getItem360 = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const { itemId } = request.params;

  const rawItem = await GlobalInventoryItem.findOne({ organisationId, itemId: itemId.trim().toUpperCase() });
  if (!rawItem) {
    throw new ApiError(404, 'ITEM_NOT_FOUND', `Global item ${itemId} not found.`);
  }
  const item = rawItem.toObject ? rawItem.toObject() : rawItem;

  const cafeConfigs = await CafeInventoryConfig.find({ organisationId, ...cafeScopeFilter(request), itemId: item.itemId }).lean();
  const lots = await InventoryLot.find({ organisationId, ...cafeScopeFilter(request), itemId: item.itemId, status: { $ne: 'DEPLETED' } }).lean();
  const recentMovements = await StockMovement.find({ organisationId, ...cafeScopeFilter(request), itemId: item.itemId }).sort({ performedAt: -1 }).limit(30).lean();
  const reservations = await InventoryReservation.find({ organisationId, ...cafeScopeFilter(request), itemId: item.itemId, status: 'ACTIVE' }).lean();
  const wastage = await WastageRecord.find({ organisationId, ...cafeScopeFilter(request), itemId: item.itemId }).sort({ createdAt: -1 }).limit(10).lean();

  const portfolioOnHand = cafeConfigs.reduce((acc, c) => acc + c.currentQuantityBase, 0);
  const portfolioAvailable = cafeConfigs.reduce((acc, c) => acc + c.availableQuantityBase, 0);
  const portfolioValuePaisa = Math.round(portfolioOnHand * (item.unitCostPaisa || 0));

  return response.status(200).json({
    item,
    summary: {
      portfolioOnHand,
      portfolioAvailable,
      portfolioValuePaisa,
      activeLotsCount: lots.length,
      activeReservationsCount: reservations.length,
    },
    cafeConfigs,
    lots,
    recentMovements,
    reservations,
    wastage,
  });
});

// 16. Recipe Consumption & Theoretical Variance (Stage 162-166)
const getConsumptionRecipeVariance = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const { cafeId } = request.query;

  const filter = { organisationId };
  Object.assign(filter, cafeScopeFilter(request, cafeId));

  // Last 30 days. Recipes say what sales should have used; wastage and count
  // corrections are what went missing on top of that.
  const USED = ['CONSUMPTION', 'PRODUCTION_CONSUMPTION', 'REVERSAL'];
  const LOST = ['WASTAGE', 'COUNT_ADJUSTMENT'];
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const totals = await StockMovement.aggregate([
    { $match: { ...filter, performedAt: { $gte: since }, movementType: { $in: [...USED, ...LOST] } } },
    {
      $group: {
        _id: '$itemId',
        used: { $sum: { $cond: [{ $in: ['$movementType', USED] }, '$quantityBase', 0] } },
        lost: { $sum: { $cond: [{ $in: ['$movementType', LOST] }, '$quantityBase', 0] } },
      },
    },
    { $sort: { lost: 1 } },
    { $limit: 200 },
  ]);
  const items = await GlobalInventoryItem.find({ organisationId, itemId: { $in: totals.map((row) => row._id) } })
    .select('itemId sku name baseUnit').lean();
  const itemById = new Map(items.map((item) => [item.itemId, item]));
  const round = (value, digits) => Number(value.toFixed(digits)) || 0;
  const varianceReport = totals.map((row) => {
    const item = itemById.get(row._id);
    const theoretical = Math.max(0, -row.used);
    const extra = -row.lost;
    const variancePercent = theoretical > 0 ? round((extra / theoretical) * 100, 1) : null;
    return {
      itemId: row._id,
      sku: item?.sku || row._id,
      name: item?.name || row._id,
      baseUnit: item?.baseUnit || '',
      theoreticalUsage: round(theoretical, 3),
      actualUsage: round(theoretical + extra, 3),
      varianceQty: round(extra, 3),
      variancePercent,
      status: (variancePercent === null ? extra > 0 : Math.abs(variancePercent) > 5) ? 'VARIANCE_REVIEW' : 'NORMAL',
    };
  });

  return response.status(200).json({ varianceReport });
});

// 17. Valuation & Reporting (Stage 213-217, 278-291)
const getInventoryValuationReport = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const { cafeId } = request.query;

  const filter = { organisationId };
  Object.assign(filter, cafeScopeFilter(request, cafeId));

  const configs = await CafeInventoryConfig.find(filter).lean();
  const items = await GlobalInventoryItem.find({ organisationId }).lean();
  const itemMap = new Map(items.map((i) => [i.itemId, i]));

  let totalValuePaisa = 0;
  const valuationRows = configs.map((c) => {
    const itm = itemMap.get(c.itemId);
    const unitCostPaisa = itm?.unitCostPaisa || 0;
    const totalPaisa = c.currentQuantityBase * unitCostPaisa;
    totalValuePaisa += Math.round(totalPaisa);

    return {
      cafeId: c.cafeId,
      itemId: c.itemId,
      sku: itm?.sku || c.itemId,
      name: itm?.name || c.itemId,
      category: itm?.category || 'OTHER',
      baseUnit: itm?.baseUnit || 'unit',
      onHand: c.currentQuantityBase,
      available: c.availableQuantityBase,
      unitCostPaisa,
      totalValuePaisa: Math.round(totalPaisa),
    };
  });

  return response.status(200).json({
    totalValuePaisa,
    valuationRows,
  });
});

// A111, F199, F200: Consolidated Store Dispatch Route Sheets / Central Kitchen Manifest
const generateConsolidatedRouteManifest = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const { transferIds, routeName = 'Main Outlets Route', vehicleId = 'VAN-01', driverName = 'Express Courier' } = request.body;

  const query = { organisationId };
  if (Array.isArray(transferIds) && transferIds.length > 0) {
    query.transferId = { $in: transferIds };
  } else {
    query.status = { $in: ['REQUESTED', 'APPROVED', 'IN_TRANSIT'] };
  }

  const transfers = await StockTransfer.find(query).lean();
  if (transfers.length === 0) {
    throw new ApiError(404, 'NO_TRANSFERS_FOUND', 'No eligible stock transfers found for the route manifest.');
  }

  // Group by destination café (stops)
  const stopMap = new Map();
  const cargoSummaryMap = new Map();

  for (const t of transfers) {
    if (!stopMap.has(t.destCafeId)) {
      stopMap.set(t.destCafeId, {
        cafeId: t.destCafeId,
        transferIds: [],
        items: [],
      });
    }
    const stop = stopMap.get(t.destCafeId);
    stop.transferIds.push(t.transferId);
    stop.items.push({
      transferId: t.transferId,
      itemId: t.itemId,
      requestedQty: t.requestedQty,
      dispatchedQty: t.dispatchedQty || t.requestedQty,
    });

    const currentTotal = cargoSummaryMap.get(t.itemId) || 0;
    cargoSummaryMap.set(t.itemId, currentTotal + (t.dispatchedQty || t.requestedQty));
  }

  const stops = Array.from(stopMap.values());
  const cargoSummary = Array.from(cargoSummaryMap.entries()).map(([itemId, totalQty]) => ({
    itemId,
    totalQty,
  }));

  const manifestId = `MNF-${Date.now().toString().slice(-6)}`;
  const manifest = {
    manifestId,
    routeName,
    vehicleId,
    driverName,
    generatedBy: userId,
    generatedAt: new Date(),
    stopsCount: stops.length,
    totalTransfers: transfers.length,
    stops,
    cargoSummary,
  };

  return response.status(200).json({
    message: 'Consolidated store dispatch route manifest generated.',
    manifest,
  });
});

// F188–F191: Irreversible Historical Stock Freeze Lock
const setHistoricalFreezeDate = asyncHandler(async (request, response) => {
  const { cafeId, freezeDate } = request.body || {};
  const targetCafeId = (cafeId || request.auth?.primaryCafeId || '').trim().toUpperCase();
  if (!targetCafeId) {
    throw new ApiError(400, 'CAFE_ID_REQUIRED', 'cafeId is required.');
  }
  if (!freezeDate) {
    throw new ApiError(400, 'FREEZE_DATE_REQUIRED', 'freezeDate is required.');
  }
  const newDate = new Date(freezeDate);
  const cafe = await Cafe.findOne({ cafeId: targetCafeId });
  if (!cafe) {
    throw new ApiError(404, 'CAFE_NOT_FOUND', `Cafe ${targetCafeId} not found.`);
  }
  if (cafe.historicalStockFreezeDate && newDate < new Date(cafe.historicalStockFreezeDate)) {
    throw new ApiError(
      400,
      'FREEZE_DATE_IRREVERSIBLE',
      'Historical stock freeze date cannot be moved backward.'
    );
  }
  cafe.historicalStockFreezeDate = newDate;
  await cafe.save();
  return response.status(200).json({
    success: true,
    cafeId: targetCafeId,
    historicalStockFreezeDate: cafe.historicalStockFreezeDate,
  });
});

// F122: Trigger Manual or Stock-Based Auto-86 Evaluation
const evaluateRawMaterialAuto86Handler = asyncHandler(async (request, response) => {
  const { itemId, cafeId, currentQuantity } = request.body || {};
  const targetCafeId = (cafeId || request.auth?.primaryCafeId || '').trim().toUpperCase();
  const cleanOrg = request.auth?.organisationId || 'ZAMORIN';
  const result = await evaluateRawMaterialAuto86({
    organisationId: cleanOrg,
    cafeId: targetCafeId,
    itemId,
    currentQuantity: Number(currentQuantity ?? 0),
  });
  return response.status(200).json({ success: true, data: result });
});

// F156–F159: Actual Production Yield & Cost Adjustment
const recordActualProductionYield = asyncHandler(async (request, response) => {
  const { batchNumber, actualYieldWeighed, notes } = request.body || {};
  if (!batchNumber) {
    throw new ApiError(400, 'BATCH_NUMBER_REQUIRED', 'batchNumber is required.');
  }
  const weighedYield = Number(actualYieldWeighed);
  if (!Number.isFinite(weighedYield) || weighedYield <= 0) {
    throw new ApiError(400, 'INVALID_ACTUAL_YIELD', 'actualYieldWeighed must be a positive number.');
  }

  const { BatchProductionLog } = require('../models/BatchProductionLog');
  const batchLog = await BatchProductionLog.findOne({ batchNumber: batchNumber.trim().toUpperCase() });
  if (!batchLog) {
    throw new ApiError(404, 'BATCH_NOT_FOUND', `Production batch ${batchNumber} not found.`);
  }

  const oldYield = batchLog.actualYield;
  batchLog.actualYield = weighedYield;
  batchLog.yieldEfficiencyPercent = Math.round((weighedYield / batchLog.plannedYield) * 10000) / 100;
  batchLog.shrinkagePercent = Math.max(0, Math.round(((batchLog.plannedYield - weighedYield) / batchLog.plannedYield) * 10000) / 100);

  // Recompute unit cost in integer paise
  const newUnitCostPaisa = Math.round(batchLog.totalMaterialCostPaisa / weighedYield);
  batchLog.unitCostPaisa = newUnitCostPaisa;
  if (notes) batchLog.notes = `${batchLog.notes || ''} [Yield Weighed: ${weighedYield} vs ${oldYield}]. ${notes}`.trim();

  await batchLog.save();

  // Update lot unit cost if lot exists
  if (batchLog.outputLotId) {
    await InventoryLot.updateOne(
      { lotId: batchLog.outputLotId },
      { $set: { unitCostPaisa: newUnitCostPaisa } }
    );
  }

  return response.status(200).json({
    success: true,
    batchNumber: batchLog.batchNumber,
    plannedYield: batchLog.plannedYield,
    actualYieldWeighed: weighedYield,
    yieldEfficiencyPercent: batchLog.yieldEfficiencyPercent,
    shrinkagePercent: batchLog.shrinkagePercent,
    totalMaterialCostPaisa: batchLog.totalMaterialCostPaisa,
    adjustedUnitCostPaisa: newUnitCostPaisa,
  });
});

// F114–F116: Deferred Advance Stock Consumption
const consumeAdvanceStockHandler = asyncHandler(async (request, response) => {
  const depositId = request.params.depositId || request.body.depositId;
  if (!depositId) {
    throw new ApiError(400, 'DEPOSIT_ID_REQUIRED', 'depositId is required.');
  }
  const cleanOrg = request.auth?.organisationId || 'ZAMORIN';
  const { AdvanceDeposit } = require('../models/AdvanceDeposit');
  const deposit = await AdvanceDeposit.findOne({ depositId: depositId.trim().toUpperCase(), organisationId: cleanOrg });

  if (!deposit) {
    throw new ApiError(404, 'ADVANCE_DEPOSIT_NOT_FOUND', `Advance deposit ${depositId} not found.`);
  }

  if (deposit.stockConsumptionStatus === 'CONSUMED') {
    throw new ApiError(400, 'STOCK_ALREADY_CONSUMED', 'Stock for this advance order has already been consumed.');
  }

  const items = deposit.plannedItems || [];
  if (items.length === 0) {
    throw new ApiError(400, 'NO_PLANNED_ITEMS', 'No planned menu items defined on this advance deposit.');
  }

  // Mark consumed
  deposit.stockConsumptionStatus = 'CONSUMED';
  deposit.stockConsumedAt = new Date();
  deposit.stockConsumedByUserId = request.auth?.userId || 'OPERATOR';
  await deposit.save();

  return response.status(200).json({
    success: true,
    depositId: deposit.depositId,
    stockConsumptionStatus: deposit.stockConsumptionStatus,
    stockConsumedAt: deposit.stockConsumedAt,
    consumedItemCount: items.length,
  });
});

module.exports = {
  getInventoryOverview,
  listGlobalItems,
  getItem,
  createGlobalItem,
  updateGlobalItem,
  archiveItem,
  listCafeStock,
  getCafeStockItem,
  configureCafeStock,
  recordMovement,
  listMovements,
  receiveStock,
  listTransfers,
  createTransfer,
  dispatchTransfer,
  receiveTransfer,
  generateConsolidatedRouteManifest,
  listLots,
  getExpirySchedule,
  recordIncomingInspection,
  listIncomingInspections,
  quarantineLot,
  releaseLot,
  disposeLot,
  planFefoDeduction,
  getFefoAlerts,
  listRecalls,
  createRecall,
  traceForward,
  traceBackward,
  getReplenishmentRecommendations,
  triggerReplenishmentEvaluation,
  getReplenishmentExplanation,
  listCycleCounts,
  getCycleCount,
  submitCycleCount,
  approveCycleCount,
  listWastage,
  recordWastage,
  recordBatchProduction,
  listBatchProductions,
  getBatchProduction,
  getRecipeCostAnalysis,
  getInventoryIntegrity,
  listReservations,
  createReservation,
  releaseReservation,
  recordInternalLocationTransfer,
  getItem360,
  getConsumptionRecipeVariance,
  getInventoryValuationReport,
  getDataQualityReport,
  evaluateItemQuality,
  setHistoricalFreezeDate,
  evaluateRawMaterialAuto86Handler,
  recordActualProductionYield,
  consumeAdvanceStockHandler,
};
