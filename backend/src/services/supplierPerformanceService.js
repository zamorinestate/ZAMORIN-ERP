'use strict';

const { PurchaseOrder } = require('../models/PurchaseOrder');

const LOOKBACK_DAYS = 365;

const istDate = (date) => new Date(date).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
const percent = (part, whole) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : null);

/** Every figure stays null until the supplier has delivered something. */
function summariseOrders(orders) {
  let onTime = 0;
  let dated = 0;
  let full = 0;
  let onTimeInFull = 0;
  let received = 0;
  let rejected = 0;
  let leadDays = 0;
  let leadCount = 0;
  let spend = 0;
  const delivered = orders.filter((order) => order.grnReceipts?.length);

  for (const order of delivered) {
    spend += order.totalPaisa || 0;
    const firstReceipt = istDate(order.grnReceipts.reduce((min, grn) => (new Date(grn.receivedAt) < new Date(min) ? grn.receivedAt : min), order.grnReceipts[0].receivedAt));
    const promised = order.supplierConfirmedDeliveryDate || order.expectedDeliveryDate;
    const isOnTime = promised ? firstReceipt <= promised : null;
    const isFull = (order.lineItems || []).every((line) => (line.acceptedReceivedQty || 0) >= (line.orderedQuantityBase || 0));
    if (isOnTime !== null) dated += 1;
    if (isOnTime) onTime += 1;
    if (isFull) full += 1;
    if (isFull && isOnTime !== false) onTimeInFull += 1;
    for (const line of order.lineItems || []) {
      received += (line.acceptedReceivedQty || 0) + (line.rejectedQty || 0);
      rejected += line.rejectedQty || 0;
    }
    if (order.orderDate) {
      leadDays += (Date.parse(firstReceipt) - Date.parse(order.orderDate)) / 86400000;
      leadCount += 1;
    }
  }

  const otifPercent = percent(onTimeInFull, delivered.length);
  const rejectionRatePercent = percent(rejected, received);
  return {
    totalOrdersCount: orders.length,
    deliveredOrdersCount: delivered.length,
    totalSpendPaisa: spend,
    otifPercent,
    onTimeDeliveryPercent: percent(onTime, dated),
    fullDeliveryPercent: percent(full, delivered.length),
    rejectionRatePercent,
    averageLeadTimeDays: leadCount ? Math.round((leadDays / leadCount) * 10) / 10 : null,
  };
}

/** Delivery record of each supplier over the last year, worked out from purchase orders. */
async function getSupplierPerformanceMap({ organisationId, vendorIds }) {
  if (!vendorIds.length) return new Map();
  const since = istDate(Date.now() - LOOKBACK_DAYS * 86400000);
  const orders = await PurchaseOrder.find({
    organisationId,
    vendorId: { $in: vendorIds },
    status: { $nin: ['DRAFT', 'CANCELLED', 'REJECTED'] },
    orderDate: { $gte: since },
  })
    .select('vendorId status totalPaisa orderDate expectedDeliveryDate supplierConfirmedDeliveryDate grnReceipts.receivedAt lineItems.orderedQuantityBase lineItems.acceptedReceivedQty lineItems.rejectedQty')
    .sort({ orderDate: -1 })
    .limit(5000)
    .lean();
  const byVendor = new Map(vendorIds.map((id) => [id, []]));
  for (const order of orders || []) byVendor.get(order.vendorId)?.push(order);
  return new Map([...byVendor].map(([id, list]) => [id, summariseOrders(list)]));
}

module.exports = { getSupplierPerformanceMap, summariseOrders };
