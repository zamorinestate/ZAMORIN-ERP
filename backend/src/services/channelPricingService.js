'use strict';

/**
 * One place for menu, prices and totals of every order that does not start at the till:
 * table QR codes, the waiter app, web orders and phone orders. Totals use the till's own
 * calculation, so the amount a guest is shown is the amount on the bill.
 */

const { MenuItem } = require('../models/MenuItem');
const { OutletOffering } = require('../models/OutletOffering');
const { ModifierGroup } = require('../models/ModifierGroup');
const { OnlineChannelConfig } = require('../models/OnlineChannelConfig');
const { Cafe } = require('../models/Cafe');
const { ApiError } = require('../utils/ApiError');
const { resolveCafeGstin } = require('../utils/cafeTaxIdentity');

const MAX_LINES = 60;
const MAX_QUANTITY = 99;
const OPEN_CAFE_STATUSES_BLOCKED = ['TEMPORARILY_CLOSED', 'CLOSED', 'SUSPENDED', 'ARCHIVED'];

const upper = (value) => String(value ?? '').trim().toUpperCase();

/** Finds a café for a guest, who does not know which organisation it belongs to. */
async function findCafeForGuest(cafeId, organisationId = null) {
  const normCafeId = upper(cafeId);
  if (!normCafeId) throw new ApiError(400, 'CAFE_ID_REQUIRED', 'cafeId is required.');
  const cafe =
    (organisationId && (await Cafe.findOne({ cafeId: normCafeId, organisationId: upper(organisationId) }).lean())) ||
    (await Cafe.findOne({ cafeId: normCafeId }).lean());
  if (!cafe) throw new ApiError(404, 'CAFE_NOT_FOUND', `Café ${normCafeId} not found.`);
  return cafe;
}

function assertCafeTakesOrders(cafe) {
  if (OPEN_CAFE_STATUSES_BLOCKED.includes(cafe?.status)) {
    throw new ApiError(409, 'CAFE_NOT_TAKING_ORDERS', 'This café is not taking orders right now.');
  }
}

/** Channel settings with every value filled in. Fees are zero until the café sets them. */
async function loadChannelSettings({ organisationId, cafeId }) {
  const config = await OnlineChannelConfig.findOne({ organisationId, cafeId }).lean();
  return {
    qrEnabled: config?.qrOrdering?.isEnabled !== false,
    webEnabled: config?.directWeb?.isEnabled !== false,
    webPaused: Boolean(config?.directWeb?.pausedUntil && new Date(config.directWeb.pausedUntil) > new Date()),
    minimumOrderPaisa: config?.directWeb?.minimumOrderPaisa ?? 0,
    packagingFeePaisa: config?.directWeb?.packagingFeePaisa ?? 0,
    deliveryFeePaisa: config?.directWeb?.deliveryFeePaisa ?? 0,
  };
}

function soldOutReason(offering, now = new Date()) {
  if (!offering) return null;
  const until = offering.soldOutUntil ? new Date(offering.soldOutUntil) : null;
  if (until && until > now) return offering.soldOutReason || 'Sold out for now';
  if (offering.isAvailable === false && !until) return offering.soldOutReason || 'Sold out today';
  return null;
}

const CHANNEL_FLAG = { DINE_IN: 'dineIn', DELIVERY: 'delivery', TAKEAWAY: 'takeaway', SCHEDULED_PICKUP: 'takeaway' };

function isOffered(item, offering, cafeId, mode) {
  if (Array.isArray(item.availableCafeIds) && item.availableCafeIds.length > 0 &&
    !item.availableCafeIds.map(upper).includes(cafeId)) return false;
  if (!offering) return true;
  if (offering.isEnabled === false) return false;
  const flag = CHANNEL_FLAG[mode];
  return !(flag && offering.channels && offering.channels[flag] === false);
}

function basePricePaisa(item, offering) {
  return offering?.localPricePaisaOverride ?? item.currentPricePaisa ?? 0;
}

function modifierOptions(group) {
  return group?.modifiers || group?.options || [];
}

/** The menu as a guest or waiter sees it, grouped by category. */
async function getChannelMenu({ organisationId, cafeId, modes }) {
  const [items, offerings] = await Promise.all([
    MenuItem.find({ organisationId, status: 'ACTIVE' }).sort({ category: 1, name: 1 }).limit(1000).lean(),
    OutletOffering.find({ organisationId, outletId: cafeId }).limit(2000).lean(),
  ]);
  const offeringMap = new Map(offerings.map((off) => [off.menuItemId, off]));
  const shown = items.filter((item) =>
    modes.some((mode) => isOffered(item, offeringMap.get(item.menuItemId), cafeId, mode)));

  const groupIds = [...new Set(shown.flatMap((item) => item.modifierGroupIds || []))];
  const groups = groupIds.length
    ? await ModifierGroup.find({ organisationId, modifierGroupId: { $in: groupIds } }).lean()
    : [];
  const groupMap = new Map(groups.map((group) => [group.modifierGroupId, group]));

  const categories = {};
  for (const item of shown) {
    const offering = offeringMap.get(item.menuItemId);
    const reason = soldOutReason(offering);
    const category = item.category || 'OTHER';
    categories[category] = categories[category] || [];
    categories[category].push({
      menuItemId: item.menuItemId,
      name: item.name,
      description: item.description || '',
      imageUrl: item.imageUrl || null,
      pricePaisa: basePricePaisa(item, offering),
      taxRatePercent: item.taxRatePercent ?? 5,
      isVegetarian: !(item.dietaryTags || []).some((tag) => ['NON_VEG', 'CONTAINS_EGG'].includes(tag)),
      isSoldOut: Boolean(reason),
      soldOutReason: reason,
      variants: (item.variants || []).filter((v) => v.isAvailable !== false).map((v) => ({
        variantId: v.variantId,
        name: v.name,
        pricePaisa: v.pricePaisa,
      })),
      modifierGroups: (item.modifierGroupIds || []).map((id) => groupMap.get(id)).filter(Boolean).map((group) => ({
        modifierGroupId: group.modifierGroupId,
        name: group.name,
        minSelections: group.isRequired ? Math.max(1, group.minSelections || 0) : group.minSelections || 0,
        maxSelections: group.maxSelections || 1,
        options: modifierOptions(group).filter((opt) => opt.isAvailable !== false).map((opt) => ({
          modifierId: opt.modifierId,
          name: opt.name,
          pricePaisaDelta: opt.pricePaisaDelta || 0,
        })),
      })),
    });
  }
  return categories;
}

function resolveVariant(item, variantId) {
  if (!variantId) return null;
  const variant = (item.variants || []).find((v) => upper(v.variantId) === upper(variantId));
  if (!variant || variant.isAvailable === false) {
    throw new ApiError(400, 'VARIANT_UNAVAILABLE', `That size of ${item.name} is not available.`);
  }
  return {
    variantId: variant.variantId,
    name: variant.name,
    pricePaisa: variant.pricePaisa,
    recipeMultiplier: variant.recipeQuantityMultiplier || 1,
  };
}

function resolveOptions(item, modifiers, groupMap) {
  const requested = Array.isArray(modifiers) ? modifiers : modifiers?.options || [];
  const allowed = new Set((item.modifierGroupIds || []).map(upper));
  return requested.slice(0, 20).map((choice) => {
    const groupId = upper(choice.modifierGroupId);
    const option = allowed.has(groupId)
      ? modifierOptions(groupMap.get(groupId)).find((opt) => upper(opt.modifierId) === upper(choice.modifierId))
      : null;
    if (!option || option.isAvailable === false) {
      throw new ApiError(400, 'MODIFIER_UNAVAILABLE', `That option for ${item.name} is not available.`);
    }
    return {
      modifierGroupId: groupId,
      modifierId: option.modifierId,
      name: option.name,
      pricePaisaDelta: option.pricePaisaDelta || 0,
      recipeDeltas: option.recipeDeltas || [],
    };
  });
}

/**
 * Prices an order from the menu. Nothing about money is taken from the request.
 * Returns the stored order lines and the totals.
 */
async function priceOrder({
  organisationId,
  cafeId,
  cafe = null,
  lineItems,
  fulfilmentMode = 'DINE_IN',
  packagingFeePaisa = 0,
  deliveryFeePaisa = 0,
}) {
  if (!Array.isArray(lineItems) || lineItems.length === 0) {
    throw new ApiError(400, 'LINE_ITEMS_REQUIRED', 'At least one line item is required.');
  }
  if (lineItems.length > MAX_LINES) {
    throw new ApiError(400, 'TOO_MANY_LINES', `An order can have at most ${MAX_LINES} lines.`);
  }

  const ids = [...new Set(lineItems.map((li) => upper(li.menuItemId || li.itemId)).filter(Boolean))];
  const [items, offerings, sellerCafe] = await Promise.all([
    MenuItem.find({ organisationId, menuItemId: { $in: ids }, status: 'ACTIVE' }).lean(),
    OutletOffering.find({ organisationId, outletId: cafeId, menuItemId: { $in: ids } }).lean(),
    cafe || Cafe.findOne({ organisationId, cafeId }).select('registrations status').lean(),
  ]);
  const itemMap = new Map(items.map((item) => [item.menuItemId, item]));
  const offeringMap = new Map(offerings.map((off) => [off.menuItemId, off]));
  const groupIds = [...new Set(items.flatMap((item) => item.modifierGroupIds || []))];
  const groups = groupIds.length
    ? await ModifierGroup.find({ organisationId, modifierGroupId: { $in: groupIds } }).lean()
    : [];
  const groupMap = new Map(groups.map((group) => [group.modifierGroupId, group]));

  const resolved = lineItems.map((li) => {
    const menuItemId = upper(li.menuItemId || li.itemId);
    const item = itemMap.get(menuItemId);
    if (!item) throw new ApiError(400, 'MENU_ITEM_UNAVAILABLE', `Menu item ${menuItemId || '(blank)'} is not on the menu.`);
    const offering = offeringMap.get(menuItemId);
    if (!isOffered(item, offering, cafeId, fulfilmentMode)) {
      throw new ApiError(400, 'CHANNEL_UNAVAILABLE', `${item.name} is not available for this kind of order.`);
    }
    const reason = soldOutReason(offering);
    if (reason) throw new ApiError(400, 'ITEM_SOLD_OUT', `${item.name} is sold out.`);

    const quantity = Math.floor(Number(li.quantity ?? li.qty ?? 1));
    if (!Number.isFinite(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
      throw new ApiError(400, 'INVALID_QUANTITY', `Quantity for ${item.name} must be from 1 to ${MAX_QUANTITY}.`);
    }

    const variantSnapshot = resolveVariant(item, li.variantId);
    const options = resolveOptions(item, li.modifiers, groupMap);
    const optionsPaisa = options.reduce((sum, opt) => sum + opt.pricePaisaDelta, 0);
    const unitPricePaisa = (variantSnapshot?.pricePaisa ?? basePricePaisa(item, offering)) + optionsPaisa;
    return {
      menuItemId,
      itemNameSnapshot: item.name,
      quantity,
      unitPricePaisa: Math.max(0, unitPricePaisa),
      taxRatePercent: item.taxRatePercent ?? 5,
      taxClassification: item.taxClassification,
      modifiers: options.length ? { options } : {},
      variantSnapshot,
      itemNotes: String(li.itemNotes || li.notes || '').slice(0, 300),
    };
  });

  const packagingPaisa = Math.max(0, Math.round(packagingFeePaisa));
  const totals = calculate([...resolved, ...packagingLines(packagingPaisa)], sellerCafe);
  const packagingLine = packagingPaisa ? totals.lineItems[totals.lineItems.length - 1] : null;
  const foodLines = packagingLine ? totals.lineItems.slice(0, -1) : totals.lineItems;
  const feePaisa = Math.max(0, Math.round(deliveryFeePaisa));

  return {
    lineItems: foodLines.map((line, index) => ({
      menuItemId: line.menuItemId,
      itemNameSnapshot: line.itemNameSnapshot,
      quantity: line.quantity,
      unitPricePaisa: line.unitPricePaisa,
      lineSubtotalPaisa: line.lineSubtotalPaisa,
      taxRatePercent: line.taxRatePercent,
      cgstPaisa: line.cgstPaisa,
      sgstPaisa: line.sgstPaisa,
      lineTotalPaisa: line.lineTotalPaisa,
      modifiers: resolved[index].modifiers,
      variantSnapshot: resolved[index].variantSnapshot,
      itemNotes: resolved[index].itemNotes,
    })),
    pricing: {
      subtotalPaisa: totals.subtotalPaisa - packagingPaisa,
      packagingFeePaisa: packagingPaisa,
      deliveryFeePaisa: feePaisa,
      taxPaisa: totals.taxPaisa,
      roundOffPaisa: totals.roundOffPaisa,
      totalPaisa: totals.totalPaisa + feePaisa,
    },
  };
}

function calculate(lineItems, cafe) {
  const { PosOrderService } = require('./posOrderService');
  return PosOrderService.calculateTotals({
    lineItems,
    chargesGst: !cafe || Boolean(resolveCafeGstin(cafe)),
  });
}

/** Packaging is charged with the food, so it is a line of its own and carries the food's GST. */
function packagingLines(packagingFeePaisa) {
  if (!(packagingFeePaisa > 0)) return [];
  return [{
    isOpenItem: true,
    menuItemId: 'PACKAGING',
    name: 'Packaging charge',
    itemNameSnapshot: 'Packaging charge',
    quantity: 1,
    unitPricePaisa: packagingFeePaisa,
    taxRatePercent: 5,
    taxClassification: 'GST_5',
  }];
}

/** What a guest may see of their own order lines. */
function publicLines(lineItems) {
  return (lineItems || []).map((line) => ({
    ...line,
    modifiers: line.modifiers?.options
      ? { options: line.modifiers.options.map(({ recipeDeltas, ...opt }) => opt) }
      : {},
  }));
}

/**
 * Turns food that was already ordered into a real bill, through the same path as the till:
 * bill number, GST, cash book, till totals and stock all follow.
 */
async function settleIntoBill({
  organisationId,
  cafeId,
  authContext,
  lineItems,
  orderType,
  idempotencyKey,
  paymentMethod = 'CASH',
  paymentReference = '',
  tenders = [],
  packagingFeePaisa = 0,
  deliveryFeePaisa = 0,
  tableNumber = '',
  guestCovers = 1,
  customerName = '',
  customerPhone = '',
  registerSessionId = '',
  discountPaisa = 0,
}) {
  const { PosOrderService } = require('./posOrderService');
  const result = await PosOrderService.processOrder(
    {
      cafeId,
      orderType,
      serviceMode: orderType,
      lineItems: [
        ...lineItems.map((li) => ({
          menuItemId: li.menuItemId,
          itemNameSnapshot: li.itemNameSnapshot,
          quantity: li.quantity,
          unitPricePaisa: li.unitPricePaisa,
          taxRatePercent: li.taxRatePercent,
          modifiers: li.modifiers || {},
          modifierSnapshot: li.modifiers?.options || [],
          variantSnapshot: li.variantSnapshot || null,
          comboSnapshot: li.comboSnapshot || null,
          itemNotes: li.itemNotes || '',
        })),
        ...packagingLines(packagingFeePaisa),
      ],
      deliveryFeePaisa: deliveryFeePaisa || undefined,
      paymentMethod,
      paymentReference,
      tenders: Array.isArray(tenders) && tenders.length ? tenders : undefined,
      tableNumber,
      guestCovers,
      customerName,
      customerPhone,
      registerSessionId,
      discountPaisa,
      idempotencyKey,
    },
    { ...authContext, organisationId },
    'SAVE',
    { idempotencyKey, servedOrder: true }
  );
  return result.bill || result.data;
}

/** "#T5-R2" for the second round of table 5, without doubling the T of a table called T5. */
function tableOrderNumber(tableNumber, roundNumber) {
  const name = String(tableNumber);
  return `#${/^T/i.test(name) ? '' : 'T'}${name}-R${roundNumber}`;
}

module.exports = {
  tableOrderNumber,
  findCafeForGuest,
  assertCafeTakesOrders,
  loadChannelSettings,
  getChannelMenu,
  priceOrder,
  publicLines,
  settleIntoBill,
};
