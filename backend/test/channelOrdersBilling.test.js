'use strict';

/**
 * Orders that do not start at the till (waiter app, table QR, web, phone) must use the
 * menu's price and end in one real bill for the same amount.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

process.env.NODE_ENV = 'test';
process.env.TEST_MODE = 'true';

const { MenuItem } = require('../src/models/MenuItem');
const { DiningTable } = require('../src/models/DiningTable');
const { Cafe } = require('../src/models/Cafe');
const { Bill } = require('../src/models/Bill');
const { ChannelOrder } = require('../src/models/ChannelOrder');
const { TableService } = require('../src/services/tableService');
const { DirectOrderingService } = require('../src/services/directOrderingService');
const { AggregatorIntakeService } = require('../src/services/aggregatorIntakeService');

const ORG = 'ORG-CHANNELS';
const CAFE = 'ZC-0001';
const scope = { organisationId: ORG, cafeId: CAFE };
const authContext = {
  userId: 'MU-0001', role: 'MASTER', isPrimaryMaster: true, organisationId: ORG, assignedCafeIds: [CAFE], primaryCafeId: CAFE, name: 'Test',
};

test('orders from tables, web and phone become real bills', async (suite) => {
  let replSet;
  let table;

  suite.before(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(replSet.getUri());
    await Promise.all(Object.values(mongoose.models).map((model) => model.createCollection().catch(() => {})));
    await Cafe.create({
      cafeId: CAFE, organisationId: ORG, name: 'Test Cafe', displayName: 'Test Cafe', status: 'ACTIVE', createdBy: 'SYSTEM',
      registrations: { gstin: '32AAPFU0939F1ZV' },
    });
    await MenuItem.create({
      menuItemId: 'MENU-01', organisationId: ORG, name: 'Filter Coffee', nameLower: 'filter coffee', currentPricePaisa: 10000,
      createdByUserId: 'SYSTEM', taxRatePercent: 5, status: 'ACTIVE', category: 'COFFEE',
    });
    table = await TableService.createTable({ tableNumber: 'T-01', section: 'Main', seatingCapacity: 4, ...scope });
  });

  suite.after(async () => {
    await mongoose.disconnect();
    if (replSet) await replSet.stop();
  });

  const addRound = (quantity) => TableService.addItemsToSession({
    tableId: table.tableId, ...scope, authContext, lineItems: [{ menuItemId: 'MENU-01', quantity, unitPricePaisa: 1 }],
  });
  const order = (extra) => DirectOrderingService.submitDirectWebOrder({
    ...scope, authContext, customer: { name: 'Asha', phone: '9000000001' }, lineItems: [{ menuItemId: 'MENU-01', quantity: 2, unitPricePaisa: 1 }], ...extra,
  });

  await suite.test('a waiter round uses the menu price, and a second round is kept', async () => {
    const first = await addRound(1);
    assert.equal(first.session.cumulativeTotalPaisa, 10500);
    const second = await addRound(2);
    assert.equal(second.session.cumulativeTotalPaisa, 31500);
    assert.equal(second.session.rounds.length, 2);
  });

  await suite.test('a table with unpaid items cannot be freed without a bill', async () => {
    await assert.rejects(
      TableService.closeTableSession({ tableId: table.tableId, ...scope, authContext }),
      (err) => err.errorCode === 'TABLE_HAS_UNPAID_ITEMS'
    );
  });

  await suite.test('the table bill is the sum of its rounds', async () => {
    const { bill } = await TableService.closeTableSessionAndBill({ tableId: table.tableId, ...scope, authContext, paymentMethod: 'UPI' });
    const saved = await Bill.findOne({ billId: bill.billId }).lean();
    assert.equal(saved.totalPaisa, 31500);
    assert.ok(saved.invoiceNumber);
    const freed = await DiningTable.findOne({ tableId: table.tableId }).lean();
    assert.equal(freed.activeSessionId, null);
  });

  await suite.test('a phone order is paid once, for the amount that was quoted', async () => {
    const placed = await order({ channel: 'PHONE', fulfilmentMode: 'TAKEAWAY', idempotencyKey: 'TEL-1' });
    await assert.rejects(
      DirectOrderingService.updateOrderStatus({ orderId: placed.orderId, status: 'COMPLETED', ...scope, authContext }),
      (err) => err.errorCode === 'TAKE_PAYMENT_FIRST'
    );
    const before = await Bill.countDocuments();
    const paid = await DirectOrderingService.settleOrder({ orderId: placed.orderId, ...scope, authContext, paymentMethod: 'CASH' });
    assert.equal(paid.bill.totalPaisa, 21000);
    const again = await DirectOrderingService.settleOrder({ orderId: placed.orderId, ...scope, authContext, paymentMethod: 'CASH' });
    assert.equal(again.billId, paid.billId);
    assert.equal(await Bill.countDocuments(), before + 1);
  });

  await suite.test('a web order is never marked paid by the guest', async () => {
    const placed = await order({ fulfilmentMode: 'TAKEAWAY', paymentMethod: 'ONLINE', idempotencyKey: 'WEB-1' });
    const saved = await ChannelOrder.findOne({ orderId: placed.orderId }).lean();
    assert.equal(saved.paymentState, 'PENDING');
  });

  await suite.test('pausing stops web orders but not phone orders', async () => {
    await AggregatorIntakeService.pauseAggregatorStore({ ...scope, durationMinutes: 30 });
    await assert.rejects(
      order({ fulfilmentMode: 'TAKEAWAY', idempotencyKey: 'WEB-2' }),
      (err) => err.errorCode === 'WEB_ORDERING_PAUSED'
    );
    assert.ok((await order({ channel: 'PHONE', fulfilmentMode: 'TAKEAWAY', idempotencyKey: 'TEL-2' })).orderId);
    await AggregatorIntakeService.resumeAggregatorStore(scope);
    assert.ok((await order({ fulfilmentMode: 'TAKEAWAY', idempotencyKey: 'WEB-3' })).orderId);
  });
});
