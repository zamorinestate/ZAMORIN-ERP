'use strict';

/**
 * DIRECT ORDERING SERVICE (P15 CHANNELS & DIRECT ONLINE ORDERING)
 *
 * Implements guest-facing direct web ordering (Takeaway / Delivery):
 *   - Authoritative online menu with channel-specific availability and packaging fees.
 *   - Server-side pricing, minimum order thresholds, and immutable line item snapshots.
 *   - Idempotency and duplicate submission prevention.
 *   - Pickup token allocation and order status lifecycle.
 */

const crypto = require('crypto');
const { ChannelOrder, ORDER_STATUSES, PAYMENT_STATES } = require('../models/ChannelOrder');
const { TableSession } = require('../models/TableSession');
const { PickupToken } = require('../models/PickupToken');
const { ApiError } = require('../utils/ApiError');
const auditService = require('./auditService');
const {
  findCafeForGuest,
  assertCafeTakesOrders,
  loadChannelSettings,
  getChannelMenu,
  priceOrder,
  settleIntoBill,
} = require('./channelPricingService');

function assertCafeAccess(authContext = {}, cafeId) {
  if (!authContext || !authContext.role || authContext.role === 'SYSTEM') return;
  if (authContext.role === 'MASTER' || authContext.role === 'OWNER') return;
  const normCafeId = typeof cafeId === 'string' ? cafeId.trim().toUpperCase() : '';
  if (!normCafeId) return;
  const assigned = Array.isArray(authContext.assignedCafeIds)
    ? authContext.assignedCafeIds.map((c) => String(c).trim().toUpperCase())
    : authContext.primaryCafeId ? [String(authContext.primaryCafeId).trim().toUpperCase()] : [];
  if (!assigned.includes(normCafeId)) {
    throw new ApiError(
      403,
      'CROSS_CAFE_RESOURCE_DENIED',
      'Cross-café access is denied. You are not authorized for the requested café.'
    );
  }
}

/** Keeps the table's own list of rounds, and what it owes, in step with the kitchen order. */
async function updateTableRound(order, status) {
  const roundStatus = {
    PREPARING: 'PREPARING',
    READY_FOR_PICKUP: 'SERVED',
    DISPATCHED: 'SERVED',
    CANCELLED: 'CANCELLED',
    REJECTED: 'CANCELLED',
  }[status];
  if (!roundStatus) return;
  const session = await TableSession.findOne({ sessionId: order.tableSessionId, organisationId: order.organisationId });
  const round = session?.status === 'ACTIVE' && session.rounds.find((r) => r.roundId === order.tableRoundId);
  if (!round || round.status === 'CANCELLED') return;
  round.status = roundStatus;
  if (roundStatus === 'CANCELLED') {
    session.cumulativeTotalPaisa = Math.max(0, (session.cumulativeTotalPaisa || 0) - round.roundTotalPaisa);
  }
  await session.save();
}

class DirectOrderingService {
  /**
   * Retrieves authoritative menu for direct web ordering.
   */
  static async getWebMenu({ cafeId, organisationId = null, modes = null }) {
    if (!cafeId) {
      throw new ApiError(400, 'CAFE_ID_REQUIRED', 'cafeId is required to load web menu.');
    }

    const normCafeId = cafeId.trim().toUpperCase();
    const cafe = await findCafeForGuest(normCafeId, organisationId);

    const settings = await loadChannelSettings({ organisationId: cafe.organisationId, cafeId: normCafeId });
    const categories = await getChannelMenu({
      organisationId: cafe.organisationId,
      cafeId: normCafeId,
      modes: modes || ['TAKEAWAY', 'DELIVERY'],
    });

    return {
      cafe: {
        cafeId: cafe.cafeId,
        name: cafe.name,
        tagline: cafe.tagline || '',
      },
      channelConfig: {
        isEnabled: settings.webEnabled && !settings.webPaused,
        minimumOrderPaisa: settings.minimumOrderPaisa,
        packagingFeePaisa: settings.packagingFeePaisa,
        deliveryFeePaisa: settings.deliveryFeePaisa,
      },
      categories,
    };
  }

  /**
   * Submits a direct web order (Takeaway or Delivery).
   */
  static async submitDirectWebOrder({
    cafeId,
    channel,
    fulfilmentMode = 'TAKEAWAY',
    customer = {},
    lineItems,
    items, // alias accepted from captain app / POS frontend
    paymentMethod = 'CASH',
    paymentReference = '',
    idempotencyKey = null,
    scheduledFor = null,
    organisationId: requestedOrganisationId = null,
    authContext = null,
  }) {
    if (!cafeId) {
      throw new ApiError(400, 'CAFE_ID_REQUIRED', 'cafeId is required.');
    }

    // Accept both 'lineItems' (canonical) and 'items' (captain app / POS frontend)
    const normalizedLineItems = Array.isArray(lineItems) ? lineItems : (Array.isArray(items) ? items : []);

    if (!normalizedLineItems.length) {
      throw new ApiError(400, 'LINE_ITEMS_REQUIRED', 'At least one line item is required.');
    }

    // Customer info is required for delivery/takeaway; optional for dine-in (captain app)
    if (fulfilmentMode !== 'DINE_IN' && (!customer.name || !customer.phone)) {
      throw new ApiError(400, 'CUSTOMER_INFO_REQUIRED', 'Customer name and phone number are required.');
    }

    const normCafeId = cafeId.trim().toUpperCase();
    const cafe = await findCafeForGuest(normCafeId, requestedOrganisationId);
    assertCafeTakesOrders(cafe);
    const organisationId = cafe.organisationId;

    // Without a key from the caller every order is its own order.
    const orderKey = idempotencyKey || `ORD-${normCafeId}-${crypto.randomUUID()}`;

    const existing = await ChannelOrder.findOne({
      organisationId,
      cafeId: normCafeId,
      idempotencyKey: orderKey,
    });
    if (existing) {
      return {
        duplicate: true,
        orderId: existing.orderId,
        orderNumber: existing.orderNumber,
        status: existing.status,
        totalPaisa: existing.pricing.totalPaisa,
        pickupTokenNumber: existing.pickupTokenNumber,
      };
    }

    const settings = await loadChannelSettings({ organisationId, cafeId: normCafeId });
    const isPhone = channel === 'PHONE';
    if (!isPhone && !settings.webEnabled) {
      throw new ApiError(409, 'WEB_ORDERING_OFF', 'Online ordering is switched off for this café.');
    }
    if (!isPhone && settings.webPaused) {
      throw new ApiError(409, 'WEB_ORDERING_PAUSED', 'This café has paused online orders for a short while. Please try again soon.');
    }
    if (fulfilmentMode === 'DELIVERY' && !String(customer.deliveryAddress || '').trim()) {
      throw new ApiError(400, 'DELIVERY_ADDRESS_REQUIRED', 'A delivery address is required.');
    }
    let scheduledAt = null;
    if (scheduledFor) {
      scheduledAt = new Date(scheduledFor);
      const daysAhead = (scheduledAt.getTime() - Date.now()) / 86400000;
      if (Number.isNaN(daysAhead) || daysAhead <= 0 || daysAhead > 60) {
        throw new ApiError(400, 'INVALID_SCHEDULE', 'Choose a time in the next 60 days.');
      }
    }

    const { lineItems: verifiedLineItems, pricing } = await priceOrder({
      organisationId,
      cafeId: normCafeId,
      cafe,
      lineItems: normalizedLineItems,
      fulfilmentMode,
      packagingFeePaisa: fulfilmentMode === 'DINE_IN' ? 0 : settings.packagingFeePaisa,
      deliveryFeePaisa: fulfilmentMode === 'DELIVERY' ? settings.deliveryFeePaisa : 0,
    });
    if (!isPhone && pricing.subtotalPaisa < settings.minimumOrderPaisa) {
      throw new ApiError(
        400,
        'MINIMUM_ORDER_NOT_MET',
        `The minimum order is ₹${(settings.minimumOrderPaisa / 100).toFixed(2)}. This order is ₹${(pricing.subtotalPaisa / 100).toFixed(2)}.`
      );
    }

    const orderTag = isPhone ? 'TEL' : 'WEB';
    const orderId = `ORD-${orderTag}-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const orderNumber = `#${orderTag}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

    // Allocate pickup token if takeaway
    let pickupTokenNumber = null;
    let pickupTokenId = null;
    if (fulfilmentMode === 'TAKEAWAY' || fulfilmentMode === 'SCHEDULED_PICKUP') {
      const count = await PickupToken.countDocuments({
        organisationId,
        cafeId: normCafeId,
        createdAt: { $gte: new Date(new Date().toISOString().slice(0, 10)) },
      });
      pickupTokenNumber = `PK-${String(101 + count)}`;
      pickupTokenId = `TOKN-${orderId}`;

      await PickupToken.create({
        tokenId: pickupTokenId,
        tokenNumber: pickupTokenNumber,
        organisationId,
        cafeId: normCafeId,
        orderReference: orderId,
        channel: 'DIRECT_WEB',
        status: 'QUEUED',
        pickupCounter: 'Express Pickup',
      });
    }

    const channelOrder = await ChannelOrder.create({
      orderId,
      orderNumber,
      organisationId,
      cafeId: normCafeId,
      channel: isPhone ? 'PHONE' : 'DIRECT_WEB',
      fulfilmentMode,
      scheduledFor: scheduledAt,
      customer: {
        name: String(customer.name || 'Walk-in Customer').trim(),
        phone: String(customer.phone || '').replace(/[^0-9]/g, ''),
        email: String(customer.email || '').trim(),
        deliveryAddress: String(customer.deliveryAddress || '').trim(),
      },
      lineItems: verifiedLineItems,
      pricing,
      // No payment gateway confirms a payment here, so it is pending until staff take it.
      paymentState: 'PENDING',
      paymentMethod,
      paymentReference,
      status: 'RECEIVED',
      pickupTokenNumber,
      pickupTokenId,
      idempotencyKey: orderKey,
      lifecycleHistory: [
        {
          status: 'RECEIVED',
          actorUserId: authContext?.userId || 'GUEST_WEB',
          timestamp: new Date(),
          notes: `${isPhone ? 'Phone' : 'Web'} order for ${fulfilmentMode}`,
        },
      ],
    });

    return {
      success: true,
      orderId: channelOrder.orderId,
      orderNumber: channelOrder.orderNumber,
      fulfilmentMode,
      pickupTokenNumber,
      pricing: channelOrder.pricing,
      status: channelOrder.status,
      paymentState: channelOrder.paymentState,
    };
  }

  /**
   * Retrieves public order status without exposing PII.
   */
  static async getDirectOrderStatus({ orderReference }) {
    if (!orderReference) {
      throw new ApiError(400, 'ORDER_REFERENCE_REQUIRED', 'Order reference is required.');
    }

    const order = await ChannelOrder.findOne({
      $or: [{ orderId: orderReference }, { orderNumber: orderReference }],
    }).lean();

    if (!order) {
      throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found.');
    }

    // Return sanitized public tracking representation (NO customer phone or payment refs)
    return {
      orderNumber: order.orderNumber,
      channel: order.channel,
      fulfilmentMode: order.fulfilmentMode,
      status: order.status,
      pickupTokenNumber: order.pickupTokenNumber,
      itemsCount: (order.lineItems || []).length,
      receivedAt: order.receivedAt,
      readyAt: order.readyAt,
    };
  }

  /**
   * Updates channel order lifecycle status (operational action for Cafe Operations).
   */
  static async updateOrderStatus({
    orderId,
    status,
    reason = null,
    cafeId,
    organisationId,
    authContext = {},
  }) {
    assertCafeAccess(authContext, cafeId);

    if (!ORDER_STATUSES.includes(status)) {
      throw new ApiError(400, 'INVALID_ORDER_STATUS', `Status must be one of: ${ORDER_STATUSES.join(', ')}`);
    }

    const normCafeId = cafeId.trim().toUpperCase();
    const order = await ChannelOrder.findOne({
      orderId,
      cafeId: normCafeId,
      organisationId,
    });
    if (!order) {
      throw new ApiError(404, 'ORDER_NOT_FOUND', `Order ${orderId} not found.`);
    }

    if (['COMPLETED', 'CANCELLED', 'REJECTED'].includes(order.status) && order.status !== status) {
      throw new ApiError(409, 'ORDER_ALREADY_CLOSED', `Order ${order.orderNumber} is already ${order.status.toLowerCase()}.`);
    }

    if (status === 'COMPLETED' && order.channel !== 'AGGREGATOR' && !order.canonicalBillId) {
      throw new ApiError(
        409,
        'TAKE_PAYMENT_FIRST',
        order.tableSessionId ? 'Bill the table to finish this order.' : 'Take the payment to finish this order.'
      );
    }

    const actor = authContext.userId || 'STAFF';
    const now = new Date();

    order.status = status;
    if (status === 'ACCEPTED') order.acceptedAt = now;
    if (status === 'READY_FOR_PICKUP') order.readyAt = now;
    if (status === 'DISPATCHED') order.dispatchedAt = now;
    if (status === 'COMPLETED') order.completedAt = now;
    if (status === 'REJECTED') order.rejectionReason = reason || 'Rejected by kitchen';
    if (status === 'CANCELLED') order.cancellationReason = reason || 'Cancelled by staff';

    order.lifecycleHistory.push({
      status,
      actorUserId: actor,
      timestamp: now,
      notes: reason || `Order status updated to ${status}`,
    });

    await order.save();

    if (order.tableRoundId) await updateTableRound(order, status);

    // If order has an associated pickup token, advance pickup token status
    if (order.pickupTokenId) {
      let tokenStatus = 'QUEUED';
      if (['ACCEPTED', 'PREPARING'].includes(status)) tokenStatus = 'PREPARING';
      if (status === 'READY_FOR_PICKUP') tokenStatus = 'READY_FOR_PICKUP';
      if (status === 'COMPLETED') tokenStatus = 'COLLECTED';
      if (['CANCELLED', 'REJECTED'].includes(status)) tokenStatus = 'CANCELLED';

      await PickupToken.updateOne(
        { tokenId: order.pickupTokenId },
        {
          $set: {
            status: tokenStatus,
            readyAt: status === 'READY_FOR_PICKUP' ? now : undefined,
            collectedAt: status === 'COMPLETED' ? now : undefined,
          },
        }
      );
    }

    return order;
  }

  /**
   * Takes the payment for a web or phone order: makes the real bill and closes the order.
   */
  static async settleOrder({ orderId, cafeId, organisationId, authContext = {}, ...payment }) {
    assertCafeAccess(authContext, cafeId);
    const normCafeId = cafeId.trim().toUpperCase();
    const order = await ChannelOrder.findOne({ orderId, cafeId: normCafeId, organisationId });
    if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', `Order ${orderId} not found.`);
    if (order.canonicalBillId) return { order, billId: order.canonicalBillId, alreadySettled: true };
    if (['CANCELLED', 'REJECTED'].includes(order.status)) {
      throw new ApiError(409, 'ORDER_ALREADY_CLOSED', `Order ${order.orderNumber} was ${order.status.toLowerCase()}.`);
    }
    if (order.channel === 'AGGREGATOR') {
      throw new ApiError(409, 'PAID_BY_MARKETPLACE', 'The delivery app pays for this order. Enter its payout under Finance.');
    }
    if (order.tableSessionId) {
      throw new ApiError(409, 'BILL_THE_TABLE', 'This is part of a table. Bill the whole table instead.');
    }

    const bill = await settleIntoBill({
      organisationId,
      cafeId: normCafeId,
      authContext,
      lineItems: order.lineItems,
      orderType: order.fulfilmentMode,
      idempotencyKey: `CHORD-${order.orderId}`,
      packagingFeePaisa: order.pricing?.packagingFeePaisa || 0,
      deliveryFeePaisa: order.pricing?.deliveryFeePaisa || 0,
      customerName: order.customer?.name || '',
      customerPhone: order.customer?.phone || '',
      ...payment,
    });

    order.canonicalBillId = bill.billId;
    order.paymentState = 'PAID';
    order.paymentMethod = bill.paymentMethod;
    await order.save();
    const closed = await this.updateOrderStatus({
      orderId,
      status: 'COMPLETED',
      reason: `Paid with bill ${bill.billId}`,
      cafeId: normCafeId,
      organisationId,
      authContext,
    });
    return { order: closed, bill, billId: bill.billId };
  }
}

module.exports = {
  DirectOrderingService,
};
