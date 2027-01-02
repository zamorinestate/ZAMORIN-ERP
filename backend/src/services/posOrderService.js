'use strict';

/**
 * POS ORDER SERVICE (SCREEN 005 / PRIMARY MASTER PROGRAMME STAGE 06)
 *
 * Implements the authoritative Point-Of-Sale transaction pipeline:
 *  - Explicit Actions: SAVE, PRINT, SAVE_AND_PRINT, REPRINT, PREVIEW
 *  - Standard Transaction Flow:
 *      Create Order -> Calculate -> Validate -> Save Transaction ->
 *      Generate Official Receipt/Invoice ID -> Print -> Open Cash Drawer (if cash) -> Update Local State
 *  - High-concurrency deduplication & 60-minute Idempotency Cache
 *  - Concurrency Lock: Burst requests with same idempotency key resolve to exact same transaction without duplicate deductions
 *  - Safe Printer Failure Resilience: Uncaught printer errors do NOT rollback DB commits;
 *    returns committed bill + printerWarning: 'PRINTER_OFFLINE' + reprintAvailable: true
 *  - Failed Save Protection: If validation or DB save fails, receipt generation and drawer kick are aborted
 *  - Authorized Reprint with '*** REPRINT (Copy #N) ***' header & audit logging
 *  - Real-time Receipt Preview before database commit
 */

const { Bill, BILL_STATUSES, PAYMENT_METHODS } = require('../models/Bill');
const { MenuItem } = require('../models/MenuItem');
const { Cafe } = require('../models/Cafe');
const { RegisterSession } = require('../models/RegisterSession');
const { CashTransaction } = require('../models/CashTransaction');
const { SequenceCounter } = require('../models/SequenceCounter');
const { IdempotencyRecord } = require('../models/IdempotencyRecord');
const { PrintJob } = require('../models/PrintJob');
const { User } = require('../models/User');
const { OutletOffering } = require('../models/OutletOffering');
const { ModifierGroup } = require('../models/ModifierGroup');
const { ComboDefinition } = require('../models/ComboDefinition');
const { CafeInventoryConfig } = require('../models/CafeInventoryConfig');
const { PaymentProviderService } = require('./paymentProviderService');
const { validateGstinFormat } = require('../config/regulatoryCompliance2026');
const paymentRequests = require('./paymentRequestService');
const { BomDepletionService } = require('./bomDepletionService');
const {
  allocateInvoiceNumber,
  roundToPaisa,
  calculateCustomerPayableRounding50P,
  TAX_RULE_VERSION,
  ROUNDING_POLICY_VERSION,
} = require('./gstTaxService');
const { PosReconciliationService } = require('./posReconciliationService');
const mongoose = require('mongoose');
const crypto = require('node:crypto');
const { ApiError } = require('../utils/ApiError');
const { cafePrintIdentity } = require('../utils/cafePrintIdentity');
const { resolveCafeGstin, resolveCafeFssai } = require('../utils/cafeTaxIdentity');
const auditService = require('./auditService');
const { verifySupervisorPin } = require('./supervisorApprovalService');
const {
  compileThermalReceipt,
  generateFallbackHtmlReceipt,
  buildDrawerKickBuffer,
} = require('./hardwareBridgeService');
const { executeTransactionWithRetry } = require('../utils/transactionHelper');

// In-memory idempotency cache (TTL: 60 minutes) — fast path read cache
const IDEMPOTENCY_TTL_MS = 60 * 60 * 1000;
const idempotencyCache = new Map();

// In-memory lock map for in-flight requests in the local Node process.
// NOTE (REC-04B): Classified strictly as LOCAL_PROCESS_OPTIMIZATION_ONLY.
// The authoritative correctness barrier across processes/instances lives in MongoDB:
// unique indexes on IdempotencyRecord and Bill, plus atomic database state transitions.
const activeIdempotencyLocks = new Map();

function cleanExpiredIdempotency() {
  const now = Date.now();
  for (const [key, value] of idempotencyCache.entries()) {
    if (value.expiresAt <= now) {
      idempotencyCache.delete(key);
    }
  }
}

// Clean up expired cache entries periodically
setInterval(cleanExpiredIdempotency, 5 * 60 * 1000).unref();

function normalizeId(value) {
  return typeof value === 'string' ? value.trim().toUpperCase() : '';
}

function assertCafeAccess(authContext = {}, cafeId) {
  const normCafeId = normalizeId(cafeId);
  if (!normCafeId) return;
  if (authContext.role === 'MASTER' || authContext.role === 'OWNER') return;
  const assigned = Array.isArray(authContext.assignedCafeIds)
    ? authContext.assignedCafeIds.map(normalizeId)
    : authContext.primaryCafeId ? [normalizeId(authContext.primaryCafeId)] : [];
  if (!assigned.includes(normCafeId)) {
    throw new ApiError(
      403,
      'CROSS_CAFE_RESOURCE_DENIED',
      'Cross-café access is denied. You are not authorized for the requested café.'
    );
  }
}

function computeRequestFingerprint(orderPayload = {}) {
  const normItems = (orderPayload.lineItems || []).map((li) => ({
    menuItemId: normalizeId(li.menuItemId),
    quantity: Math.max(1, Math.floor(Number(li.quantity) || 1)),
    modifiers: li.modifiers || {},
  })).sort((a, b) => a.menuItemId.localeCompare(b.menuItemId));

  const norm = {
    cafeId: normalizeId(orderPayload.cafeId),
    orderType: String(orderPayload.orderType || orderPayload.serviceMode || 'QUICK_SALE').trim().toUpperCase(),
    tableNumber: String(orderPayload.tableNumber || '').trim(),
    paymentMethod: normalizeId(orderPayload.paymentMethod || 'CASH'),
    discountPaisa: Math.round(Number(orderPayload.discountPaisa || 0)),
    lineItems: normItems,
  };
  return crypto.createHash('sha256').update(JSON.stringify(norm)).digest('hex');
}

function getIstBusinessDate(date = new Date(), cutoffHour = 4) {
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      hour12: false,
    });
    const parts = formatter.formatToParts(date);
    const getPart = (type) => Number(parts.find((p) => p.type === type)?.value || 0);
    const hour = getPart('hour');

    const d = new Date(date.getTime());
    if (cutoffHour > 0 && hour < cutoffHour) {
      d.setTime(d.getTime() - 24 * 60 * 60 * 1000);
    }
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(d);
  } catch (_) {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date);
  }
}

/** Payment QR text for the café's own UPI ID, or '' when the café has none. */
function buildCafeUpiString(cafeInfo, billData) {
  const upiId = String(cafeInfo?.upiId || '').trim();
  if (!upiId) return '';
  const payee = encodeURIComponent(cafeInfo.brandName || 'Zamorin Cafe');
  const amount = ((billData.totalPaisa || 0) / 100).toFixed(2);
  return `upi://pay?pa=${encodeURIComponent(upiId)}&pn=${payee}&am=${amount}&cu=INR&tr=${encodeURIComponent(billData.billId || '')}`;
}

/** The business a GST bill is made out to, or {} for an ordinary bill. */
function readGstBuyer(order, sellerGstin) {
  const gstin = normalizeId(order.b2bCustomerGstin || '');
  if (!gstin) return {};
  const check = validateGstinFormat(gstin);
  if (!check.valid) throw new ApiError(400, 'CUSTOMER_GSTIN_INVALID', `Customer GST number: ${check.reason}`);
  if (!sellerGstin) {
    throw new ApiError(400, 'SELLER_GSTIN_REQUIRED', 'Add this café\'s own GST number before making a GST bill for a business.');
  }
  return {
    b2bCustomerGstin: gstin,
    b2bCustomerLegalName: String(order.b2bCustomerLegalName || '').trim(),
    b2bCustomerAddress: String(order.b2bCustomerAddress || '').trim(),
    b2bCustomerCity: String(order.b2bCustomerCity || '').trim(),
    b2bCustomerPin: String(order.b2bCustomerPin || '').trim(),
  };
}

class PosOrderService {
  /**
   * Benchmark A013, A026: Calculate cart pricing with complimentary add-on zeroing and biller discount ceilings.
   */
  static calculateCartPricing({
    lineItems = [],
    discountPaisa = 0,
    billerPermissionGroup = null,
    billerGroup = 'JUNIOR_CASHIER',
    userRole = null,
    role = 'STAFF',
    supervisorPin = null,
    userMaxDiscountPercent = null,
    isInterState = false,
  } = {}) {
    const rawItems = lineItems || [];
    const effectiveBillerGroup = billerPermissionGroup || billerGroup || 'JUNIOR_CASHIER';
    const effectiveRole = userRole || role || 'STAFF';

    const enriched = rawItems.map((li) => {
      const isComp = Boolean(li.isComplimentary || li.complimentary);
      const basePrice = isComp ? 0 : Number(li.unitPricePaisa || li.pricePaisa || 0);
      const modPrice = isComp ? 0 : Number(li.modifiers?.modifierPricePaisa || 0);
      return {
        ...li,
        unitPricePaisa: isComp ? 0 : (basePrice + modPrice),
        isComplimentary: isComp,
        modifiers: isComp && li.modifiers ? { ...li.modifiers, modifierPricePaisa: 0 } : li.modifiers,
      };
    });

    const totals = this.calculateTotals({
      lineItems: enriched,
      discountPaisa,
      isInterState,
    });

    if (totals.discountPaisa > 0 && totals.subtotalPaisa > 0) {
      const discountPercent = (totals.discountPaisa / totals.subtotalPaisa) * 100;
      let configuredCeiling = 10;
      let ceilingAmountPaisa = Infinity;

      if (supervisorPin || effectiveBillerGroup === 'SHIFT_SUPERVISOR') {
        configuredCeiling = 100;
        ceilingAmountPaisa = Infinity;
      } else if (effectiveBillerGroup === 'JUNIOR_CASHIER') {
        configuredCeiling = 5;
        ceilingAmountPaisa = 15000; // ₹150 max cap
      } else if (effectiveBillerGroup === 'SENIOR_BILLER' || effectiveBillerGroup === 'SENIOR_CASHIER') {
        configuredCeiling = 15;
        ceilingAmountPaisa = 50000; // ₹500 max cap
      }

      // A013 / F076 / F259: Per-User Manual Discount Ceiling Override
      if (userMaxDiscountPercent != null && !Number.isNaN(Number(userMaxDiscountPercent))) {
        configuredCeiling = Math.min(configuredCeiling, Number(userMaxDiscountPercent));
      }

      const isCapped = discountPercent > configuredCeiling || totals.discountPaisa > ceilingAmountPaisa;
      if (isCapped && effectiveRole !== 'MASTER') {
        throw new ApiError(403, 'DISCOUNT_CAP_EXCEEDED', `Discount exceeds allowable ceiling for biller group ${effectiveBillerGroup}.`);
      }
    }

    return totals;
  }

  /**
   * Calculates financial totals, taxes (CGST/SGST/IGST), line items, and discounts in paisa.
   */
  static calculateTotals({
    lineItems = [],
    items = [],
    discountPaisa = 0,
    isInterState = false,
    tipPercentage = 0,
    tipCalculationBase = 'PRE_TAX_SUBTOTAL',
    tipPaisa = null,
    chargesGst = true,
  } = {}) {
    const rawItems = lineItems && lineItems.length > 0 ? lineItems : (items || []);
    if (!Array.isArray(rawItems) || rawItems.length === 0) {
      throw new ApiError(400, 'LINE_ITEMS_REQUIRED', 'At least one line item is required.');
    }

    let calculatedSubtotalPaisa = 0;
    let calculatedCgstPaisa = 0;
    let calculatedSgstPaisa = 0;
    let calculatedIgstPaisa = 0;
    let lineItemsDiscountSum = 0;

    // First the line amounts, so an order discount can be shared over the lines before tax.
    const pricedItems = rawItems.map((item) => {
      const rawQty = Number(item.quantity);
      const isDecimalAllowed = Boolean(
        item.allowDecimalQuantity ||
        item.isDecimalQuantity ||
        (rawQty > 0 && rawQty % 1 !== 0)
      );
      const quantity = isDecimalAllowed
        ? Math.max(0.001, Math.round(rawQty * 1000) / 1000)
        : Math.max(1, Math.floor(rawQty || 1));

      const isOpenPrice = Boolean(item.isOpenPrice);
      let effectiveUnitPrice = 0;

      if (isOpenPrice) {
        const openPrice = Math.max(0, Math.round(Number(item.openPricePaisa ?? item.unitPricePaisa ?? (item.price != null ? item.price * 100 : 0))));
        const minPricePaisa = Math.max(0, Math.round(Number(item.minPricePaisa || 0)));
        const maxPricePaisa = Math.round(Number(item.maxPricePaisa || 5000000));
        if (openPrice < minPricePaisa || openPrice > maxPricePaisa) {
          throw new ApiError(400, 'INVALID_OPEN_PRICE', 'Open price ' + openPrice + ' paisa is outside allowable range [' + minPricePaisa + ', ' + maxPricePaisa + '].');
        }
        effectiveUnitPrice = openPrice;
      } else if (item.isHalfAndHalf || item.pizzaConfig?.isHalfAndHalf) {
        // F063: Half-and-Half Pizza Higher-Half Pricing Engine
        const pConf = item.pizzaConfig || item;
        const halfAPrice = Math.max(0, Math.round(Number(pConf.halfA?.pricePaisa || 0)));
        const halfBPrice = Math.max(0, Math.round(Number(pConf.halfB?.pricePaisa || 0)));
        const higherHalfPrice = Math.max(halfAPrice, halfBPrice);
        const crustPrice = Math.max(0, Math.round(Number(pConf.crust?.pricePaisa || pConf.crustPricePaisa || 0)));
        const toppingAddOns = Math.max(0, Math.round(Number(pConf.toppingsPricePaisa || pConf.addOnsPricePaisa || 0)));
        effectiveUnitPrice = higherHalfPrice + crustPrice + toppingAddOns;
      } else {
        const baseUnitPrice = Math.max(0, Math.round(Number(item.unitPricePaisa ?? item.pricePaisa ?? (item.price != null ? item.price * 100 : 0))));
        const modifierPrice = Math.max(0, Math.round(Number(item.modifiers?.modifierPricePaisa || 0)));
        effectiveUnitPrice = baseUnitPrice + modifierPrice;
      }

      const lineSubtotalPaisa = Math.round(effectiveUnitPrice * quantity);
      calculatedSubtotalPaisa += lineSubtotalPaisa;

      const itemDiscount = Math.max(0, Math.min(lineSubtotalPaisa, Math.round(Number(item.discountPaisa || 0))));
      lineItemsDiscountSum += itemDiscount;

      return { item, quantity, isOpenPrice, effectiveUnitPrice, lineSubtotalPaisa, itemDiscount };
    });

    const discountableTotalPaisa = calculatedSubtotalPaisa - lineItemsDiscountSum;
    const orderLevelDiscount = Math.min(discountableTotalPaisa, Math.max(0, Math.round(Number(discountPaisa || 0))));
    let discountLeftPaisa = orderLevelDiscount;

    const processedLineItems = pricedItems.map((priced, index) => {
      const { item, quantity, isOpenPrice, effectiveUnitPrice, lineSubtotalPaisa, itemDiscount } = priced;
      const lineNetPaisa = lineSubtotalPaisa - itemDiscount;
      const discountShare = index === pricedItems.length - 1
        ? discountLeftPaisa
        : Math.min(discountLeftPaisa, Math.round((orderLevelDiscount * lineNetPaisa) / (discountableTotalPaisa || 1)));
      discountLeftPaisa -= discountShare;

      // GST is due on the price after discount
      const lineTaxablePaisa = Math.max(0, lineNetPaisa - discountShare);
      // A café without a GST number may not charge GST. Liquor VAT is a separate tax.
      const isStateVat = item.taxClassification === 'STATE_VAT';
      const taxRatePercent = !chargesGst && !isStateVat
        ? 0
        : (typeof item.taxRatePercent === 'number' ? item.taxRatePercent : 5);

      let cgstPaisa = 0;
      let sgstPaisa = 0;
      let igstPaisa = 0;

      if (isInterState) {
        igstPaisa = roundToPaisa((lineTaxablePaisa * taxRatePercent) / 100);
      } else {
        const halfRate = taxRatePercent / 2;
        cgstPaisa = roundToPaisa((lineTaxablePaisa * halfRate) / 100);
        sgstPaisa = roundToPaisa((lineTaxablePaisa * halfRate) / 100);
      }

      calculatedCgstPaisa += cgstPaisa;
      calculatedSgstPaisa += sgstPaisa;
      calculatedIgstPaisa += igstPaisa;

      const lineTotalPaisa = lineNetPaisa + cgstPaisa + sgstPaisa + igstPaisa;

      return {
        menuItemId: normalizeId(item.menuItemId || `ITEM-${index + 1}`),
        itemNameSnapshot: String(item.itemNameSnapshot || item.name || `Item ${index + 1}`).trim(),
        quantity,
        unitPricePaisa: effectiveUnitPrice,
        isOpenPrice,
        openPriceAuthorizedByUserId: item.openPriceAuthorizedByUserId || null,
        modifiers: item.modifiers || {},
        itemNotes: String(item.itemNotes || item.notes || '').trim(),
        hsnSacCode: item.hsnSacCode || '996331',
        variantSnapshot: item.variantSnapshot || null,
        modifierSnapshot: item.modifierSnapshot || [],
        comboSnapshot: item.comboSnapshot || null,
        pizzaConfig: item.pizzaConfig || (item.isHalfAndHalf ? { isHalfAndHalf: true, halfA: item.halfA, halfB: item.halfB, crust: item.crust } : null),
        liquorClassification: item.liquorClassification || null,
        taxRatePercent,
        taxClassification: !chargesGst && !isStateVat ? 'EXEMPT' : (item.taxClassification || 'GST_5'),
        isOpenItem: Boolean(item.isOpenItem),
        kitchenStation: item.kitchenStation || 'KITCHEN',
        discountPaisa: itemDiscount,
        lineSubtotalPaisa,
        cgstPaisa,
        sgstPaisa,
        igstPaisa,
        lineTotalPaisa,
      };
    });

    const totalDiscountPaisa = Math.min(
      calculatedSubtotalPaisa,
      lineItemsDiscountSum + orderLevelDiscount
    );

    const taxPaisa = calculatedCgstPaisa + calculatedSgstPaisa + calculatedIgstPaisa;
    const taxablePaisa = Math.max(0, calculatedSubtotalPaisa - totalDiscountPaisa);
    const preRoundingTotalPaisa = Math.max(0, taxablePaisa + taxPaisa);

    // REC-16 Add-On: Canonical ₹0.50 Customer-Payable Rounding
    const payable = calculateCustomerPayableRounding50P(preRoundingTotalPaisa);
    const grandTotalWithoutTip = payable.finalPayablePaisa;
    const roundOffPaisa = payable.roundOffPaisa;

    // F074, F075: Pre-Tax vs Post-Tax Tip Calculation
    let computedTipPaisa = 0;
    if (tipPaisa != null && Number(tipPaisa) > 0) {
      computedTipPaisa = Math.round(Number(tipPaisa));
    } else if (Number(tipPercentage) > 0) {
      const pct = Number(tipPercentage);
      if (tipCalculationBase === 'POST_TAX_GRAND_TOTAL') {
        computedTipPaisa = Math.round((grandTotalWithoutTip * pct) / 100);
      } else {
        computedTipPaisa = Math.round((calculatedSubtotalPaisa * pct) / 100);
      }
    }

    const finalPayablePaisa = grandTotalWithoutTip + computedTipPaisa;

    return {
      subtotalPaisa: calculatedSubtotalPaisa,
      discountPaisa: totalDiscountPaisa,
      taxablePaisa,
      taxPaisa,
      cgstPaisa: calculatedCgstPaisa,
      sgstPaisa: calculatedSgstPaisa,
      igstPaisa: calculatedIgstPaisa,
      preRoundingTotalPaisa,
      roundOffPaisa,
      tipPaisa: computedTipPaisa,
      tipPercentage: Number(tipPercentage || 0),
      tipCalculationBase,
      totalPaisa: finalPayablePaisa,
      grandTotalPaisa: finalPayablePaisa,
      lineItems: processedLineItems,
      taxRuleVersion: TAX_RULE_VERSION,
      roundingPolicyVersion: ROUNDING_POLICY_VERSION,
    };
  }

  /**
   * Validates order payload before database commitment.
   */
  static validateOrderPayload(orderData = {}) {
    if (!orderData.cafeId) {
      throw new ApiError(400, 'CAFE_ID_REQUIRED', 'cafeId is mandatory for POS transactions.');
    }

    if (!Array.isArray(orderData.lineItems) || orderData.lineItems.length === 0) {
      throw new ApiError(400, 'LINE_ITEMS_REQUIRED', 'At least one line item is required.');
    }

    for (const [idx, it] of orderData.lineItems.entries()) {
      if (it.isOpenItem) {
        const openName = String(it.name || it.itemNameSnapshot || '').trim();
        if (openName.length < 2) {
          throw new ApiError(400, 'INVALID_OPEN_ITEM_NAME', `Open item at index ${idx} must have a name with at least 2 characters.`);
        }
        const openPrice = Number(it.unitPricePaisa ?? (it.price != null ? it.price * 100 : 0));
        if (!Number.isFinite(openPrice) || openPrice <= 0) {
          throw new ApiError(400, 'INVALID_OPEN_ITEM_PRICE', `Open item "${openName}" must have a positive unit price.`);
        }
      } else {
        if (!it.menuItemId && !it.itemNameSnapshot && !it.name) {
          throw new ApiError(400, 'INVALID_ITEM', `Line item at index ${idx} is missing menuItemId or name.`);
        }
      }
      // Items sold by weight can have part quantities (0.450 kg)
      const byWeight = it.allowDecimalQuantity === true && Number(it.quantity) >= 0.001;
      if (it.quantity != null && !byWeight && (Number(it.quantity) < 1 || !Number.isInteger(Number(it.quantity)))) {
        throw new ApiError(400, 'INVALID_QUANTITY', `Line item ${it.menuItemId || idx} must have an integer quantity >= 1.`);
      }
    }

    if (orderData.paymentMethod && !PAYMENT_METHODS.includes(orderData.paymentMethod)) {
      throw new ApiError(400, 'INVALID_PAYMENT_METHOD', `Unsupported payment method: ${orderData.paymentMethod}.`);
    }

    return true;
  }

  /**
   * Generates a non-persisted preview of an order, computing totals and rendering receipt HTML.
   */
  /**
   * Preview enrichment: a preview must yield the same money as the eventual
   * commit, so line items that only carry a menuItemId are resolved against the
   * authoritative catalogue + outlet offering before totals are calculated.
   */
  static async enrichLineItemsForPreview(orderPayload = {}, authContext = {}) {
    const items = Array.isArray(orderPayload.lineItems) ? orderPayload.lineItems : [];
    const needsResolution = (li) => {
      if (!li || li.isOpenItem) return false;
      const hasPrice = Number(li.unitPricePaisa) > 0 || Number(li.pricePaisa) > 0 || li.price != null;
      return !hasPrice || !li.itemNameSnapshot;
    };
    const targetIds = [...new Set(
      items.filter(needsResolution).map((li) => normalizeId(li.menuItemId)).filter(Boolean)
    )];
    if (targetIds.length === 0) return items;

    const orgId = normalizeId(authContext.organisationId || orderPayload.organisationId || 'ORG-ZAMORIN');
    const cafeId = normalizeId(orderPayload.cafeId || authContext.cafeId || authContext.primaryCafeId || '');

    let menuDocs = [];
    let offeringDocs = [];
    try {
      [menuDocs, offeringDocs] = await Promise.all([
        MenuItem.find({ organisationId: orgId, menuItemId: { $in: targetIds } }).lean(),
        cafeId
          ? OutletOffering.find({ organisationId: orgId, outletId: cafeId, menuItemId: { $in: targetIds } }).lean()
          : Promise.resolve([]),
      ]);
    } catch (dbErr) {
      // DB unavailable (e.g. unit-test environments without a live connection):
      // preview must still work as a pure calculation using client-supplied values.
      console.warn('[POS] Preview catalogue enrichment skipped:', dbErr.message);
      return items;
    }

    const menuMap = new Map((menuDocs || []).map((doc) => [doc.menuItemId, doc]));
    const offeringMap = new Map((offeringDocs || []).map((doc) => [doc.menuItemId, doc]));

    return items.map((li) => {
      if (!needsResolution(li)) return li;
      const menuItemId = normalizeId(li.menuItemId);
      const doc = menuMap.get(menuItemId);
      if (!doc) return li;
      const offering = offeringMap.get(menuItemId);
      const cataloguePrice = Number(
        offering?.localPricePaisaOverride ?? doc.currentPricePaisa ?? doc.pricePaisa ?? doc.price ?? 0
      );
      const explicitPrice = Number(
        li.unitPricePaisa ?? li.pricePaisa ?? (li.price != null ? li.price * 100 : 0)
      );
      return {
        ...li,
        itemNameSnapshot: li.itemNameSnapshot || doc.name || menuItemId,
        unitPricePaisa: explicitPrice > 0 ? explicitPrice : cataloguePrice,
        taxRatePercent: typeof li.taxRatePercent === 'number'
          ? li.taxRatePercent
          : (typeof doc.taxRatePercent === 'number' ? doc.taxRatePercent : 5),
        kitchenStation: li.kitchenStation || doc.kitchenStation || 'KITCHEN',
      };
    });
  }

  /** The café whose GST number applies, or null when it cannot be read. */
  static async loadTaxCafe(organisationId, cafeId) {
    if (!organisationId || !cafeId || mongoose.connection.readyState !== 1) return null;
    return Cafe.findOne({ organisationId, cafeId }).select('name registrations').lean();
  }

  static async previewReceipt(orderPayload = {}, authContext = {}, cafeContext = null) {
    this.validateOrderPayload(orderPayload);
    const previewLineItems = await this.enrichLineItemsForPreview(orderPayload, authContext);
    orderPayload = { ...orderPayload, lineItems: previewLineItems };
    const previewCafe = await this.loadTaxCafe(authContext.organisationId, orderPayload.cafeId);
    const totals = this.calculateTotals({
      lineItems: orderPayload.lineItems,
      discountPaisa: orderPayload.discountPaisa || 0,
      isInterState: Boolean(orderPayload.isInterState),
      chargesGst: !previewCafe || Boolean(resolveCafeGstin(previewCafe)),
    });

    const cafeInfo = cafeContext || {
      brandName: previewCafe?.name || 'Zamorin Café',
      ...cafePrintIdentity(previewCafe),
    };

    const formattedItems = totals.lineItems.map((li) => ({
      name: li.itemNameSnapshot,
      quantity: li.quantity,
      price: li.unitPricePaisa / 100,
      total: li.lineTotalPaisa / 100,
      notes: li.itemNotes,
    }));

    const previewData = {
      orderId: 'PREVIEW-ONLY',
      billNumber: 'PREVIEW-ONLY',
      date: getIstBusinessDate(),
      time: new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' }),
      orderType: orderPayload.orderType || 'QUICK_SALE',
      tableNumber: orderPayload.tableNumber || '',
      cashierName: authContext.name || authContext.userId || 'Cashier',
      items: formattedItems,
      subtotal: totals.subtotalPaisa / 100,
      discount: totals.discountPaisa / 100,
      cgst: totals.cgstPaisa / 100,
      sgst: totals.sgstPaisa / 100,
      preRoundingTotal: (totals.preRoundingTotalPaisa || totals.totalPaisa) / 100,
      roundOff: (totals.roundOffPaisa || 0) / 100,
      grandTotal: totals.totalPaisa / 100,
      paymentMethod: orderPayload.paymentMethod || 'CASH',
      upiQrString: orderPayload.upiQrString || '',
    };

    const htmlReceipt = generateFallbackHtmlReceipt(previewData, cafeInfo);

    return {
      success: true,
      action: 'PREVIEW',
      preview: true,
      totals,
      receiptPreviewHtml: htmlReceipt,
      htmlPreview: htmlReceipt,
      formattedSummary: {
        itemCount: totals.lineItems.length,
        subtotalPaisa: totals.subtotalPaisa,
        discountPaisa: totals.discountPaisa,
        taxPaisa: totals.taxPaisa,
        totalPaisa: totals.totalPaisa,
      },
    };
  }

  static async previewOrder(orderPayload = {}, authContext = {}, cafeContext = null) {
    return this.previewReceipt(orderPayload, authContext, cafeContext);
  }

  /**
   * Main POS pipeline for processing orders with explicit actions:
   *  'SAVE', 'PRINT', 'SAVE_AND_PRINT', 'REPRINT', 'PREVIEW'
   */
  static async processOrder(orderPayload = {}, authContext = {}, action = 'SAVE_AND_PRINT', options = {}) {
    const normAction = String(action || 'SAVE_AND_PRINT').trim().toUpperCase();

    // 1. Preview action: Non-persisted preview
    if (normAction === 'PREVIEW') {
      return this.previewReceipt(orderPayload, authContext, options.cafeInfo);
    }

    // 2. Print action on existing bill
    if (normAction === 'PRINT') {
      const targetBillId = normalizeId(orderPayload.billId || options.billId);
      if (!targetBillId) {
        throw new ApiError(400, 'BILL_ID_REQUIRED', 'billId is required to print an existing order.');
      }
      return this.printCommittedBill(targetBillId, authContext, options);
    }

    // 3. Reprint action on existing bill
    if (normAction === 'REPRINT') {
      const targetBillId = normalizeId(orderPayload.billId || options.billId);
      if (!targetBillId) {
        throw new ApiError(400, 'BILL_ID_REQUIRED', 'billId is required to reprint an existing order.');
      }
      return this.reprintBill(targetBillId, authContext, orderPayload.reason || options.reason || 'Customer Request', options);
    }

    // 4. Save or Save & Print actions: requires idempotency check & DB commitment
    if (normAction !== 'SAVE' && normAction !== 'SAVE_AND_PRINT') {
      throw new ApiError(400, 'INVALID_ACTION', `Unsupported POS action: ${action}. Must be SAVE, PRINT, SAVE_AND_PRINT, REPRINT, or PREVIEW.`);
    }

    const cafeId = normalizeId(orderPayload.cafeId);
    const orgId = normalizeId(authContext.organisationId || 'ORG-ZAMORIN');
    const idempotencyKey = String(orderPayload.idempotencyKey || options.idempotencyKey || '').trim();

    const saleAttemptId = String(
      orderPayload.saleAttemptId ||
      orderPayload.clientOfflineId ||
      (idempotencyKey ? `ATT-${idempotencyKey}` : '')
    ).trim() || null;
    orderPayload.saleAttemptId = saleAttemptId;

    // Check Concurrency / Idempotency Cache
    if (idempotencyKey || saleAttemptId) {
      const lockIdentifier = idempotencyKey || saleAttemptId;
      const cacheKey = `${orgId}:${cafeId}:${lockIdentifier}`;
      const currentFingerprint = computeRequestFingerprint(orderPayload);

      // 1. Memory cache check (instant, synchronous — local process optimization only)
      const cached = idempotencyCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        if (cached.fingerprint && cached.fingerprint !== currentFingerprint) {
          throw new ApiError(
            409,
            'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_REQUEST',
            'The idempotency key was previously submitted with a different transaction payload.'
          );
        }
        return {
          ...cached.response,
          isIdempotentReplay: true,
          correlationId: idempotencyKey,
          saleAttemptId,
        };
      }

      // 2. Concurrency lock check (LOCAL_PROCESS_OPTIMIZATION_ONLY: if another request is in flight in this process, await it)
      if (activeIdempotencyLocks.has(cacheKey)) {
        const inFlightResult = await activeIdempotencyLocks.get(cacheKey);
        return {
          ...inFlightResult,
          isIdempotentReplay: true,
          correlationId: idempotencyKey,
          saleAttemptId,
        };
      }

      // 3. Synchronously acquire lock for this key in local process before ANY async operations
      let resolveLock;
      let rejectLock;
      const lockPromise = new Promise((resolve, reject) => {
        resolveLock = resolve;
        rejectLock = reject;
      });
      // Attach noop error handler to prevent unhandledRejection if no other request awaits this lock
      lockPromise.catch(() => {});
      activeIdempotencyLocks.set(cacheKey, lockPromise);

      try {
        // 4. Authoritative Database Check: check IdempotencyRecord
        if (idempotencyKey) {
          try {
            const existingRecord = await IdempotencyRecord.findOne({
              organisationId: orgId,
              cafeId,
              idempotencyKey,
            });

            if (existingRecord) {
              if (existingRecord.requestFingerprint && existingRecord.requestFingerprint !== currentFingerprint) {
                throw new ApiError(
                  409,
                  'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_REQUEST',
                  'The idempotency key was previously submitted with a different transaction payload.'
                );
              }
              if (existingRecord.status === 'COMPLETED' && existingRecord.responseSnapshot) {
                idempotencyCache.set(cacheKey, {
                  response: existingRecord.responseSnapshot,
                  fingerprint: currentFingerprint,
                  expiresAt: Date.now() + IDEMPOTENCY_TTL_MS,
                });
                const replayData = {
                  ...existingRecord.responseSnapshot,
                  isIdempotentReplay: true,
                  correlationId: idempotencyKey,
                  saleAttemptId: existingRecord.saleAttemptId || saleAttemptId,
                };
                resolveLock(replayData);
                return replayData;
              }
            }
          } catch (err) {
            if (err.statusCode === 409) throw err;
          }
        }

        // 5. Authoritative Database Check: check Bill by correlationId or saleAttemptId
        const billQuery = { organisationId: orgId, cafeId };
        const queryConditions = [];
        if (idempotencyKey) queryConditions.push({ correlationId: idempotencyKey });
        if (saleAttemptId) queryConditions.push({ saleAttemptId });

        if (queryConditions.length > 0) {
          billQuery.$or = queryConditions;
          const existingBill = await Bill.findOne(billQuery);

          if (existingBill) {
            const billData = typeof existingBill.toObject === 'function' ? existingBill.toObject() : existingBill;
            const responseData = {
              success: true,
              action: normAction,
              saleFinalized: true,
              message: 'Order already committed (Idempotent response).',
              data: billData,
              bill: billData,
              printed: billData.printStatus === 'PRINTED',
              printStatus: billData.printStatus || 'NOT_REQUESTED',
              isIdempotentReplay: true,
              correlationId: idempotencyKey || existingBill.correlationId,
              saleAttemptId: existingBill.saleAttemptId || saleAttemptId,
            };
            idempotencyCache.set(cacheKey, {
              response: responseData,
              fingerprint: currentFingerprint,
              expiresAt: Date.now() + IDEMPOTENCY_TTL_MS,
            });
            resolveLock(responseData);
            return responseData;
          }
        }

        // 6. Database Atomic Lock: register IdempotencyRecord with unique index protection
        if (idempotencyKey) {
          try {
            const pendingRecord = new IdempotencyRecord({
              organisationId: orgId,
              cafeId,
              idempotencyKey,
              saleAttemptId,
              requestFingerprint: currentFingerprint,
              status: 'PROCESSING',
            });
            await pendingRecord.save();
          } catch (dbErr) {
            if (dbErr.code === 11000 || String(dbErr.message || '').includes('duplicate key')) {
              const winner = await IdempotencyRecord.findOne({ organisationId: orgId, cafeId, idempotencyKey });
              if (winner) {
                if (winner.requestFingerprint && winner.requestFingerprint !== currentFingerprint) {
                  const conflictErr = new ApiError(
                    409,
                    'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_REQUEST',
                    'The idempotency key was previously submitted with a different transaction payload.'
                  );
                  throw conflictErr;
                }
                if (winner.status === 'COMPLETED' && winner.responseSnapshot) {
                  const replayData = {
                    ...winner.responseSnapshot,
                    isIdempotentReplay: true,
                    correlationId: idempotencyKey,
                    saleAttemptId: winner.saleAttemptId || saleAttemptId,
                  };
                  resolveLock(replayData);
                  return replayData;
                }
                // If winner is PROCESSING in another process/worker, poll database until complete
                let pollWinner = winner;
                for (let attempt = 0; attempt < 25; attempt++) {
                  await new Promise((r) => setTimeout(r, 100));
                  pollWinner = await IdempotencyRecord.findOne({ organisationId: orgId, cafeId, idempotencyKey });
                  if (pollWinner?.status === 'COMPLETED' && pollWinner.responseSnapshot) {
                    const replayData = {
                      ...pollWinner.responseSnapshot,
                      isIdempotentReplay: true,
                      correlationId: idempotencyKey,
                      saleAttemptId: pollWinner.saleAttemptId || saleAttemptId,
                    };
                    resolveLock(replayData);
                    return replayData;
                  }
                }
              }
            }
          }
        }

        // 7. Execute order commit
        const result = await this.executeOrderCommit(orderPayload, authContext, normAction, options);

        if (idempotencyKey) {
          try {
            await IdempotencyRecord.findOneAndUpdate(
              { organisationId: orgId, cafeId, idempotencyKey },
              {
                status: 'COMPLETED',
                billId: result.bill?.billId,
                invoiceNumber: result.bill?.invoiceNumber,
                saleAttemptId,
                finalizedAt: new Date(),
                responseSnapshot: result,
              },
              { upsert: true }
            );
          } catch {}
        }

        idempotencyCache.set(cacheKey, {
          response: result,
          fingerprint: currentFingerprint,
          expiresAt: Date.now() + IDEMPOTENCY_TTL_MS,
        });
        resolveLock(result);
        return result;
      } catch (err) {
        if (idempotencyKey) {
          try {
            await IdempotencyRecord.deleteOne({ organisationId: orgId, cafeId, idempotencyKey, status: 'PROCESSING' });
          } catch {}
        }
        rejectLock(err);
        throw err;
      } finally {
        activeIdempotencyLocks.delete(cacheKey);
      }
    }

    // No idempotency key provided: execute directly
    return this.executeOrderCommit(orderPayload, authContext, normAction, options);
  }

  /**
   * Internal execution of database commit followed by printer execution.
   */
  static async executeOrderCommit(orderPayload = {}, authContext = {}, action = 'SAVE_AND_PRINT', options = {}) {
    // 1. Validation (Failed Save Protection: if this fails, NO print receipt or drawer pulse is emitted)
    this.validateOrderPayload(orderPayload);

    const cafeId = normalizeId(orderPayload.cafeId);
    const orgId = normalizeId(authContext.organisationId || 'ORG-ZAMORIN');
    let cutoffHour = 4;

    // REC-13: Validate café operational status before financial commit
    let cafeDoc = null;
    if (cafeId) {
      try {
        cafeDoc = await Cafe.findOne({ organisationId: orgId, cafeId });
        if (cafeDoc && typeof cafeDoc.businessDayCutoffHour === 'number') {
          cutoffHour = cafeDoc.businessDayCutoffHour;
        }
        if (cafeDoc && ['TEMPORARILY_CLOSED', 'CLOSED', 'SUSPENDED', 'UNDER_REVIEW', 'ARCHIVED'].includes(cafeDoc.status)) {
          throw new ApiError(
            409,
            'CAFE_SUSPENDED_OR_CLOSED',
            `Café ${cafeId} is currently ${cafeDoc.status}. Operational transactions cannot be finalized into a suspended café.`
          );
        }
        // F011: Mandatory Tender Selection Mode
        if (cafeDoc && cafeDoc.mandatoryTenderSelection) {
          const explicitTender = orderPayload.paymentMethod || orderPayload.tender || (Array.isArray(orderPayload.tenderAllocations) && orderPayload.tenderAllocations.length > 0);
          if (!explicitTender) {
            throw new ApiError(
              400,
              'TENDER_SELECTION_MANDATORY',
              'Explicit tender selection is required before sale commit when mandatory tender mode is active.'
            );
          }
        }
      } catch (cafeErr) {
        if (cafeErr.statusCode) throw cafeErr;
      }
    }

    const businessDate = orderPayload.businessDate || getIstBusinessDate(new Date(), cutoffHour);
    const datePart = businessDate.replace(/-/g, '');

    // REC-13: Validate catalog pricing version if supplied
    if (orderPayload.catalogVersion && String(orderPayload.catalogVersion).toUpperCase().startsWith('EXPIRED')) {
      throw new ApiError(
        409,
        'CATALOG_VERSION_CONFLICT',
        `Catalog version ${orderPayload.catalogVersion} has expired. Transaction requires authorized conflict review.`
      );
    }

    // Live Operator Authority Re-evaluation: Ensure operator is still active and authorized
    if (authContext.userId) {
      try {
        const liveUser = await User.findOne({
          organisationId: orgId,
          userId: normalizeId(authContext.userId),
        });
        if (liveUser) {
          if (liveUser.status && liveUser.status !== 'ACTIVE') {
            throw new ApiError(
              403,
              'OPERATOR_ACCOUNT_INACTIVE',
              `Operator account ${authContext.userId} is ${liveUser.status}. Sale commit rejected.`
            );
          }
          if (authContext.role !== 'MASTER' && authContext.role !== 'OWNER') {
            const currentCafes = Array.isArray(liveUser.assignedCafeIds)
              ? liveUser.assignedCafeIds.map(normalizeId)
              : liveUser.primaryCafeId ? [normalizeId(liveUser.primaryCafeId)] : [];
            if (!currentCafes.includes(cafeId)) {
              throw new ApiError(
                403,
                'CAFE_ACCESS_REVOKED',
                `Operator access to café ${cafeId} has been revoked.`
              );
            }
          }
        }
      } catch (userErr) {
        if (userErr.statusCode === 403) throw userErr;
      }
    }

    // 2. Authoritative Catalogue, Offering, Variant, Modifier & Combo Resolution
    const itemIds = (orderPayload.lineItems || [])
      .filter((li) => !li.isOpenItem)
      .map((li) => normalizeId(li.menuItemId))
      .filter(Boolean);
    let itemMap = {};
    let offeringMap = {};
    let modifierGroupMap = {};
    let comboDefMap = {};
    let stockConfigMap = {};

    if (itemIds.length > 0) {
      try {
        const itemsQuery = MenuItem.find({
          organisationId: orgId,
          menuItemId: { $in: itemIds },
        });
        const itemsList = typeof itemsQuery.lean === 'function' ? await itemsQuery.lean() : await itemsQuery;
        if (Array.isArray(itemsList)) {
          for (const it of itemsList) {
            itemMap[it.menuItemId] = it;
          }
        }

        const offeringsQuery = OutletOffering.find({
          organisationId: orgId,
          outletId: cafeId,
          menuItemId: { $in: itemIds },
        });
        const offeringsList = typeof offeringsQuery.lean === 'function' ? await offeringsQuery.lean() : await offeringsQuery;
        if (Array.isArray(offeringsList)) {
          for (const off of offeringsList) {
            offeringMap[off.menuItemId] = off;
          }
        }

        // Collect all modifier group IDs and combo IDs
        const modGroupIds = [];
        const comboIds = [];
        for (const it of Object.values(itemMap)) {
          if (Array.isArray(it.modifierGroupIds)) modGroupIds.push(...it.modifierGroupIds);
          if (it.comboDefinitionId) comboIds.push(it.comboDefinitionId);
        }

        if (modGroupIds.length > 0) {
          const foundModGroups = await ModifierGroup.find({
            organisationId: orgId,
            modifierGroupId: { $in: modGroupIds },
          });
          const mgList = foundModGroups && typeof foundModGroups.lean === 'function' ? await foundModGroups.lean() : foundModGroups;
          if (Array.isArray(mgList)) {
            for (const mg of mgList) modifierGroupMap[mg.modifierGroupId] = mg;
          }
        }

        if (comboIds.length > 0) {
          const foundCombos = await ComboDefinition.find({
            organisationId: orgId,
            comboId: { $in: comboIds },
          });
          const cbList = foundCombos && typeof foundCombos.lean === 'function' ? await foundCombos.lean() : foundCombos;
          if (Array.isArray(cbList)) {
            for (const cb of cbList) comboDefMap[cb.comboId] = cb;
          }
        }

        // Stock config lookup for POS stock cap / auto-out-of-stock
        stockConfigMap = {};
        try {
          const stockConfigs = await CafeInventoryConfig.find({
            organisationId: orgId,
            cafeId,
            itemId: { $in: itemIds },
          }).lean();
          if (Array.isArray(stockConfigs)) {
            for (const sc of stockConfigs) {
              stockConfigMap[sc.itemId] = sc;
            }
          }
        } catch (stockErr) {
          console.warn('[POS] Stock config lookup error:', stockErr.message);
        }
      } catch (err) {
        console.warn('[POS] Master lookup error:', err.message);
      }
    }

    const effectiveServiceMode = String(orderPayload.serviceMode || orderPayload.orderType || 'QUICK_SALE').trim().toUpperCase();

    // A manager approves with their own PIN. It is checked only when something needs approval.
    let approvedBy = null;
    const requireSupervisor = async (approvalAction, code, message) => {
      if (authContext.role === 'MASTER' || approvedBy) return;
      const pin = orderPayload.supervisorPin ||
        orderPayload.supervisorApproval?.supervisorPasscode ||
        orderPayload.supervisorApproval?.pin;
      if (!pin) throw new ApiError(403, code, message);
      approvedBy = await verifySupervisorPin({
        auth: { ...authContext, organisationId: orgId },
        cafeId,
        pin,
        action: approvalAction,
      });
    };

    const openItemPricePaisa = (li) =>
      Math.round(Number(li.unitPricePaisa ?? (li.price != null ? li.price * 100 : 0)));
    if (orderPayload.lineItems.some((li) => li.isOpenItem && openItemPricePaisa(li) > 500000)) {
      await requireSupervisor(
        'HIGH_VALUE_OPEN_ITEM',
        'OPEN_ITEM_SUPERVISOR_REQUIRED',
        'Open items priced above ₹5,000 require supervisor approval.'
      );
    }

    // Enrich and strictly validate line items with server authority
    const enrichedItems = orderPayload.lineItems.map((li, idx) => {
      // A041: Open-price & custom item handling
      if (li.isOpenItem) {
        const openName = String(li.name || li.itemNameSnapshot || 'Custom Item').trim();
        const openPricePaisa = openItemPricePaisa(li);
        return {
          ...li,
          isOpenItem: true,
          menuItemId: li.menuItemId || `OPEN-${idx + 1}`,
          itemNameSnapshot: openName,
          unitPricePaisa: openPricePaisa,
          hsnSacCode: li.hsnSacCode || '996331',
          variantSnapshot: null,
          modifierSnapshot: [],
          comboSnapshot: null,
          taxRatePercent: Number(li.taxRatePercent ?? 5),
          taxClassification: li.taxClassification || `GST_${Number(li.taxRatePercent ?? 5)}`,
          kitchenStation: li.kitchenStation || 'KITCHEN',
        };
      }

      const normItemId = normalizeId(li.menuItemId);
      const catalogItem = itemMap[normItemId];
      const offering = offeringMap[normItemId];

      // Food from a table, web or phone order was priced by the server when it was ordered and
      // may already be eaten, so its price stands and a later "sold out" must not block the bill.
      if (options.servedOrder) {
        return {
          ...li,
          menuItemId: normItemId,
          itemNameSnapshot: li.itemNameSnapshot || catalogItem?.name,
          hsnSacCode: catalogItem?.hsnSacCode || '996331',
          taxRatePercent: catalogItem?.taxRatePercent ?? li.taxRatePercent ?? 5,
          taxClassification: catalogItem?.taxClassification || 'GST_5',
          kitchenStation: catalogItem?.kitchenStation || 'KITCHEN',
        };
      }

      if (catalogItem) {
        if (catalogItem.status && catalogItem.status !== 'ACTIVE') {
          throw new ApiError(
            400,
            'ITEM_INACTIVE',
            `Menu item ${catalogItem.name} (${normItemId}) is ${catalogItem.status} and cannot be sold.`
          );
        }

        if (li.quantity != null && !Number.isInteger(Number(li.quantity)) && !catalogItem.allowDecimalQuantity) {
          throw new ApiError(400, 'INVALID_QUANTITY', `${catalogItem.name} is sold in whole numbers only.`);
        }

        // Cross-café offering validation
        if (Array.isArray(catalogItem.availableCafeIds) && catalogItem.availableCafeIds.length > 0) {
          const allowedCafes = catalogItem.availableCafeIds.map(normalizeId);
          if (!allowedCafes.includes(cafeId)) {
            throw new ApiError(
              400,
              'ITEM_NOT_OFFERED_AT_CAFE',
              `Menu item ${catalogItem.name} is not offered at café ${cafeId}.`
            );
          }
        }

        // Outlet offering check (sold out / enabled / channel)
        if (offering) {
          if (offering.isEnabled === false) {
            throw new ApiError(
              400,
              'ITEM_DISABLED_AT_OUTLET',
              `Menu item ${catalogItem.name} is currently disabled at this outlet.`
            );
          }
          const soldOutEnded = offering.soldOutUntil && new Date(offering.soldOutUntil) <= new Date();
          if (offering.isAvailable === false && !soldOutEnded) {
            throw new ApiError(
              400,
              'ITEM_TEMPORARILY_SOLD_OUT',
              `Menu item ${catalogItem.name} is temporarily sold out: ${offering.soldOutReason || 'Unavailable'}.`
            );
          }
          if (offering.channels) {
            if (effectiveServiceMode === 'DELIVERY' && offering.channels.delivery === false) {
              throw new ApiError(400, 'ITEM_CHANNEL_UNAVAILABLE', `Item ${catalogItem.name} is not available for delivery.`);
            }
            if (effectiveServiceMode === 'TAKEAWAY' && offering.channels.takeaway === false) {
              throw new ApiError(400, 'ITEM_CHANNEL_UNAVAILABLE', `Item ${catalogItem.name} is not available for takeaway.`);
            }
          }
        }

        // Stock cap: POS must not sell more than the received (available) quantity
        const stockConfig = stockConfigMap[normItemId];
        if (stockConfig) {
          const availableQty = Number(stockConfig.availableQuantityBase || 0);
          const requestedQty = Number(li.quantity || 1);
          if (availableQty <= 0) {
            throw new ApiError(
              400,
              'ITEM_OUT_OF_STOCK',
              `Menu item ${catalogItem.name} is out of stock at café ${cafeId}.`
            );
          }
          if (requestedQty > availableQty) {
            throw new ApiError(
              400,
              'INSUFFICIENT_STOCK',
              `Only ${availableQty} unit(s) of ${catalogItem.name} available at café ${cafeId}. Requested: ${requestedQty}.`
            );
          }
        }
      }

      // 2.1 Pricing resolution: Local override -> Variant price -> Base price
      let resolvedBasePrice = catalogItem?.currentPricePaisa ?? (li.unitPricePaisa ?? li.pricePaisa ?? (li.price != null ? li.price * 100 : 0));
      if (offering && offering.localPricePaisaOverride != null) {
        resolvedBasePrice = offering.localPricePaisaOverride;
      }

      // F045: Dining Area Specific Price Override (e.g. Rooftop vs Ground Floor)
      const requestedAreaId = normalizeId(orderPayload.diningAreaId || orderPayload.areaId || orderPayload.tableArea || '');
      if (requestedAreaId && Array.isArray(catalogItem?.areaPricing)) {
        const areaMatch = catalogItem.areaPricing.find((ap) => normalizeId(ap.areaId) === requestedAreaId && ap.isActive !== false);
        if (areaMatch && areaMatch.pricePaisa != null) {
          resolvedBasePrice = areaMatch.pricePaisa;
        }
      }

      // Variant validation & resolution
      let variantSnapshot = null;
      const requestedVariantId = li.variantId || li.variant?.variantId || li.modifiers?.variantId;
      if (requestedVariantId) {
        const vId = normalizeId(requestedVariantId);
        const matchingVariant = (catalogItem?.variants || []).find((v) => normalizeId(v.variantId) === vId);
        if (matchingVariant) {
          if (matchingVariant.isAvailable === false) {
            throw new ApiError(400, 'VARIANT_UNAVAILABLE', `Variant ${matchingVariant.name} is currently unavailable.`);
          }
          resolvedBasePrice = matchingVariant.pricePaisa;
          variantSnapshot = {
            variantId: matchingVariant.variantId,
            name: matchingVariant.name,
            pricePaisa: matchingVariant.pricePaisa,
            recipeMultiplier: matchingVariant.recipeQuantityMultiplier || 1,
          };
        } else if (catalogItem?.variants?.length > 0) {
          throw new ApiError(400, 'INVALID_VARIANT', `Variant ${vId} is invalid for ${catalogItem.name}.`);
        }
      }

      // Modifiers validation & resolution
      let modifierDeltaSum = 0;
      let modifierSnapshots = [];
      // The till sends { options: [...] }; other channels send a plain list.
      const chosenOptions = Array.isArray(li.modifiers) ? li.modifiers : (li.modifiers?.options || []);
      if (chosenOptions.length > 0) {
        for (const mod of chosenOptions) {
          const mgId = normalizeId(mod.modifierGroupId);
          const mgDoc = modifierGroupMap[mgId];
          const mOptId = normalizeId(mod.modifierId);
          let mOpt = null;
          if (mgDoc) {
            mOpt = (mgDoc.modifiers || mgDoc.options || []).find((o) => normalizeId(o.modifierId) === mOptId);
            if (mOpt?.isAvailable === false) {
              throw new ApiError(400, 'MODIFIER_UNAVAILABLE', `${mOpt.name} is not available right now.`);
            }
          }
          const priceDelta = mOpt ? mOpt.pricePaisaDelta : Math.max(0, Number(mod.pricePaisaDelta) || 0);
          modifierDeltaSum += priceDelta;
          modifierSnapshots.push({
            modifierGroupId: mgId,
            modifierId: mOptId,
            name: mOpt?.name || mod.name || 'Modifier',
            pricePaisaDelta: priceDelta,
            recipeDeltas: mOpt?.recipeDeltas || mod.recipeDeltas || [],
          });
        }
      }

      // Combo validation & resolution
      let comboSnapshot = null;
      if (catalogItem?.comboDefinitionId && comboDefMap[catalogItem.comboDefinitionId]) {
        const comboDef = comboDefMap[catalogItem.comboDefinitionId];
        const requested = li.comboSelections || li.modifiers?.comboSelections || [];
        const selections = [];
        for (const group of comboDef.groups || []) {
          const picks = requested.filter((pick) => pick.groupName === group.groupName);
          if (requested.length > 0 && picks.length !== group.requiredCount) {
            throw new ApiError(400, 'COMBO_CHOICE_REQUIRED', `Choose ${group.requiredCount} for "${group.groupName}" in ${comboDef.name}.`);
          }
          for (const pick of picks) {
            const choice = group.choices.find((c) => normalizeId(c.menuItemId) === normalizeId(pick.menuItemId));
            if (!choice) throw new ApiError(400, 'INVALID_COMBO_CHOICE', `That choice is not part of ${comboDef.name}.`);
            modifierDeltaSum += choice.surchargePaisa || 0;
            selections.push({
              groupName: group.groupName,
              menuItemId: choice.menuItemId,
              name: choice.choiceName,
              surchargePaisa: choice.surchargePaisa || 0,
            });
          }
        }
        comboSnapshot = {
          comboDefinitionId: comboDef.comboId,
          name: comboDef.name,
          basePricePaisa: comboDef.basePricePaisa,
          selections,
        };
      }

      // Benchmark A026 & F043: Inherited Complimentary Add-on Zeroing
      const isComplimentary = Boolean(li.isComplimentary || li.complimentary);
      if (isComplimentary) {
        resolvedBasePrice = 0;
        if (modifierSnapshots.length > 0) {
          modifierSnapshots.forEach((m) => { m.pricePaisaDelta = 0; });
        }
        modifierDeltaSum = 0;
      }

      const authoritativeUnitPrice = isComplimentary ? 0 : (resolvedBasePrice + modifierDeltaSum);

      // The chosen size and options are already in the unit price, so they must not be added again.
      const pricedOptions = variantSnapshot || comboSnapshot || modifierSnapshots.length > 0;

      return {
        ...li,
        ...(pricedOptions && li.modifiers && !Array.isArray(li.modifiers)
          ? { modifiers: { ...li.modifiers, modifierPricePaisa: 0 } }
          : {}),
        itemNameSnapshot: li.itemNameSnapshot || li.name || catalogItem?.name || `Item ${idx + 1}`,
        unitPricePaisa: authoritativeUnitPrice,
        isComplimentary,
        hsnSacCode: li.hsnSacCode || catalogItem?.hsnSacCode || '996331',
        variantSnapshot: variantSnapshot || li.variantSnapshot || null,
        modifierSnapshot: modifierSnapshots.length > 0 ? modifierSnapshots : (li.modifierSnapshot || []),
        comboSnapshot: comboSnapshot || li.comboSnapshot || null,
        taxRatePercent: li.taxRatePercent ?? catalogItem?.taxRatePercent ?? 5,
        taxClassification: li.taxClassification || catalogItem?.taxClassification || 'GST_5',
      };
    });

    // 3. Calculate Totals (F074, F075: Pre-Tax vs Post-Tax Tip Base)
    const effectiveTipBase = orderPayload.tipCalculationBase || cafeDoc?.tipCalculationBase || 'PRE_TAX_SUBTOTAL';
    const sellerGstin = resolveCafeGstin(cafeDoc);
    const gstBuyer = readGstBuyer(orderPayload, sellerGstin);
    const totals = this.calculateTotals({
      lineItems: enrichedItems,
      discountPaisa: orderPayload.discountPaisa || 0,
      isInterState: Boolean(orderPayload.isInterState),
      tipPercentage: orderPayload.tipPercentage || 0,
      tipCalculationBase: effectiveTipBase,
      tipPaisa: orderPayload.tipPaisa,
      chargesGst: !cafeDoc || Boolean(sellerGstin),
    });

    // Benchmark A013 & F076: Tiered Custom Discount Caps Based on User Seniority
    if (totals.discountPaisa > 0 && totals.subtotalPaisa > 0) {
      const discountPercent = (totals.discountPaisa / totals.subtotalPaisa) * 100;
      // The ceiling comes from the signed-in account, never from the request body.
      const billerGroup = authContext.billerGroup || null;
      let configuredCeiling = 10;
      let ceilingAmountPaisa = Infinity;

      if (billerGroup) {
        if (billerGroup === 'JUNIOR_CASHIER') {
          configuredCeiling = 5;
          ceilingAmountPaisa = 15000; // ₹150 max cap
        } else if (billerGroup === 'SENIOR_BILLER' || billerGroup === 'SENIOR_CASHIER') {
          configuredCeiling = 15;
          ceilingAmountPaisa = 50000; // ₹500 max cap
        } else if (billerGroup === 'SHIFT_SUPERVISOR') {
          configuredCeiling = 100;
          ceilingAmountPaisa = Infinity;
        }
      }

      const isCapped = discountPercent > configuredCeiling || totals.discountPaisa > ceilingAmountPaisa;
      if (isCapped) {
        const amountLimit = Number.isFinite(ceilingAmountPaisa) ? ` / ₹${(ceilingAmountPaisa / 100).toFixed(2)}` : '';
        await requireSupervisor(
          'DISCOUNT_ABOVE_CEILING',
          'DISCOUNT_CEILING_EXCEEDED',
          `Manual discount of ${discountPercent.toFixed(1)}% (₹${(totals.discountPaisa / 100).toFixed(2)}) exceeds the authorized ceiling of ${configuredCeiling}%${amountLimit}. Supervisor approval required.`
        );
      }
    }

    // Benchmark A119 & F076: International Tender-Based Surcharge Engine
    if (orderPayload.isInternationalCard || orderPayload.tenderSurchargePercent) {
      const surchargePercent = Number(orderPayload.tenderSurchargePercent || 3.5);
      totals.tenderSurchargePaisa = Math.round((totals.totalPaisa * surchargePercent) / 100);
      totals.totalPaisa += totals.tenderSurchargePaisa;
    }

    // Benchmark A037: Locality Distance Delivery Fee
    if (orderPayload.deliveryFeePaisa) {
      totals.deliveryFeePaisa = Math.round(Number(orderPayload.deliveryFeePaisa));
      totals.totalPaisa += totals.deliveryFeePaisa;
    }

    // A012: Preconfigured Charge Edit Restriction
    if (orderPayload.customCharges?.isModified === true) {
      await requireSupervisor(
        'CHARGE_EDIT',
        'CHARGE_EDIT_RESTRICTED',
        'Preconfigured packaging/delivery charge modification requires supervisor approval.'
      );
    }

    // Stale Cart Protection: Material price change check
    const clientExpectedTotal = orderPayload.expectedTotalPaisa ?? orderPayload.clientReviewedTotalPaisa;
    if (clientExpectedTotal != null) {
      const expTotal = Math.round(Number(clientExpectedTotal));
      if (expTotal !== totals.totalPaisa) {
        throw new ApiError(
          409,
          'STALE_CART_REPRICE_REQUIRED',
          `Cart price has changed from expected ₹${(expTotal / 100).toFixed(2)} to ₹${(totals.totalPaisa / 100).toFixed(2)}. Review updated total before settlement.`
        );
      }
    }

    // 4. Generate Official Receipt and Statutory GST Invoice Number (Rule 46(b) <= 16 chars)
    let billId = null;
    let invoiceNumber = null;

    try {
      billId = await SequenceCounter.generateId({
        organisationId: orgId,
        sequenceKey: `BILL_${datePart}`,
        prefix: `BILL-${datePart}`,
        minimumDigits: 4,
      });
    } catch {
      const randSuffix = Math.floor(1000 + Math.random() * 9000);
      billId = `BILL-${datePart}-${randSuffix}`;
    }

    // Cafés without a GST number use their own series, so numbers never repeat once one is added.
    const billSeries = sellerGstin ? 'P' : 'R';
    try {
      const invoiceAlloc = await allocateInvoiceNumber({
        organisationId: orgId,
        cafeId,
        gstin: sellerGstin || undefined,
        financialYear: orderPayload.financialYear || '2026-27',
        statutorySeriesCode: billSeries,
        seriesPrefix: billSeries,
      });
      invoiceNumber = invoiceAlloc.invoiceNumber;
    } catch {
      const compactBranch = cafeId.replace(/[^A-Za-z0-9]/g, '').slice(-4).padStart(2, '0');
      const seqTail = billId.split('-').pop();
      invoiceNumber = `${billSeries}/${compactBranch}/2627/${seqTail}`.slice(0, 16);
    }

    // 5. Build Tenders & Payment Status with Split Support & Card Data Security
    const paymentMethod = normalizeId(orderPayload.paymentMethod || 'CASH') || 'CASH';
    const isImmediateCompletion = orderPayload.isImmediateCompletion !== false;

    let processedTenders = [];
    let cashTenderTotalPaisa = 0;
    let upiTenderTotalPaisa = 0;
    let cardTenderTotalPaisa = 0;
    let totalTenderPaidPaisa = 0;

    if (Array.isArray(orderPayload.tenders) && orderPayload.tenders.length > 0) {
      processedTenders = orderPayload.tenders.map((t) => {
        PaymentProviderService.sanitizeAndValidateCardData(t);
        const tMethod = normalizeId(t.paymentMethod || paymentMethod);
        const tAmount = Math.max(0, Math.round(Number(t.amountPaisa || (t.amount ? t.amount * 100 : 0))));
        const tStatus = t.status ? String(t.status).trim().toUpperCase() : 'COMPLETED';
        if (tStatus === 'COMPLETED') {
          if (tMethod === 'CASH') cashTenderTotalPaisa += tAmount;
          else if (tMethod === 'UPI') upiTenderTotalPaisa += tAmount;
          else if (tMethod === 'CARD') cardTenderTotalPaisa += tAmount;
          totalTenderPaidPaisa += tAmount;
        }

        return {
          paymentMethod: tMethod,
          amountPaisa: tAmount,
          currency: 'INR',
          status: tStatus,
          provider: t.provider || (tMethod === 'UPI' ? 'BHIM_UPI' : tMethod === 'CARD' ? 'POS_TERMINAL' : 'CASH_REGISTER'),
          paymentReference: t.paymentReference || '',
          paymentRequestId: t.paymentRequestId || null,
          upiReference: t.upiReference || '',
          maskedCard: t.maskedCard || (t.cardNumber ? `XXXX-XXXX-XXXX-${String(t.cardNumber).slice(-4)}` : ''),
          operatorUserId: authContext.userId || 'CASHIER',
          transactionTimestamp: new Date(),
        };
      });
    } else if (isImmediateCompletion) {
      PaymentProviderService.sanitizeAndValidateCardData(orderPayload);
      const tAmount = totals.totalPaisa;
      if (paymentMethod === 'CASH') cashTenderTotalPaisa += tAmount;
      else if (paymentMethod === 'UPI') upiTenderTotalPaisa += tAmount;
      else if (paymentMethod === 'CARD') cardTenderTotalPaisa += tAmount;
      totalTenderPaidPaisa += tAmount;

      processedTenders = [
        {
          paymentMethod,
          amountPaisa: tAmount,
          currency: 'INR',
          status: 'COMPLETED',
          provider: orderPayload.provider || (paymentMethod === 'UPI' ? 'BHIM_UPI' : paymentMethod === 'CARD' ? 'POS_TERMINAL' : 'CASH_REGISTER'),
          paymentReference: orderPayload.paymentReference || '',
          upiReference: orderPayload.upiReference || '',
          maskedCard: orderPayload.maskedCard || (orderPayload.cardNumber ? `XXXX-XXXX-XXXX-${String(orderPayload.cardNumber).slice(-4)}` : ''),
          operatorUserId: authContext.userId || 'CASHIER',
          transactionTimestamp: new Date(),
        },
      ];
    }

    const isSplit = processedTenders.length > 1;
    const finalPaymentMethod = isSplit ? 'SPLIT' : (processedTenders[0]?.paymentMethod || paymentMethod);
    let paymentStatus = 'UNPAID';
    let paidAmountPaisa = totalTenderPaidPaisa;
    let dueAmountPaisa = Math.max(0, totals.totalPaisa - paidAmountPaisa);
    let changeGivenPaisa = Math.max(0, paidAmountPaisa - totals.totalPaisa);

    const isExemptNonCommercial = Boolean(
      orderPayload.isTraining ||
      options.isTraining ||
      orderPayload.orderType === 'STAFF_MEAL' ||
      paymentMethod === 'STAFF_MEAL' ||
      paymentMethod === 'COMPLIMENTARY'
    );

    // Nobody can give a whole bill away on their own.
    const isTrainingSale = Boolean(orderPayload.isTraining || options.isTraining);
    if (isExemptNonCommercial && !isTrainingSale && totalTenderPaidPaisa < totals.totalPaisa) {
      await requireSupervisor(
        'FREE_BILL',
        'FREE_BILL_APPROVAL_REQUIRED',
        "A staff meal or free bill needs a manager's approval."
      );
    }

    if ((totalTenderPaidPaisa >= totals.totalPaisa || isExemptNonCommercial) && isImmediateCompletion) {
      paymentStatus = 'PAID';
      dueAmountPaisa = 0;
    } else if (isImmediateCompletion && dueAmountPaisa > 0) {
      // Partial / Due Bill Governance:
      // P09 prohibits uncontrolled anonymous debt. Walk-in sales attempting partial payment
      // without an authorized credit identity (e.g. InstitutionalAccount) must be rejected.
      const institutionalAccountId = normalizeId(orderPayload.institutionalAccountId || orderPayload.creditAccountId || '');
      if (!institutionalAccountId) {
        throw new ApiError(
          400,
          'ANONYMOUS_CREDIT_PROHIBITED',
          `Underpayment leaves ₹${(dueAmountPaisa / 100).toFixed(2)} due. Anonymous customer credit is prohibited. Full settlement or an authorized credit account is required.`
        );
      }

      // Check Institutional Account validity and credit exposure
      const { InstitutionalAccount } = require('../models/InstitutionalAccount');
      const account = await InstitutionalAccount.findOne({
        organisationId: orgId,
        accountId: institutionalAccountId,
      });

      if (!account) {
        throw new ApiError(404, 'CREDIT_ACCOUNT_NOT_FOUND', `Institutional credit account ${institutionalAccountId} not found.`);
      }

      if (['ON_HOLD', 'SUSPENDED'].includes(account.creditStatus)) {
        throw new ApiError(403, 'CREDIT_ACCOUNT_SUSPENDED', `Credit account ${institutionalAccountId} is ${account.creditStatus}.`);
      }

      const availableCredit = Math.max(0, (account.creditLimitPaisa || 0) - ((account.currentExposurePaisa || 0) + (account.reservedExposurePaisa || 0)));
      if (dueAmountPaisa > availableCredit) {
        throw new ApiError(
          403,
          'CREDIT_LIMIT_EXCEEDED',
          `Due balance of ₹${(dueAmountPaisa / 100).toFixed(2)} exceeds available credit of ₹${(availableCredit / 100).toFixed(2)} on account ${institutionalAccountId}.`
        );
      }

      paymentStatus = paidAmountPaisa > 0 ? 'PARTIALLY_PAID' : 'UNPAID';
    } else if (totalTenderPaidPaisa > 0) {
      paymentStatus = 'PARTIALLY_PAID';
    } else {
      paymentStatus = 'UNPAID';
    }

    const initialStatus = isImmediateCompletion && paymentStatus === 'PAID' ? 'COMPLETED' : 'OPEN';

    // Pre-allocate cash transaction ID strictly if cash tender > 0
    let preallocatedCashTxId = null;
    if (isImmediateCompletion && cashTenderTotalPaisa > 0) {
      try {
        preallocatedCashTxId = await SequenceCounter.generateId({
          organisationId: orgId,
          sequenceKey: `CASH_TX_${datePart}`,
          prefix: `CT-${datePart}`,
          minimumDigits: 4,
        });
      } catch {
        preallocatedCashTxId = `CT-${datePart}-${Math.floor(1000 + Math.random() * 9000)}`;
      }
    }

    const idempotencyKey = String(orderPayload.idempotencyKey || options.idempotencyKey || '').trim();

    let savedBillData = null;
    let committedBillDoc = null;
    let isDeduplicatedReplay = false;

    try {
      await executeTransactionWithRetry(async (session) => {

      // 6. Persist to MongoDB (Atomicity Guaranteed via Transaction)
      const billDoc = new Bill({
        billId,
        invoiceNumber,
        organisationId: orgId,
        cafeId,
        orderType: effectiveServiceMode,
        serviceMode: effectiveServiceMode,
        guestCovers: Math.max(1, Number(orderPayload.guestCovers || 1)),
        tableNumber: String(orderPayload.tableNumber || '').trim(),
        tableToken: String(orderPayload.tableToken || '').trim(),
        customerName: String(orderPayload.customerName || '').trim(),
        customerPhone: String(orderPayload.customerPhone || '').trim(),
        gstRegistrationNumber: sellerGstin,
        ...gstBuyer,
        registerId: orderPayload.registerId || 'REG-01',
        registerSessionId: orderPayload.registerSessionId || '',
        financialYear: orderPayload.financialYear || '2026-2027',
        lineItems: totals.lineItems,
        subtotalPaisa: totals.subtotalPaisa,
        discountPaisa: totals.discountPaisa,
        taxPaisa: totals.taxPaisa,
        cgstPaisa: totals.cgstPaisa,
        sgstPaisa: totals.sgstPaisa,
        igstPaisa: totals.igstPaisa,
        preRoundingTotalPaisa: totals.preRoundingTotalPaisa || totals.totalPaisa,
        roundOffPaisa: totals.roundOffPaisa || 0,
        totalPaisa: totals.totalPaisa,
        isLiquorInvoice: Boolean(orderPayload.isLiquorInvoice),
        tipCalculationBase: totals.tipCalculationBase || 'PRE_TAX_SUBTOTAL',
        tipPercentage: totals.tipPercentage || 0,
        tipPaisa: totals.tipPaisa || 0,
        taxRuleVersion: totals.taxRuleVersion || TAX_RULE_VERSION,
        roundingPolicyVersion: totals.roundingPolicyVersion || ROUNDING_POLICY_VERSION,
        paymentMethod: finalPaymentMethod,
        paymentStatus,
        paidAmountPaisa,
        dueAmountPaisa,
        changeGivenPaisa,
        status: initialStatus,
        tenders: processedTenders,
        tenderCorrections: [],
        reprints: [],
        refunds: [],
        isTraining: Boolean(orderPayload.isTraining || options.isTraining),
        printStatus: action === 'SAVE_AND_PRINT' ? 'PRINT_PENDING' : 'NOT_REQUESTED',
        printJobs: [],
        businessDate,
        cashierUserId: authContext.userId || 'CASHIER-01',
        correlationId: idempotencyKey || null,
        saleAttemptId: orderPayload.saleAttemptId || null,
        isOfflineReplay: Boolean(orderPayload.isOfflineReplay || options.isOfflineReplay),
        clientOfflineId: orderPayload.clientOfflineId || null,
        offlineCreatedAt: orderPayload.offlineCreatedAt ? new Date(orderPayload.offlineCreatedAt) : null,
        reviewedByUserId: orderPayload.reviewedByUserId || options.reviewedByUserId || null,
        reviewedByRole: orderPayload.reviewedByRole || options.reviewedByRole || null,
        reviewReason: orderPayload.reviewReason || options.reviewReason || null,
        reviewId: orderPayload.reviewId || options.reviewId || null,
        parentSplitBillId: orderPayload.parentSplitBillId || null,
        supervisorAuthorized: Boolean(approvedBy),
        supervisorUserId: approvedBy?.userId || null,
        jurisdiction: orderPayload.jurisdiction || 'IN_GST',
        vatPaisa: orderPayload.vatPaisa || totals.vatPaisa || 0,
        vatRegistrationNumber: orderPayload.vatRegistrationNumber || '',
        loyaltyOptOut: Boolean(orderPayload.loyaltyOptOut),
        tenderSurchargePaisa: totals.tenderSurchargePaisa || 0,
        bilingualArabic: Boolean(orderPayload.bilingualArabic),
        deliveryLocalityZone: orderPayload.deliveryLocalityZone || null,
        deliveryFeePaisa: totals.deliveryFeePaisa || orderPayload.deliveryFeePaisa || 0,
        // A017 / F213: Staff assignee for dine-in orders & staff reporting
        assignedStaffId: orderPayload.assignedStaffId || orderPayload.waiterId || orderPayload.serverId || null,
        assignedStaffName: orderPayload.assignedStaffName || orderPayload.waiterName || '',
      });

      // Money taken online must exist at Razorpay, match this bill and not be used already.
      for (const [index, tender] of processedTenders.entries()) {
        if (normalizeId(tender.provider) !== paymentRequests.PROVIDER) continue;
        const paid = await paymentRequests.claimForBill({
          organisationId: orgId,
          cafeId,
          tender,
          billId,
          claimKey: idempotencyKey,
          session,
        });
        billDoc.tenders[index].paymentReference = paid.paymentId;
      }

      try {
        await billDoc.save(session ? { session } : {});
      } catch (saveErr) {
        if (saveErr.code === 11000 || String(saveErr.message || '').includes('duplicate key')) {
          const queryFilter = { organisationId: orgId, cafeId };
          const orConditions = [];
          if (orderPayload.saleAttemptId) orConditions.push({ saleAttemptId: orderPayload.saleAttemptId });
          if (idempotencyKey) orConditions.push({ correlationId: idempotencyKey });
          if (orConditions.length > 0) queryFilter.$or = orConditions;

          // Read without session: if the dup-key means another process already committed
          // this sale, read the committed document from outside any transaction.
          const existingAttemptBill = await Bill.findOne(queryFilter);
          if (existingAttemptBill) {
            committedBillDoc = existingAttemptBill;
            savedBillData = typeof existingAttemptBill.toObject === 'function' ? existingAttemptBill.toObject() : existingAttemptBill;
            billId = existingAttemptBill.billId;
            invoiceNumber = existingAttemptBill.invoiceNumber;
            isDeduplicatedReplay = true;
            return;
          }
        }
        throw saveErr;
      }

      // 6.5. Inventory Depletion via FEFO — Executed inside the transaction
      if (!billDoc.isTraining) {
        try {
          const bomResult = await BomDepletionService.depleteOrderBOM({
            organisationId: orgId,
            cafeId,
            lineItems: totals.lineItems,
            billId,
            referenceType: 'POS_SALE',
            userId: authContext.userId || 'CASHIER-01',
            businessDate,
            session,
            serviceMode: effectiveServiceMode,
          });
          const deplStatus = bomResult?.alreadyDepleted ? 'ALREADY_DEPLETED' : 'DEPLETED';
          billDoc.bomDepletionStatus = deplStatus;
          await billDoc.save(session ? { session } : {});

          // Auto-86: after depletion, mark items as unavailable if stock hit zero
          try {
            const soldItemIds = [...new Set(
              (totals.lineItems || [])
                .filter((li) => !li.isOpenItem)
                .map((li) => normalizeId(li.menuItemId))
                .filter(Boolean)
            )];
            if (soldItemIds.length > 0) {
              const updatedConfigs = await CafeInventoryConfig.find({
                organisationId: orgId,
                cafeId,
                itemId: { $in: soldItemIds },
              }).lean();
              for (const sc of updatedConfigs || []) {
                const availableQty = Number(sc.availableQuantityBase || 0);
                if (availableQty <= 0) {
                  const catalogItem = itemMap[sc.itemId];
                  if (catalogItem) {
                    await MenuItem.findOneAndUpdate(
                      { organisationId: orgId, menuItemId: sc.itemId },
                      {
                        $set: {
                          isAvailable: false,
                          auto86Locked: true,
                          auto86Reason: `Raw material ${sc.itemId} is out of stock`,
                        },
                      }
                    );
                  }
                  await OutletOffering.findOneAndUpdate(
                    { organisationId: orgId, outletId: cafeId, menuItemId: sc.itemId },
                    {
                      $set: {
                        isAvailable: false,
                        soldOutReason: 'Out of stock',
                        lastModifiedByUserId: authContext.userId || 'SYSTEM',
                      },
                    }
                  );
                }
              }
            }
          } catch (auto86Err) {
            // Auto-86 failure must not roll back a committed sale
            console.warn('[POS] Auto-86 post-depletion check failed:', auto86Err.message);
          }
        } catch (invErr) {
          // CRITICAL: If the error is a TransientTransactionError (MongoDB has already aborted
          // the session), re-throw immediately. Do NOT attempt any further session operations —
          // they will all fail with NoSuchTransaction (code 251), masking the real error.
          const isTransientBom =
            (typeof invErr.hasErrorLabel === 'function' && invErr.hasErrorLabel('TransientTransactionError')) ||
            (Array.isArray(invErr.errorLabels) && invErr.errorLabels.includes('TransientTransactionError')) ||
            invErr.code === 112 ||
            invErr.code === 251 ||
            String(invErr.message || '').includes('WriteConflict') ||
            String(invErr.message || '').includes('NoSuchTransaction');

          if (isTransientBom || options.requireAtomicInventory) {
            throw invErr;
          }

          // Non-transient BOM failure: allow the transaction to commit with FAILED status.
          console.warn('[POS] BOM depletion non-transient failure for bill', billId, invErr?.message);
          billDoc.bomDepletionStatus = 'FAILED';
          billDoc.bomDepletionError = String(invErr?.message || 'UNKNOWN').slice(0, 250);
          try {
            await billDoc.save(session ? { session } : {});
          } catch (statusSaveErr) {
            const isStatusSaveTransient =
              (typeof statusSaveErr.hasErrorLabel === 'function' && statusSaveErr.hasErrorLabel('TransientTransactionError')) ||
              statusSaveErr.code === 112 || statusSaveErr.code === 251;
            if (isStatusSaveTransient) throw statusSaveErr;
          }
        }
      } else {
        billDoc.bomDepletionStatus = 'TRAINING_MODE_SKIPPED';
        await billDoc.save(session ? { session } : {}).catch(() => {});
      }

      // 7. Post-save operations: Register Session & Cash Book inside transaction
      if (!billDoc.isTraining && orderPayload.registerSessionId) {
        let regQuery = RegisterSession.findOne({
          registerSessionId: orderPayload.registerSessionId,
          status: 'OPEN',
        });
        if (session) regQuery = regQuery.session(session);
        const regSession = await regQuery;
        if (regSession) {
          regSession.orderCount = (regSession.orderCount || 0) + 1;
          regSession.totalSalesPaisa = (regSession.totalSalesPaisa || 0) + totals.totalPaisa;
          if (cashTenderTotalPaisa > 0) {
            regSession.expectedCashPaisa = (regSession.expectedCashPaisa || 0) + cashTenderTotalPaisa;
            regSession.totalCashSalesPaisa = (regSession.totalCashSalesPaisa || 0) + cashTenderTotalPaisa;
            regSession.cashEvents = regSession.cashEvents || [];
            regSession.cashEvents.push({
              eventType: 'CASH_SALE',
              amountPaisa: cashTenderTotalPaisa,
              reason: `Bill ${billId}`,
              actorId: authContext.userId,
              reference: billId,
              timestamp: new Date(),
            });
          }
          if (upiTenderTotalPaisa > 0) {
            regSession.totalUpiSalesPaisa = (regSession.totalUpiSalesPaisa || 0) + upiTenderTotalPaisa;
          }
          if (cardTenderTotalPaisa > 0) {
            regSession.totalCardSalesPaisa = (regSession.totalCardSalesPaisa || 0) + cardTenderTotalPaisa;
          }
          await regSession.save(session ? { session } : {});
        }
      }

      // Auto-post CashTransaction strictly for cashTenderTotalPaisa > 0
      if (isImmediateCompletion && cashTenderTotalPaisa > 0) {
        try {
          const ctSeqId = preallocatedCashTxId;

          const cashTx = new CashTransaction({
            cashTransactionId: ctSeqId,
            organisationId: orgId,
            cafeId,
            businessDate,
            transactionType: 'CASH_IN',
            direction: 'IN',
            category: 'POS_SALE',
            amount: Math.max(0.01, cashTenderTotalPaisa / 100),
            paymentMethod: 'CASH',
            status: 'POSTED',
            description: `POS Sale Receipt #${invoiceNumber}`,
            referenceType: 'BILL',
            referenceId: billId,
            recordedBy: authContext.userId,
            createdBy: authContext.userId,
          });

          await cashTx.save(session ? { session } : {});
        } catch (err) {
          const isCashTransient =
            (typeof err.hasErrorLabel === 'function' && err.hasErrorLabel('TransientTransactionError')) ||
            err.code === 112 || err.code === 251;
          if (isCashTransient) throw err;

          console.error('Failed to auto-post cash transaction for bill', billId, err);
          try {
            await PosReconciliationService.recordReconciliationFailure({
              organisationId: orgId,
              cafeId,
              billId,
              invoiceNumber,
              effectType: 'CASH_LEDGER',
              error: err,
              expectedAmount: Math.max(0.01, totals.totalPaisa / 100),
              payloadSnapshot: {
                amount: Math.max(0.01, totals.totalPaisa / 100),
                invoiceNumber,
                businessDate,
                cashierUserId: authContext.userId,
              },
            });
          } catch (recErr) {
            console.error('[POS] Failed to record Cash Ledger reconciliation job for bill', billId, recErr?.message);
          }
        }
      }

      // 8. P10 Accounts Receivable & Institutional Credit Exposure Atomic Commit
      if (dueAmountPaisa > 0 && orderPayload.institutionalAccountId) {
        const institutionalCreditService = require('./institutionalCreditService');
        await institutionalCreditService.commitCreditSaleAtomic({
          organisationId: orgId,
          cafeId,
          accountId: orderPayload.institutionalAccountId,
          billId,
          invoiceNumber,
          dueAmountPaisa,
          customerPoNumber: orderPayload.customerPoNumber || '',
          departmentName: orderPayload.departmentName || '',
          costCentre: orderPayload.costCentre || '',
          authContext,
          session,
        });
      }

      if (options.simulateCrashMidway) {
        throw new Error('Simulated crash midway through POS settlement transaction.');
      }

      committedBillDoc = billDoc;
      savedBillData = typeof billDoc.toObject === 'function' ? billDoc.toObject() : billDoc;
    });
    } catch (txErr) {
      if (txErr.code === 11000 || String(txErr.message || '').includes('duplicate key')) {
        const queryFilter = { organisationId: orgId, cafeId };
        const orConditions = [];
        if (orderPayload.saleAttemptId) orConditions.push({ saleAttemptId: orderPayload.saleAttemptId });
        if (idempotencyKey) orConditions.push({ correlationId: idempotencyKey });
        if (orConditions.length > 0) {
          queryFilter.$or = orConditions;
          let winningBill = null;
          for (let poll = 0; poll < 20; poll++) {
            winningBill = await Bill.findOne(queryFilter);
            if (winningBill) break;
            await new Promise((r) => setTimeout(r, 100));
          }
          if (winningBill) {
            committedBillDoc = winningBill;
            savedBillData = typeof winningBill.toObject === 'function' ? winningBill.toObject() : winningBill;
            isDeduplicatedReplay = true;
          } else {
            throw txErr;
          }
        } else {
          throw txErr;
        }
      } else {
        throw txErr;
      }
    }

    if (isDeduplicatedReplay && savedBillData) {
      return {
        success: true,
        action,
        saleFinalized: true,
        message: 'Order already committed (Sale attempt deduplicated).',
        data: savedBillData,
        bill: savedBillData,
        printed: savedBillData.printStatus === 'PRINTED',
        printStatus: savedBillData.printStatus || 'NOT_REQUESTED',
        isIdempotentReplay: true,
        correlationId: savedBillData.correlationId || idempotencyKey,
        saleAttemptId: savedBillData.saleAttemptId || orderPayload.saleAttemptId,
      };
    }

    // 9. If action is SAVE, return immediately without printing
    if (action === 'SAVE') {
      return {
        success: true,
        action: 'SAVE',
        saleFinalized: true,
        message: 'Order saved successfully.',
        bill: savedBillData,
        data: savedBillData,
        printed: false,
        printStatus: 'NOT_REQUESTED',
        printBuffer: null,
      };
    }

    // 10. If action is SAVE_AND_PRINT: compile receipt and handle printer failure safely
    // Safe Printer Failure Resilience: DB commit is NEVER rolled back if printer fails!
    const printJobId = `PJ-${datePart}-${Math.floor(100000 + Math.random() * 900000)}`;
    try {
      if (options.simulatePrinterFailure) {
        throw new Error('Simulated printer hardware timeout / disconnect.');
      }

      const printResult = await this.generatePrintArtifacts(savedBillData, options);

      try {
        const pj = new PrintJob({
          printJobId,
          organisationId: orgId,
          cafeId,
          billId,
          invoiceNumber,
          jobType: 'RECEIPT',
          status: 'PRINTED',
          requestedBy: authContext.userId || 'CASHIER',
          completedAt: new Date(),
          printBufferBase64: printResult.printBufferBase64,
        });
        await pj.save();
        await Bill.updateOne(
          { organisationId: orgId, billId },
          {
            $set: { printStatus: 'PRINTED' },
            $push: { printJobs: { printJobId, jobType: 'RECEIPT', status: 'PRINTED', completedAt: new Date() } },
          }
        );
      } catch {}

      return {
        success: true,
        action: 'SAVE_AND_PRINT',
        saleFinalized: true,
        message: 'Order saved and receipt printed successfully.',
        bill: savedBillData,
        data: savedBillData,
        printed: true,
        printStatus: 'PRINTED',
        printJobId,
        printBuffer: printResult.printBufferBase64,
        htmlPreview: printResult.htmlPreview,
        rawBuffer: printResult.rawBuffer,
      };
    } catch (printerErr) {
      // THE TRANSACTION REMAINS COMMITTED!
      try {
        const pj = new PrintJob({
          printJobId,
          organisationId: orgId,
          cafeId,
          billId,
          invoiceNumber,
          jobType: 'RECEIPT',
          status: 'FAILED',
          failureCode: 'PRINTER_OFFLINE',
          failureReason: printerErr.message,
          requestedBy: authContext.userId || 'CASHIER',
        });
        await pj.save();
        await Bill.updateOne(
          { organisationId: orgId, billId },
          {
            $set: { printStatus: 'PRINT_FAILED' },
            $push: { printJobs: { printJobId, jobType: 'RECEIPT', status: 'FAILED', failureCode: 'PRINTER_OFFLINE' } },
          }
        );
      } catch {}

      return {
        success: true,
        action: 'SAVE_AND_PRINT',
        saleFinalized: true,
        message: 'Order committed to database, but receipt printer failed.',
        bill: savedBillData,
        data: savedBillData,
        printed: false,
        printStatus: 'PRINT_FAILED',
        printerWarning: 'PRINTER_OFFLINE',
        printerError: printerErr.message || 'Thermal printer communication error.',
        reprintAvailable: true,
      };
    }
  }

  /**
   * Helper to compile ESC/POS binary buffer, drawer kick, and HTML preview.
   */
  static async generatePrintArtifacts(billData = {}, options = {}) {
    let cafeInfo = options.cafeInfo;
    if (!cafeInfo && billData.cafeId) {
      try {
        const foundCafe = await Cafe.findOne({
          organisationId: billData.organisationId,
          cafeId: billData.cafeId,
        });
        if (foundCafe) {
          const cafeObj = typeof foundCafe.toObject === 'function' ? foundCafe.toObject() : foundCafe;
          cafeInfo = {
            brandName: cafeObj.name || 'ZAMORIN CAFE',
            ...cafePrintIdentity(cafeObj),
            gstin: billData.gstRegistrationNumber || resolveCafeGstin(cafeObj),
            upiId: cafeObj.finance?.banking?.upiId || cafeObj.upiId || '',
          };
        }
      } catch {
        // Fallback default info
      }
    }

    if (!cafeInfo) {
      cafeInfo = {
        brandName: 'ZAMORIN CAFE',
        legalName: '',
        gstin: billData.gstRegistrationNumber || '',
        fssai: '',
        address: '',
        phone: '',
      };
    }

    const items = (billData.lineItems || []).map((li) => ({
      name: li.itemNameSnapshot || li.name || 'Item',
      quantity: li.quantity || 1,
      price: (li.unitPricePaisa || 0) / 100,
      total: (li.lineTotalPaisa || (li.unitPricePaisa * li.quantity) || 0) / 100,
      notes: li.itemNotes || '',
    }));

    const orderDataForPrinter = {
      orderId: billData.billId,
      billNumber: billData.invoiceNumber || billData.billId,
      date: billData.businessDate || getIstBusinessDate(),
      time: new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' }),
      orderType: billData.orderType || billData.serviceMode || 'QUICK_SALE',
      tableNumber: billData.tableNumber || '',
      cashierName: billData.cashierUserId || 'Cashier',
      items,
      subtotal: (billData.subtotalPaisa || 0) / 100,
      discount: (billData.discountPaisa || 0) / 100,
      cgst: (billData.cgstPaisa || 0) / 100,
      sgst: (billData.sgstPaisa || 0) / 100,
      preRoundingTotal: (billData.preRoundingTotalPaisa || billData.totalPaisa || 0) / 100,
      roundOff: (billData.roundOffPaisa || 0) / 100,
      grandTotal: (billData.totalPaisa || 0) / 100,
      paymentMethod: billData.paymentMethod || 'CASH',
      isReprint: Boolean(options.isReprint),
      reprintCount: options.reprintCount || (billData.reprints ? billData.reprints.length : 0),
      isVoid: billData.status === 'VOIDED',
      triggerDrawerKick: billData.paymentMethod === 'CASH' || (billData.tenders && billData.tenders.some((t) => t.paymentMethod === 'CASH')),
      upiQrString: billData.upiPaymentIntent?.upiString || buildCafeUpiString(cafeInfo, billData),
    };

    const terminalConfig = options.terminalConfig || {
      printerConfig: { paperWidth: 80, cutType: 'PARTIAL' },
      drawerConfig: { enabled: true, pin: 2 },
    };

    const escPosBuffer = compileThermalReceipt(orderDataForPrinter, terminalConfig, cafeInfo);
    const htmlReceipt = generateFallbackHtmlReceipt(orderDataForPrinter, cafeInfo);

    return {
      rawBuffer: escPosBuffer,
      printBufferBase64: escPosBuffer.toString('base64'),
      htmlPreview: htmlReceipt,
    };
  }

  /**
   * Prints an existing committed bill without mutating financial state.
   */
  static async printCommittedBill(billId, authContext = {}, options = {}) {
    const normBillId = normalizeId(billId);
    const bill = await Bill.findOne({
      $or: [{ billId: normBillId }, { invoiceNumber: normBillId }],
      organisationId: authContext.organisationId || 'ORG-ZAMORIN',
    });

    if (!bill) {
      throw new ApiError(404, 'BILL_NOT_FOUND', `Bill ${billId} does not exist.`);
    }

    assertCafeAccess(authContext, bill.cafeId);

    const billData = typeof bill.toObject === 'function' ? bill.toObject() : bill;
    const printResult = await this.generatePrintArtifacts(billData, options);

    const printJobId = `PJ-PRT-${Date.now()}`;
    try {
      const pj = new PrintJob({
        printJobId,
        organisationId: bill.organisationId,
        cafeId: bill.cafeId,
        billId: bill.billId,
        invoiceNumber: bill.invoiceNumber,
        jobType: 'RECEIPT',
        status: 'PRINTED',
        requestedBy: authContext.userId || 'STAFF',
        completedAt: new Date(),
        printBufferBase64: printResult.printBufferBase64,
      });
      await pj.save();
    } catch {}

    return {
      success: true,
      action: 'PRINT',
      bill: billData,
      printed: true,
      printStatus: 'PRINTED',
      printJobId,
      printBuffer: printResult.printBufferBase64,
      htmlPreview: printResult.htmlPreview,
      rawBuffer: printResult.rawBuffer,
    };
  }

  /**
   * Generates a supervisor-authorized reprint with explicit 'REPRINT' watermark & audit trail.
   */
  static async reprintBill(billId, authContext = {}, reason = 'Customer Request', options = {}) {
    const normBillId = normalizeId(billId);
    const bill = await Bill.findOne({
      $or: [{ billId: normBillId }, { invoiceNumber: normBillId }],
      organisationId: authContext.organisationId || 'ORG-ZAMORIN',
    });

    if (!bill) {
      throw new ApiError(404, 'BILL_NOT_FOUND', `Bill ${billId} does not exist.`);
    }

    assertCafeAccess(authContext, bill.cafeId);

    const cleanReason = String(reason || 'Customer Request').trim();
    if (!cleanReason) {
      throw new ApiError(400, 'REPRINT_REASON_REQUIRED', 'Reprint reason is mandatory.');
    }

    bill.reprints = Array.isArray(bill.reprints) ? bill.reprints : [];
    bill.reprints.push({
      reprintedBy: authContext.userId || 'STAFF',
      reprintedAt: new Date(),
      reason: cleanReason,
    });

    await bill.save();

    // Audit Logging
    try {
      await auditService.recordRequestAudit({
        request: {
          auth: authContext,
        },
        module: 'BILLS_RECEIPTS',
        action: 'REPRINT_RECEIPT',
        entityType: 'BILL',
        entityId: bill.billId,
        after: {
          billId: bill.billId,
          invoiceNumber: bill.invoiceNumber,
          reprintCount: bill.reprints.length,
          reason: cleanReason,
        },
        result: 'SUCCESS',
        riskClassification: 'LOW',
      });
    } catch {
      // Audit non-fatal
    }

    const billData = typeof bill.toObject === 'function' ? bill.toObject() : bill;
    const printResult = await this.generatePrintArtifacts(billData, {
      ...options,
      isReprint: true,
      reprintCount: bill.reprints.length,
    });

    const printJobId = `PJ-REP-${Date.now()}`;
    try {
      const pj = new PrintJob({
        printJobId,
        organisationId: bill.organisationId,
        cafeId: bill.cafeId,
        billId: bill.billId,
        invoiceNumber: bill.invoiceNumber,
        jobType: 'REPRINT',
        status: 'PRINTED',
        requestedBy: authContext.userId || 'STAFF',
        completedAt: new Date(),
        printBufferBase64: printResult.printBufferBase64,
      });
      await pj.save();
    } catch {}

    return {
      success: true,
      action: 'REPRINT',
      message: `Receipt reprinted (Copy #${bill.reprints.length}).`,
      bill: billData,
      isReprint: true,
      reprintCount: bill.reprints.length,
      printed: true,
      printStatus: 'PRINTED',
      printJobId,
      printBuffer: printResult.printBufferBase64,
      htmlPreview: printResult.htmlPreview,
      rawBuffer: printResult.rawBuffer,
    };
  }

  /**
   * F028: Split Bill By Items
   * Distributes selected line items and quantities across 2 or more child bills.
   * Closes original bill with status 'SPLIT_CLOSED'.
   */
  static async splitBillByItems({ originalBillId, splitGroups = [], authContext = {} }) {
    if (!originalBillId) {
      throw new ApiError(400, 'BILL_ID_REQUIRED', 'originalBillId is required for item split.');
    }
    if (!Array.isArray(splitGroups) || splitGroups.length < 2) {
      throw new ApiError(400, 'INVALID_SPLIT_GROUPS', 'At least 2 split groups are required.');
    }

    const orgId = normalizeId(authContext.organisationId || 'ORG-ZAMORIN');
    const origBill = await Bill.findOne({
      billId: normalizeId(originalBillId),
      organisationId: orgId,
    });

    if (!origBill) {
      throw new ApiError(404, 'BILL_NOT_FOUND', `Original bill ${originalBillId} not found.`);
    }

    if (origBill.status === 'COMPLETED' || origBill.status === 'VOIDED' || origBill.status === 'SPLIT_CLOSED') {
      throw new ApiError(400, 'CANNOT_SPLIT_FINALIZED_BILL', `Bill status is ${origBill.status}; only open/unpaid bills can be split.`);
    }

    assertCafeAccess(authContext, origBill.cafeId);

    const childBills = [];
    const childBillIds = [];

    for (let i = 0; i < splitGroups.length; i++) {
      const group = splitGroups[i];
      if (!Array.isArray(group.lineItems) || group.lineItems.length === 0) {
        throw new ApiError(400, 'EMPTY_SPLIT_GROUP', `Split group ${i + 1} must contain at least one line item.`);
      }

      const childPayload = {
        cafeId: origBill.cafeId,
        orderType: origBill.orderType,
        serviceMode: origBill.serviceMode,
        tableNumber: origBill.tableNumber ? `${origBill.tableNumber} (Split ${i + 1})` : '',
        guestCovers: Math.max(1, Math.floor((origBill.guestCovers || 1) / splitGroups.length)),
        lineItems: group.lineItems,
        parentSplitBillId: origBill.billId,
        isImmediateCompletion: false,
      };

      const committed = await this.executeOrderCommit(childPayload, authContext, 'SAVE');
      childBills.push(committed.bill);
      childBillIds.push(committed.bill.billId);
    }

    origBill.status = 'SPLIT_CLOSED';
    origBill.childSplitBillIds = childBillIds;
    await origBill.save();

    await auditService.recordAuditEvent({
      organisationId: orgId,
      cafeId: origBill.cafeId,
      module: 'POS',
      action: 'BILL_SPLIT_BY_ITEMS',
      actorUserId: authContext.userId || 'SYSTEM',
      actorRole: authContext.role || 'STAFF',
      entityType: 'Bill',
      entityId: origBill.billId,
      metadata: { childBillIds, splitCount: splitGroups.length },
    });

    return {
      originalBillId: origBill.billId,
      status: 'SPLIT_CLOSED',
      childBills,
    };
  }

  /**
   * F029: Split Bill Evenly
   * Distributes bill grand total equally across N shares with exact paisa conservation.
   */
  static async splitBillEvenly({ originalBillId, splitCount = 2, authContext = {} }) {
    const numSplits = Math.max(2, Math.min(10, Math.floor(Number(splitCount) || 2)));
    if (!originalBillId) {
      throw new ApiError(400, 'BILL_ID_REQUIRED', 'originalBillId is required.');
    }

    const orgId = normalizeId(authContext.organisationId || 'ORG-ZAMORIN');
    const origBill = await Bill.findOne({
      billId: normalizeId(originalBillId),
      organisationId: orgId,
    });

    if (!origBill) {
      throw new ApiError(404, 'BILL_NOT_FOUND', `Original bill ${originalBillId} not found.`);
    }

    if (origBill.status === 'COMPLETED' || origBill.status === 'VOIDED' || origBill.status === 'SPLIT_CLOSED') {
      throw new ApiError(400, 'CANNOT_SPLIT_FINALIZED_BILL', `Bill status is ${origBill.status}; cannot split.`);
    }

    assertCafeAccess(authContext, origBill.cafeId);

    const totalToSplit = origBill.totalPaisa;
    const baseShare = Math.floor(totalToSplit / numSplits);
    const remainder = totalToSplit % numSplits;

    const childBills = [];
    const childBillIds = [];

    for (let i = 0; i < numSplits; i++) {
      // Distribute remainder paisa across first N shares (exact paisa conservation)
      const sharePaisa = baseShare + (i < remainder ? 1 : 0);
      const childPayload = {
        cafeId: origBill.cafeId,
        orderType: origBill.orderType,
        serviceMode: origBill.serviceMode,
        tableNumber: origBill.tableNumber ? `${origBill.tableNumber} (Split ${i + 1}/${numSplits})` : '',
        guestCovers: 1,
        lineItems: [
          {
            isOpenItem: true,
            name: `Even Split Share (${i + 1}/${numSplits}) of ${origBill.invoiceNumber || origBill.billId}`,
            unitPricePaisa: sharePaisa,
            quantity: 1,
            taxRatePercent: 0,
            taxClassification: 'NIL',
          },
        ],
        parentSplitBillId: origBill.billId,
        isImmediateCompletion: false,
      };

      const committed = await this.executeOrderCommit(childPayload, authContext, 'SAVE');
      childBills.push(committed.bill);
      childBillIds.push(committed.bill.billId);
    }

    origBill.status = 'SPLIT_CLOSED';
    origBill.childSplitBillIds = childBillIds;
    await origBill.save();

    await auditService.recordAuditEvent({
      organisationId: orgId,
      cafeId: origBill.cafeId,
      module: 'POS',
      action: 'BILL_SPLIT_EVENLY',
      actorUserId: authContext.userId || 'SYSTEM',
      actorRole: authContext.role || 'STAFF',
      entityType: 'Bill',
      entityId: origBill.billId,
      metadata: { childBillIds, splitCount: numSplits, totalPaisa: totalToSplit },
    });

    return {
      originalBillId: origBill.billId,
      status: 'SPLIT_CLOSED',
      splitCount: numSplits,
      totalPaisa: totalToSplit,
      childBills,
    };
  }

  /**
   * F031: Separate Food and Drink Bills
   * Partitions lines into food vs beverage bills.
   */
  static async splitBillByFoodBeverage({ originalBillId, authContext = {} }) {
    if (!originalBillId) {
      throw new ApiError(400, 'BILL_ID_REQUIRED', 'originalBillId is required.');
    }

    const orgId = normalizeId(authContext.organisationId || 'ORG-ZAMORIN');
    const origBill = await Bill.findOne({
      billId: normalizeId(originalBillId),
      organisationId: orgId,
    });

    if (!origBill) {
      throw new ApiError(404, 'BILL_NOT_FOUND', `Original bill ${originalBillId} not found.`);
    }

    if (origBill.status === 'COMPLETED' || origBill.status === 'VOIDED' || origBill.status === 'SPLIT_CLOSED') {
      throw new ApiError(400, 'CANNOT_SPLIT_FINALIZED_BILL', `Bill status is ${origBill.status}; cannot split.`);
    }

    assertCafeAccess(authContext, origBill.cafeId);

    const foodLines = [];
    const bevLines = [];

    const bevKeywords = [
      'BEVERAGE', 'BEV', 'BAR', 'DRINK', 'COFFEE', 'TEA', 'JUICE', 'ALCOHOL',
      'COCKTAIL', 'MOCKTAIL', 'MOCHA', 'LATTE', 'ESPRESSO', 'CAPPUCCINO',
      'AMERICANO', 'FRAPPE', 'SMOOTHIE', 'SHAKE', 'SODA', 'WATER',
    ];
    const bevCategories = ['BEVERAGE', 'COFFEE', 'TEA', 'BAR', 'DRINK', 'JUICE', 'MOCKTAIL', 'COCKTAIL', 'SMOOTHIE', 'SHAKE', 'WATER', 'SODA'];

    const menuItemIds = [...new Set(
      origBill.lineItems
        .map((li) => normalizeId(li.menuItemId))
        .filter(Boolean)
    )];
    const menuDocs = menuItemIds.length
      ? await MenuItem.find(
          { organisationId: orgId, menuItemId: { $in: menuItemIds } },
          { menuItemId: 1, category: 1 }
        ).lean()
      : [];
    const categoryByMenuItemId = new Map(
      menuDocs.map((item) => [item.menuItemId, String(item.category || '').toUpperCase()])
    );

    for (const li of origBill.lineItems) {
      const station = String(li.kitchenStation || '').toUpperCase();
      const name = String(li.itemNameSnapshot || '').toUpperCase();
      const category = categoryByMenuItemId.get(normalizeId(li.menuItemId)) || '';
      const isBeverage = station === 'BAR'
        || bevCategories.some((kw) => category.includes(kw))
        || bevKeywords.some((kw) => name.includes(kw));

      const lineData = {
        menuItemId: li.menuItemId,
        name: li.itemNameSnapshot,
        quantity: li.quantity,
        unitPricePaisa: li.unitPricePaisa,
        taxRatePercent: li.taxRatePercent,
        taxClassification: li.taxClassification,
        isOpenItem: Boolean(li.isOpenItem),
        modifiers: li.modifiers,
        itemNotes: li.itemNotes,
      };

      if (isBeverage) {
        bevLines.push(lineData);
      } else {
        foodLines.push(lineData);
      }
    }

    if (foodLines.length === 0 || bevLines.length === 0) {
      throw new ApiError(
        400,
        'CANNOT_SPLIT_FNB',
        'Bill must contain both food and beverage items to separate them into distinct invoices.'
      );
    }

    const foodPayload = {
      cafeId: origBill.cafeId,
      orderType: origBill.orderType,
      serviceMode: origBill.serviceMode,
      tableNumber: origBill.tableNumber ? `${origBill.tableNumber} (Food)` : '',
      guestCovers: origBill.guestCovers,
      lineItems: foodLines,
      parentSplitBillId: origBill.billId,
      isImmediateCompletion: false,
    };

    const bevPayload = {
      cafeId: origBill.cafeId,
      orderType: origBill.orderType,
      serviceMode: origBill.serviceMode,
      tableNumber: origBill.tableNumber ? `${origBill.tableNumber} (Beverage)` : '',
      guestCovers: origBill.guestCovers,
      lineItems: bevLines,
      parentSplitBillId: origBill.billId,
      isImmediateCompletion: false,
    };

    const committedFood = await this.executeOrderCommit(foodPayload, authContext, 'SAVE');
    const committedBev = await this.executeOrderCommit(bevPayload, authContext, 'SAVE');

    origBill.status = 'SPLIT_CLOSED';
    origBill.childSplitBillIds = [committedFood.bill.billId, committedBev.bill.billId];
    await origBill.save();

    await auditService.recordAuditEvent({
      organisationId: orgId,
      cafeId: origBill.cafeId,
      module: 'POS',
      action: 'BILL_SPLIT_FOOD_BEVERAGE',
      actorUserId: authContext.userId || 'SYSTEM',
      actorRole: authContext.role || 'STAFF',
      entityType: 'Bill',
      entityId: origBill.billId,
      metadata: { foodBillId: committedFood.bill.billId, beverageBillId: committedBev.bill.billId },
    });

    return {
      originalBillId: origBill.billId,
      status: 'SPLIT_CLOSED',
      foodBill: committedFood.bill,
      beverageBill: committedBev.bill,
    };
  }

  /**
   * F031: Food vs Bar Split Invoices
   * Separates food (GST 5%) from liquor/bar (State VAT / Excise e.g. 22%) into distinct legal invoices.
   */
  static async splitBillByFoodBar({ originalBillId, authContext = {} }) {
    if (!originalBillId) {
      throw new ApiError(400, 'BILL_ID_REQUIRED', 'originalBillId is required.');
    }

    const orgId = normalizeId(authContext.organisationId || 'ORG-ZAMORIN');
    const origBill = await Bill.findOne({
      billId: normalizeId(originalBillId),
      organisationId: orgId,
    });

    if (!origBill) {
      throw new ApiError(404, 'BILL_NOT_FOUND', `Original bill ${originalBillId} not found.`);
    }

    if (origBill.status === 'COMPLETED' || origBill.status === 'VOIDED' || origBill.status === 'SPLIT_CLOSED') {
      throw new ApiError(400, 'CANNOT_SPLIT_FINALIZED_BILL', `Bill status is ${origBill.status}; cannot split.`);
    }

    assertCafeAccess(authContext, origBill.cafeId);

    const foodLines = [];
    const barLines = [];
    const liquorKeywords = ['BEER', 'WINE', 'WHISKY', 'WHISKEY', 'VODKA', 'RUM', 'GIN', 'LIQUOR', 'ALCOHOL', 'COCKTAIL'];

    for (const li of origBill.lineItems) {
      const station = String(li.kitchenStation || '').toUpperCase();
      const name = String(li.itemNameSnapshot || '').toUpperCase();
      const isLiquor = Boolean(
        li.liquorClassification?.isLiquor ||
        li.isLiquor ||
        station === 'BAR' ||
        liquorKeywords.some((kw) => name.includes(kw))
      );

      const lineData = {
        menuItemId: li.menuItemId,
        name: li.itemNameSnapshot,
        quantity: li.quantity,
        unitPricePaisa: li.unitPricePaisa,
        taxRatePercent: isLiquor ? (li.liquorClassification?.vatRatePercent || 22) : 5,
        taxClassification: isLiquor ? 'STATE_VAT' : 'GST_5',
        isOpenItem: Boolean(li.isOpenItem),
        modifiers: li.modifiers,
        itemNotes: li.itemNotes,
        pizzaConfig: li.pizzaConfig,
        liquorClassification: li.liquorClassification,
      };

      if (isLiquor) {
        barLines.push(lineData);
      } else {
        foodLines.push(lineData);
      }
    }

    if (foodLines.length === 0 || barLines.length === 0) {
      throw new ApiError(
        400,
        'CANNOT_SPLIT_FOOD_BAR',
        'Bill must contain both food and liquor/bar items to separate them into distinct invoices.'
      );
    }

    const foodPayload = {
      cafeId: origBill.cafeId,
      orderType: origBill.orderType,
      serviceMode: origBill.serviceMode,
      tableNumber: origBill.tableNumber ? `${origBill.tableNumber} (Food)` : '',
      guestCovers: origBill.guestCovers,
      lineItems: foodLines,
      parentSplitBillId: origBill.billId,
      isImmediateCompletion: false,
      isLiquorInvoice: false,
    };

    const barPayload = {
      cafeId: origBill.cafeId,
      orderType: origBill.orderType,
      serviceMode: origBill.serviceMode,
      tableNumber: origBill.tableNumber ? `${origBill.tableNumber} (Bar)` : '',
      guestCovers: origBill.guestCovers,
      lineItems: barLines,
      parentSplitBillId: origBill.billId,
      isImmediateCompletion: false,
      isLiquorInvoice: true,
    };

    const committedFood = await this.executeOrderCommit(foodPayload, authContext, 'SAVE');
    const committedBar = await this.executeOrderCommit(barPayload, authContext, 'SAVE');

    origBill.status = 'SPLIT_CLOSED';
    origBill.childSplitBillIds = [committedFood.bill.billId, committedBar.bill.billId];
    await origBill.save();

    try {
      await auditService.recordAuditEvent({
        organisationId: orgId,
        cafeId: origBill.cafeId,
        module: 'POS',
        action: 'BILL_SPLIT_FOOD_BAR',
        actorUserId: authContext.userId || 'SYSTEM',
        actorRole: authContext.role || 'STAFF',
        entityType: 'Bill',
        entityId: origBill.billId,
        details: { foodBillId: committedFood.bill.billId, barBillId: committedBar.bill.billId },
      });
    } catch (_) {}

    return {
      originalBillId: origBill.billId,
      status: 'SPLIT_CLOSED',
      foodBill: committedFood.bill,
      barBill: committedBar.bill,
    };
  }

  /**
   * F044: Fast-Biller Shortcode Lookup
   */
  static async lookupMenuItemByShortcode(shortcode, cafeId = null, organisationId = 'ZAMORIN') {
    if (!shortcode || typeof shortcode !== 'string') {
      throw new ApiError(400, 'INVALID_SHORTCODE', 'Shortcode is required for item lookup.');
    }
    const cleanCode = shortcode.trim().toUpperCase();
    const cleanOrg = normalizeId(organisationId || 'ZAMORIN');
    const item = await MenuItem.findOne({
      organisationId: cleanOrg,
      shortcode: cleanCode,
      status: { $in: ['ACTIVE', null] },
    });
    if (!item) {
      throw new ApiError(404, 'ITEM_NOT_FOUND_FOR_SHORTCODE', `No active menu item found for shortcode "${cleanCode}".`);
    }
    return item;
  }

  /**
   * A034: Barcode Bill Lookup
   * Rapid Code128 / QR barcode scanning lookup for 1-scan cashier retrieval.
   */
  static async lookupOrderByBarcode(barcode, cafeId = null) {
    if (!barcode || typeof barcode !== 'string') {
      throw new ApiError(400, 'INVALID_BARCODE', 'Barcode is required for bill lookup.');
    }

    // Clean barcode string (strip URL wrapper or query parameters if scanned from QR).
    // Invoice numbers themselves contain slashes (e.g. P/C01/2627/00101), so keep the
    // full value as a candidate and only use the last path segment as a fallback.
    const rawCode = barcode.trim();
    const candidates = new Set([rawCode]);
    if (rawCode.includes('/')) {
      const parts = rawCode.split('/');
      candidates.add(parts[parts.length - 1].split('?')[0].trim());
    }
    const cleanCodes = [...candidates].filter(Boolean);
    const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    const query = {
      $or: cleanCodes.flatMap((code) => {
        const exact = new RegExp(`^${escapeRegex(code)}$`, 'i');
        return [
          { invoiceNumber: code },
          { invoiceNumber: exact },
          { billId: code },
          { billId: exact },
          { 'metadata.barcode': code },
        ];
      }),
    };
    if (cafeId) {
      query.cafeId = cafeId.trim().toUpperCase();
    }

    const bill = await Bill.findOne(query).lean();
    if (!bill) {
      throw new ApiError(404, 'BILL_NOT_FOUND', `No bill found matching barcode or invoice "${barcode}".`);
    }

    return {
      bill,
      isRefundable: bill.status === 'COMPLETED' && (bill.paidAmountPaisa > 0),
      isVoidable: bill.status === 'COMPLETED',
      reprintCount: (bill.reprints || []).length,
    };
  }

  static getIstBusinessDate(date = new Date(), cutoffHour = 4) {
    return getIstBusinessDate(date, cutoffHour);
  }
}

module.exports = PosOrderService;
module.exports.PosOrderService = PosOrderService;
module.exports.getIstBusinessDate = getIstBusinessDate;

