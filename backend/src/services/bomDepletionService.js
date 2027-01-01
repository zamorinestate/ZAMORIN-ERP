'use strict';

/**
 * BOM RECIPE DEPLETION SERVICE (SCREEN 013 / SCREEN 011 / PRIMARY MASTER PROGRAMME STAGE 07)
 *
 * Implements Bill of Materials (BOM) multi-level recipe explosion and FEFO inventory lot depletion:
 *  - Automatic recipe ingredient resolution for MenuItem sales or kitchen batches
 *  - Yield loss compensation: requiredQuantity / (1 - lossFactorPercent / 100)
 *  - Nested sub-recipe recursion with cycle protection (max depth: 5)
 *  - Atomic FEFO (First-Expired, First-Out) lot consumption via FefoService
 *  - Comprehensive consumed lot snapshots: { lotId, quantityConsumed, movementId, sourceTransaction }
 */

const { MenuItem } = require('../models/MenuItem');
const { Recipe } = require('../models/Recipe');
const { FefoService } = require('./fefoService');
const { StockMovement } = require('../models/StockMovement');
const mongoose = require('mongoose');
const { ApiError } = require('../utils/ApiError');
const { GlobalInventoryItem } = require('../models/GlobalInventoryItem');
const { convertQuantity } = require('../utils/uom');

function normalizeId(value) {
  return typeof value === 'string' ? value.trim().toUpperCase() : '';
}

/** Stock unit of each item, keyed by item ID. Read once per sale. */
async function loadStockUnits(organisationId, itemIds) {
  if (mongoose.connection?.readyState !== 1 || itemIds.length === 0) return new Map();
  const items = await GlobalInventoryItem.find({ organisationId, itemId: { $in: itemIds } })
    .select('itemId baseUnit')
    .lean();
  return new Map(items.map((item) => [item.itemId, item.baseUnit]));
}

class BomDepletionService {
  /**
   * Recursively explodes a recipe into atomic inventory ingredients with yield loss adjustments.
   * orderQuantity counts whole batches, or portions when `portions` is set.
   */
  static async explodeRecipe(recipeId, organisationId, orderQuantity = 1, currentDepth = 0, visitedRecipeIds = new Set(), { portions = false } = {}) {
    if (currentDepth > 5) {
      throw new ApiError(400, 'MAX_RECIPE_DEPTH_EXCEEDED', `Recipe hierarchy exceeded maximum recursion depth of 5 at recipe ${recipeId}.`);
    }

    const normRecipeId = normalizeId(recipeId);
    if (visitedRecipeIds.has(normRecipeId)) {
      throw new ApiError(400, 'RECIPE_CYCLE_DETECTED', `Circular dependency detected in recipe BOM: ${normRecipeId}.`);
    }
    visitedRecipeIds.add(normRecipeId);

    const recipe = await Recipe.findOne({
      recipeId: normRecipeId,
      organisationId,
      status: { $in: ['APPROVED', 'EFFECTIVE'] },
    }).lean();

    if (!recipe) {
      return [];
    }

    const explodedIngredients = [];
    // Ingredient amounts are for the whole batch, and one batch makes batchYield portions.
    const batches = portions ? orderQuantity / (Number(recipe.batchYield) > 0 ? Number(recipe.batchYield) : 1) : orderQuantity;

    for (const ing of recipe.ingredients || []) {
      const baseQty = (Number(ing.quantity) || 0) * batches;
      const lossFactor = Math.min(99, Math.max(0, Number(ing.lossFactorPercent) || 0));
      const adjustedQty = lossFactor > 0 ? baseQty / (1 - lossFactor / 100) : baseQty;

      if (ing.subRecipeId) {
        // Recursive sub-recipe explosion
        const subIngredients = await this.explodeRecipe(
          ing.subRecipeId,
          organisationId,
          adjustedQty,
          currentDepth + 1,
          new Set(visitedRecipeIds),
          { portions: true }
        );
        explodedIngredients.push(...subIngredients);
      } else if (ing.inventoryItemId) {
        explodedIngredients.push({
          inventoryItemId: normalizeId(ing.inventoryItemId),
          ingredientName: ing.ingredientName,
          uom: ing.uom || 'UNIT',
          quantityRequired: Number(adjustedQty.toFixed(6)),
          lossFactorPercent: lossFactor,
        });
      }
    }

    return explodedIngredients;
  }

  /**
   * Depletes inventory lots via FEFO for all items in a POS order or kitchen batch based on BOM formulas.
   */
  static async depleteOrderBOM({
    organisationId,
    cafeId,
    lineItems = [],
    billId = '',
    serviceMode = 'QUICK_SALE',
    referenceType = 'POS_SALE',
    userId = 'SYSTEM',
    businessDate = null,
    session = null,
  } = {}) {
    if (!organisationId || !cafeId) {
      throw new ApiError(400, 'MISSING_ORG_OR_CAFE', 'organisationId and cafeId are required for BOM depletion.');
    }

    // REC-04A: Exactly-once guard. If a CONSUMPTION StockMovement with this billId
    // already exists (idempotent replay / concurrent retry), skip depletion entirely.
    const normBillId = normalizeId(billId);
    if (normBillId && (mongoose.connection?.readyState === 1 || StockMovement.findOne?.mock)) {
      try {
        // Scoped by organisationId: billIds (BILL-<date>-<seq>) are NOT globally
        // unique across tenants, so an unscoped match could wrongly skip depletion.
        let existingQuery = StockMovement.findOne({
          organisationId: normalizeId(organisationId),
          referenceId: normBillId,
          referenceType: 'POS_SALE',
          movementType: 'CONSUMPTION',
        }).select('_id movementId');
        if (session) existingQuery = existingQuery.session(session);
        const existing = await existingQuery.lean();
        if (existing) {
          return {
            success: true,
            alreadyDepleted: true,
            processedItemsCount: 0,
            consumedLots: [],
            existingMovementId: existing.movementId || null,
          };
        }
      } catch {
        // DB check failed — proceed with depletion attempt rather than erroring
      }
    }

    if (!Array.isArray(lineItems) || lineItems.length === 0) {
      return { success: true, processedItemsCount: 0, consumedLots: [] };
    }

    const normOrgId = normalizeId(organisationId);
    const normCafeId = normalizeId(cafeId);

    // Everything the sale uses up, before converting to stock units
    const requirements = [];
    const need = (itemId, ingredientName, uom, quantity) => {
      if (itemId && quantity) requirements.push({ itemId, ingredientName, uom, quantity });
    };

    // A combo uses up the items chosen in it
    const soldItems = lineItems.flatMap((item) => [
      item,
      ...(item.comboSnapshot?.selections || []).map((choice) => ({ menuItemId: choice.menuItemId, quantity: item.quantity })),
    ]);

    for (const item of soldItems) {
      const menuItemId = normalizeId(item.menuItemId);
      const quantity = Number(item.quantity) > 0 ? Number(item.quantity) : 1;
      const portionSize = Number(item.variantSnapshot?.recipeMultiplier) || 1;

      // Find menu item to inspect linked recipe
      let itemQuery = MenuItem.findOne({
        menuItemId,
        organisationId: normOrgId,
      });
      if (session) itemQuery = itemQuery.session(session);
      const menuItem = await itemQuery.lean();

      if (menuItem && menuItem.primaryRecipeId) {
        const ingredients = await this.explodeRecipe(menuItem.primaryRecipeId, normOrgId, quantity * portionSize, 0, new Set(), { portions: true });
        for (const ing of ingredients) {
          need(ing.inventoryItemId, ing.ingredientName, ing.uom, ing.quantityRequired);
        }
      } else if (
        menuItem &&
        (menuItem.autoDeductInventory || menuItem.linkedInventoryItemId || menuItem.inventoryItemId)
      ) {
        // Direct non-recipe auto-deduct item (F042). Counted in the item's own stock unit.
        const mult = Math.max(0.001, Number(menuItem.recipeDeductionBaseQuantity) || 1);
        need(
          normalizeId(menuItem.inventoryItemId || menuItem.linkedInventoryItemId),
          menuItem.name,
          null,
          quantity * portionSize * mult
        );
      }

      // Check ServiceModeBOM packaging items for applicable service mode
      if (serviceMode) {
        try {
          const ServiceModeBOM = mongoose.models.ServiceModeBOM || require('../models/ServiceModeBOM').ServiceModeBOM;
          let smQuery = ServiceModeBOM.findOne({
            organisationId: normOrgId,
            menuItemId,
            serviceMode: String(serviceMode).toUpperCase(),
          });
          if (session) smQuery = smQuery.session(session);
          const smDoc = await smQuery.lean();
          for (const pkg of smDoc?.packagingItems || []) {
            need(normalizeId(pkg.inventoryItemId), pkg.itemName || 'Packaging', pkg.uom, (Number(pkg.quantity) || 1) * quantity);
          }
        } catch (_) {}
      }

      // Add-ons and swaps chosen on the line
      const chosen = Array.isArray(item.modifierSnapshot) && item.modifierSnapshot.length
        ? item.modifierSnapshot
        : (Array.isArray(item.modifiers?.options) ? item.modifiers.options : []);
      const deltas = chosen.length
        ? chosen.flatMap((option) => option.recipeDeltas || [])
        : (Array.isArray(item.modifiers?.recipeDeltas) ? item.modifiers.recipeDeltas : []);
      for (const delta of deltas) {
        need(normalizeId(delta.inventoryItemId), delta.ingredientName || 'Modifier Ingredient', delta.uom, (Number(delta.quantityDelta) || 0) * quantity);
      }
    }

    // Add up per item, in the unit the item is stocked in (a recipe in grams, stock in kilograms)
    const stockUnits = await loadStockUnits(normOrgId, [...new Set(requirements.map((r) => r.itemId))]);
    const aggregatedRequirements = new Map();
    for (const req of requirements) {
      const stockUnit = stockUnits.get(req.itemId) || req.uom || 'UNIT';
      const current = aggregatedRequirements.get(req.itemId) || {
        itemId: req.itemId,
        ingredientName: req.ingredientName,
        uom: stockUnit,
        totalQuantityRequired: 0,
      };
      current.totalQuantityRequired += req.uom ? convertQuantity(req.quantity, req.uom, stockUnit) : req.quantity;
      aggregatedRequirements.set(req.itemId, current);
    }
    for (const [itemId, req] of aggregatedRequirements) {
      req.totalQuantityRequired = Number(req.totalQuantityRequired.toFixed(6));
      if (req.totalQuantityRequired <= 0) aggregatedRequirements.delete(itemId);
    }

    // Execute atomic FEFO lot deductions for each aggregated requirement
    const allConsumedLots = [];
    const executionDeductions = [];

    for (const [itemId, req] of aggregatedRequirements.entries()) {
      try {
        const fefoResult = await FefoService.executeFefoDeduction({
          organisationId: normOrgId,
          cafeId: normCafeId,
          itemId,
          requiredQuantity: req.totalQuantityRequired,
          businessDate,
          billId,
          referenceId: billId,
          referenceType,
          userId,
          session,
          allowShortage: true,
        });

        if (Array.isArray(fefoResult.allocatedLots)) {
          allConsumedLots.push(...fefoResult.allocatedLots);
        }
        executionDeductions.push({
          itemId,
          ingredientName: req.ingredientName,
          quantityRequired: req.totalQuantityRequired,
          deductions: fefoResult.deductions,
          ...(fefoResult.shortage ? { shortage: fefoResult.shortage } : {}),
          status: 'SUCCESS',
        });
      } catch (fefoErr) {
        executionDeductions.push({
          itemId,
          ingredientName: req.ingredientName,
          quantityRequired: req.totalQuantityRequired,
          error: fefoErr.message,
          code: fefoErr.code || 'FEFO_DEDUCTION_FAILED',
          status: 'FAILED',
        });
      }
    }

    return {
      success: true,
      processedItemsCount: lineItems.length,
      ingredientsCount: aggregatedRequirements.size,
      allDeductionsSucceeded: executionDeductions.every((d) => d.status === 'SUCCESS'),
      deductions: executionDeductions,
      consumedLots: allConsumedLots,
    };
  }

  /**
   * Reverses inventory depletion for a voided or refunded bill.
   * Restores lot stock quantities and creates compensating RETURN movements.
   */
  static async reverseOrderBOM({
    organisationId,
    cafeId,
    billId,
    userId = 'SYSTEM',
    businessDate = null,
    reason = 'VOID_OR_REFUND',
    session = null,
  } = {}) {
    const normOrgId = normalizeId(organisationId);
    const normCafeId = normalizeId(cafeId);
    const normBillId = normalizeId(billId);

    if (!normOrgId || !normBillId) {
      return { success: true, reversedCount: 0 };
    }

    // Check if already reversed (org-scoped: billIds are not globally unique)
    let checkQuery = StockMovement.findOne({
      organisationId: normOrgId,
      referenceId: normBillId,
      referenceType: 'POS_SALE',
      movementType: 'REVERSAL',
    });
    if (session) checkQuery = checkQuery.session(session);
    const alreadyReversed = await checkQuery.lean();
    if (alreadyReversed) {
      return { success: true, alreadyReversed: true, reversedCount: 0 };
    }

    // Find all CONSUMPTION movements for this bill (org-scoped)
    let movementsQuery = StockMovement.find({
      organisationId: normOrgId,
      referenceId: normBillId,
      referenceType: 'POS_SALE',
      movementType: 'CONSUMPTION',
    });
    if (session) movementsQuery = movementsQuery.session(session);
    const consumptionMovements = await movementsQuery;

    if (!consumptionMovements || consumptionMovements.length === 0) {
      return { success: true, reversedCount: 0 };
    }

    const { InventoryLot } = require('../models/InventoryLot');
    const { SequenceCounter } = require('../models/SequenceCounter');
    let reversedCount = 0;

    for (const mov of consumptionMovements) {
      const returnQty = Math.abs(mov.quantityBase || mov.quantity || 0);
      if (returnQty <= 0) continue;

      let returnMovId = `MOV-RET-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;
      try {
        returnMovId = await SequenceCounter.generateId({
          organisationId: normOrgId,
          sequenceKey: 'STOCK_MOV',
          prefix: 'MOV',
          minimumDigits: 6,
        });
      } catch (_) {}

      // Restore lot stock quantity if lotId is present
      if (mov.lotId) {
        let lotQuery = InventoryLot.findOne({ lotId: mov.lotId });
        if (session) lotQuery = lotQuery.session(session);
        const lot = await lotQuery;
        if (lot) {
          lot.quantityBase = (lot.quantityBase || 0) + returnQty;
          lot.remainingQuantity = (lot.remainingQuantity || 0) + returnQty;
          if (lot.status === 'DEPLETED' && lot.quantityBase > 0) {
            lot.status = 'AVAILABLE';
          }
          await lot.save(session ? { session } : {});
        }
      }

      await FefoService.changeOnHand({
        organisationId: normOrgId,
        cafeId: normCafeId || mov.cafeId,
        itemId: mov.itemId,
        delta: returnQty,
        session,
      });

      const returnMovement = new StockMovement({
        movementId: returnMovId,
        organisationId: normOrgId,
        cafeId: normCafeId || mov.cafeId,
        itemId: mov.itemId,
        lotId: mov.lotId || null,
        movementType: 'REVERSAL',
        direction: 'IN',
        quantityBase: returnQty,
        balanceBeforeBase: 0,
        balanceAfterBase: returnQty,
        uom: mov.uom || 'UNIT',
        referenceId: normBillId,
        referenceType: 'POS_SALE',
        reason: reason || 'POS_VOID_OR_REFUND',
        performedByUserId: userId || 'SYSTEM',
        createdAt: new Date(),
      });

      await returnMovement.save(session ? { session } : {});
      reversedCount++;
    }

    return {
      success: true,
      reversedCount,
    };
  }

  /**
   * Export all recipes in a tabular workbook structure (Benchmark A101)
   */
  static async exportRecipeWorkbook({ organisationId }) {
    const recipes = await Recipe.find({ organisationId }).lean();
    const rows = [];

    for (const r of recipes) {
      if (!r.ingredients || r.ingredients.length === 0) {
        rows.push({
          recipeId: r.recipeId,
          recipeName: r.name,
          version: r.version,
          status: r.status,
          ingredientName: '',
          inventoryItemId: '',
          quantity: 0,
          uom: '',
          lossFactorPercent: 0,
        });
      } else {
        for (const ing of r.ingredients) {
          rows.push({
            recipeId: r.recipeId,
            recipeName: r.name,
            version: r.version,
            status: r.status,
            ingredientName: ing.ingredientName,
            inventoryItemId: ing.inventoryItemId || ing.subRecipeId || '',
            quantity: ing.quantity,
            uom: ing.uom,
            lossFactorPercent: ing.lossFactorPercent || 0,
          });
        }
      }
    }

    return {
      success: true,
      totalRows: rows.length,
      workbookRows: rows,
    };
  }

  /**
   * Import or bulk update recipes from workbook rows (Benchmark A101)
   */
  static async importRecipeWorkbook({ organisationId, workbookRows = [] }) {
    if (!Array.isArray(workbookRows) || workbookRows.length === 0) {
      throw new ApiError(400, 'EMPTY_WORKBOOK', 'Workbook rows must be a non-empty array.');
    }

    const grouped = new Map();
    for (const row of workbookRows) {
      const rId = String(row.recipeId || '').trim().toUpperCase();
      if (!rId) continue;
      if (!grouped.has(rId)) {
        grouped.set(rId, {
          recipeId: rId,
          name: row.recipeName || `Recipe ${rId}`,
          version: Number(row.version) || 1,
          status: row.status || 'APPROVED',
          ingredients: [],
        });
      }
      if (row.ingredientName && row.quantity) {
        grouped.get(rId).ingredients.push({
          ingredientName: String(row.ingredientName).trim(),
          inventoryItemId: row.inventoryItemId ? String(row.inventoryItemId).trim().toUpperCase() : null,
          quantity: Number(row.quantity) || 1,
          uom: String(row.uom || 'UNIT').trim().toUpperCase(),
          lossFactorPercent: Number(row.lossFactorPercent) || 0,
        });
      }
    }

    let importedCount = 0;
    for (const [recipeId, data] of grouped.entries()) {
      await Recipe.findOneAndUpdate(
        { recipeId, organisationId },
        {
          $set: {
            name: data.name,
            version: data.version,
            status: data.status,
            ingredients: data.ingredients,
          },
        },
        { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
      );
      importedCount++;
    }

    return {
      success: true,
      importedCount,
    };
  }

  /**
   * Bulk remove or replace an ingredient across all recipes (Benchmark A104)
   */
  static async bulkRemoveIngredientFromRecipes({
    organisationId,
    inventoryItemId,
    replacementItemId = null,
    replacementName = null,
  }) {
    if (!organisationId || !inventoryItemId) {
      throw new ApiError(400, 'MISSING_PARAMETERS', 'organisationId and inventoryItemId are required.');
    }

    const normItem = normalizeId(inventoryItemId);
    const recipes = await Recipe.find({
      organisationId,
      'ingredients.inventoryItemId': normItem,
    });

    let modifiedCount = 0;
    const modifiedRecipeIds = [];

    for (const recipe of recipes) {
      let changed = false;
      if (replacementItemId) {
        const normRep = normalizeId(replacementItemId);
        recipe.ingredients = recipe.ingredients.map((ing) => {
          if (normalizeId(ing.inventoryItemId) === normItem) {
            changed = true;
            ing.inventoryItemId = normRep;
            if (replacementName) ing.ingredientName = replacementName;
          }
          return ing;
        });
      } else {
        const origLen = recipe.ingredients.length;
        recipe.ingredients = recipe.ingredients.filter((ing) => normalizeId(ing.inventoryItemId) !== normItem);
        if (recipe.ingredients.length !== origLen) {
          changed = true;
        }
      }

      if (changed) {
        await recipe.save();
        modifiedCount++;
        modifiedRecipeIds.push(recipe.recipeId);
      }
    }

    return {
      success: true,
      modifiedCount,
      modifiedRecipeIds,
    };
  }

  /**
   * Recursively computes standard and theoretical BOM cost with yield loss factor adjustments (F038).
   */
  static async calculateRecipeCost(recipeId, organisationId, currentDepth = 0, visited = new Set()) {
    if (currentDepth > 5) {
      throw new ApiError(400, 'MAX_RECIPE_DEPTH_EXCEEDED', `Recipe hierarchy exceeded maximum recursion depth of 5 at recipe ${recipeId}.`);
    }

    const normRecipeId = normalizeId(recipeId);
    if (visited.has(normRecipeId)) {
      throw new ApiError(400, 'RECIPE_CYCLE_DETECTED', `Circular dependency detected in recipe BOM: ${normRecipeId}.`);
    }
    visited.add(normRecipeId);

    const recipe = await Recipe.findOne({
      recipeId: normRecipeId,
      organisationId,
    }).lean();

    if (!recipe) {
      throw new ApiError(404, 'RECIPE_NOT_FOUND', `Recipe ${recipeId} not found.`);
    }

    let totalCostPaisa = 0;
    const costedIngredients = [];

    for (const ing of recipe.ingredients || []) {
      const baseQty = Number(ing.quantity) || 0;
      const lossFactor = Math.min(99, Math.max(0, Number(ing.lossFactorPercent) || 0));
      const adjustedQty = lossFactor > 0 ? baseQty / (1 - lossFactor / 100) : baseQty;

      let unitCostPaisa = 0;
      let ingCostPaisa = 0;

      if (ing.subRecipeId) {
        const subCost = await this.calculateRecipeCost(
          ing.subRecipeId,
          organisationId,
          currentDepth + 1,
          new Set(visited)
        );
        unitCostPaisa = subCost.portionCostPaisa || subCost.totalCostPaisa || 0;
        ingCostPaisa = Math.round(unitCostPaisa * adjustedQty);
        costedIngredients.push({
          subRecipeId: ing.subRecipeId,
          name: ing.ingredientName,
          baseQuantity: baseQty,
          quantityRequired: Number(adjustedQty.toFixed(4)),
          uom: ing.uom,
          lossFactorPercent: lossFactor,
          unitCostPaisa,
          totalCostPaisa: ingCostPaisa,
          isSubRecipe: true,
          nestedBreakdown: subCost,
        });
      } else if (ing.inventoryItemId) {
        const item = await GlobalInventoryItem.findOne({
          organisationId,
          itemId: normalizeId(ing.inventoryItemId),
        }).lean();
        unitCostPaisa = item?.unitCostPaisa || item?.standardCostPaisa || item?.lastPurchasePricePaisa || 0;
        ingCostPaisa = Math.round(unitCostPaisa * convertQuantity(adjustedQty, ing.uom, item?.baseUnit || ing.uom));
        costedIngredients.push({
          inventoryItemId: normalizeId(ing.inventoryItemId),
          name: ing.ingredientName,
          baseQuantity: baseQty,
          quantityRequired: Number(adjustedQty.toFixed(4)),
          uom: ing.uom,
          lossFactorPercent: lossFactor,
          unitCostPaisa,
          totalCostPaisa: ingCostPaisa,
          isSubRecipe: false,
        });
      }

      totalCostPaisa += ingCostPaisa;
    }

    const batchYield = Math.max(0.01, Number(recipe.batchYield) || 1);
    const portionCostPaisa = Math.round(totalCostPaisa / batchYield);

    return {
      recipeId: recipe.recipeId,
      name: recipe.name,
      batchYield,
      yieldUom: recipe.yieldUom || 'PORTION',
      totalCostPaisa,
      portionCostPaisa,
      ingredients: costedIngredients,
    };
  }
}

module.exports = {
  BomDepletionService,
};
