'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const { denyRoles } = require('../src/middleware/authorize');
const { resolveSingleCafeId } = require('../src/utils/cafeScope');
const { recordTillMovement, getCashBusinessDate } = require('../src/services/cashLedgerService');
const PosOrderService = require('../src/services/posOrderService');
const billController = require('../src/controllers/billController');
const procurementController = require('../src/controllers/procurementController');
const { Bill } = require('../src/models/Bill');
const { Cafe } = require('../src/models/Cafe');
const { CashTransaction } = require('../src/models/CashTransaction');
const { GlobalInventoryItem } = require('../src/models/GlobalInventoryItem');
const { PurchaseOrder } = require('../src/models/PurchaseOrder');
const { RegisterSession } = require('../src/models/RegisterSession');
const { User } = require('../src/models/User');

const ORG = 'ZAMORIN';
const CAFE = 'ZC-0007';
const ADMIN = { organisationId: ORG, userId: 'AD-0001', role: 'CAFE_ADMIN', primaryCafeId: CAFE, assignedCafeIds: [CAFE] };
const MASTER = { organisationId: ORG, userId: 'MU-0001', role: 'MASTER', isPrimaryMaster: true, assignedCafeIds: [] };

async function call(handler, auth, { body = {}, params = {}, method = 'POST' } = {}) {
  const request = { auth, body, params, query: {}, headers: {}, method, get: () => undefined, ip: '127.0.0.1' };
  return new Promise((resolve, reject) => {
    const response = {
      status(code) { this.statusCode = code; return this; },
      json(data) { resolve({ status: this.statusCode || 200, data }); return this; },
    };
    Promise.resolve(handler(request, response, reject)).catch(reject);
  });
}

test('staff and suppliers are refused, managers are let through', () => {
  const outcome = (role) => {
    let result;
    denyRoles('STAFF', 'VENDOR')({ auth: { role } }, {}, (error) => { result = error ? error.statusCode || error.status : 'ok'; });
    return result;
  };
  assert.equal(outcome('STAFF'), 403);
  assert.equal(outcome('VENDOR'), 403);
  assert.equal(outcome('CAFE_ADMIN'), 'ok');
  assert.equal(outcome('MASTER'), 'ok');
});

test('till, free bills, held orders and order changes', async (t) => {
  const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  t.after(async () => { await mongoose.disconnect(); await replSet.stop(); });
  await mongoose.connect(replSet.getUri());
  await Promise.all(Object.values(mongoose.models).map((model) => model.createCollection().catch(() => {})));

  await Cafe.collection.insertOne({ organisationId: ORG, cafeId: CAFE, name: 'Beach', status: 'ACTIVE' });
  await User.collection.insertOne({
    organisationId: ORG, userId: 'MU-0001', name: 'Owner', email: 'm@example.test', role: 'MASTER',
    isPrimaryMaster: true, accountStatus: 'ACTIVE', operatorPinHash: await bcrypt.hash('483920', 4),
  });

  await t.test('a café is never guessed when there is more than one', async () => {
    assert.equal(await resolveSingleCafeId({ auth: ADMIN, method: 'POST' }), CAFE);
    await assert.rejects(resolveSingleCafeId({ auth: ADMIN, method: 'POST' }, 'ZC-0099'), { code: 'CROSS_CAFE_RESOURCE_DENIED' });
    await Cafe.collection.insertOne({ organisationId: ORG, cafeId: 'ZC-0008', name: 'Hill', status: 'ACTIVE' });
    await assert.rejects(resolveSingleCafeId({ auth: MASTER, method: 'POST' }), { code: 'CAFE_ID_REQUIRED' });
  });

  await t.test('cash taken from the till is in the Cash Book, and never more than the till holds', async () => {
    const register = {
      organisationId: ORG, cafeId: CAFE, registerId: 'REG-01', registerSessionId: 'RS-1', cashierUserId: 'AD-0001',
      businessDate: getCashBusinessDate(), status: 'OPEN', openingFloatPaisa: 10000, expectedCashPaisa: 10000, cashEvents: [],
    };
    await RegisterSession.collection.insertOne({ ...register });
    const move = (amountPaisa) => recordTillMovement({
      organisationId: ORG, register, direction: 'OUT', transactionType: 'CASH_OUT', category: 'OTHER',
      amountPaisa, description: 'Milk', userId: 'AD-0001',
    });
    await move(4000);
    await assert.rejects(move(7000));
    assert.equal((await RegisterSession.findOne({ registerSessionId: 'RS-1' }).lean()).expectedCashPaisa, 6000);
    assert.deepEqual((await CashTransaction.find({ cafeId: CAFE }).lean()).map((row) => row.amountPaisa), [4000]);
  });

  await t.test('a staff meal or free bill needs another manager', async () => {
    const sell = (extra) => PosOrderService.processOrder({
      cafeId: CAFE,
      orderType: 'STAFF_MEAL',
      serviceMode: 'STAFF_MEAL',
      paymentMethod: 'STAFF_MEAL',
      lineItems: [{ itemNameSnapshot: 'Tea', unitPricePaisa: 2000, quantity: 1, isOpenItem: true }],
      tenders: [{ paymentMethod: 'STAFF_MEAL', amountPaisa: 0 }],
      isImmediateCompletion: true,
      idempotencyKey: `K-${Math.random()}`,
      ...extra,
    }, ADMIN, 'SAVE');

    await assert.rejects(sell({ discountPaisa: 2000 }), { code: 'DISCOUNT_CEILING_EXCEEDED' });
    await assert.rejects(sell({}), { code: 'FREE_BILL_APPROVAL_REQUIRED' });
    await assert.rejects(sell({ discountPaisa: 2000, supervisorPin: '111111' }), { code: 'SUPERVISOR_PIN_INVALID' });
    await sell({ discountPaisa: 2000, supervisorPin: '483920' });
    const bills = await Bill.find({ cafeId: CAFE }).lean();
    assert.equal(bills.length, 1);
    assert.equal(bills[0].serviceMode, 'STAFF_MEAL');
    assert.equal(bills[0].totalPaisa, 0);
  });

  await t.test('a held order can be thrown away once, and a paid bill cannot', async () => {
    const base = { organisationId: ORG, cafeId: CAFE, totalPaisa: 100, lineItems: [] };
    await Bill.collection.insertMany([
      { ...base, billId: 'B-HELD', status: 'OPEN', paymentStatus: 'UNPAID', isHeld: true },
      { ...base, billId: 'B-PAID', status: 'COMPLETED', paymentStatus: 'PAID', isHeld: false },
    ]);
    const discard = (billId) => call(billController.discardHeldBill, ADMIN, { params: { billId } });
    assert.equal((await discard('B-HELD')).status, 200);
    assert.equal((await Bill.findOne({ billId: 'B-HELD' }).lean()).status, 'VOIDED');
    await assert.rejects(discard('B-HELD'), { code: 'HELD_ORDER_NOT_OPEN' });
    await assert.rejects(discard('B-PAID'), { code: 'HELD_ORDER_NOT_OPEN' });
  });

  await t.test('changing an approved order makes a new version, and received goods lock it', async () => {
    await GlobalInventoryItem.collection.insertOne({
      organisationId: ORG, itemId: 'ITEM-0001', name: 'Milk', baseUnit: 'liter', unitCostPaisa: 5000, status: 'ACTIVE',
    });
    const line = {
      itemId: 'ITEM-0001', itemNameSnapshot: 'Milk', baseUnit: 'liter', orderedQuantityBase: 7,
      receivedQuantityBase: 0, unitPricePaisa: 5000, totalLinePaisa: 35000,
    };
    await PurchaseOrder.create({
      purchaseOrderId: 'PO-1', organisationId: ORG, cafeId: CAFE, vendorId: 'VEN-0001', vendorNameSnapshot: 'Dairy',
      orderDate: '2027-01-02', status: 'APPROVED', currentRevision: 1, activeApprovedRevision: 1,
      lineItems: [line], subtotalPaisa: 35000, totalPaisa: 35000, createdByUserId: 'AD-0001',
      revisions: [{ revisionNumber: 1, status: 'APPROVED', lineItems: [line] }],
    });
    const edit = (quantity) => call(procurementController.editOrder, ADMIN, {
      method: 'PUT',
      params: { purchaseOrderId: 'PO-1' },
      body: { reason: 'More', lineItems: [{ itemId: 'ITEM-0001', orderedQuantityBase: quantity, unitPricePaisa: 5000, receivedQuantityBase: 99 }] },
    });

    await edit(12);
    const changed = await PurchaseOrder.findOne({ purchaseOrderId: 'PO-1' }).lean();
    assert.equal(changed.status, 'SUBMITTED');
    assert.equal(changed.currentRevision, 2);
    assert.equal(changed.activeApprovedRevision, null);
    assert.equal(changed.revisions[0].status, 'SUPERSEDED');
    assert.equal(changed.lineItems[0].receivedQuantityBase, 0);

    await PurchaseOrder.collection.updateOne({ purchaseOrderId: 'PO-1' }, { $set: { 'lineItems.0.receivedQuantityBase': 5 } });
    await assert.rejects(edit(20), { code: 'ORDER_ALREADY_RECEIVED' });
  });
});
