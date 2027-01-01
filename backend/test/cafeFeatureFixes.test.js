'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { buildTaxInvoiceFromBill } = require('../src/utils/billTaxInvoice');
const { generateEInvoicePayload, submitEWayBillToGsp } = require('../src/services/gstTaxService');
const deviceTrustService = require('../src/services/deviceTrustService');
const { DeviceRegistration } = require('../src/models/DeviceRegistration');
const { User } = require('../src/models/User');

const BILL = {
  billId: 'BILL-1',
  invoiceNumber: 'P/26/1',
  businessDate: '2026-12-30',
  cafeId: 'ZC-0001',
  gstRegistrationNumber: '32AAAAA0000A1Z5',
  totalPaisa: 23600,
  lineItems: [{
    itemNameSnapshot: 'Filter Coffee',
    quantity: 2,
    unitPricePaisa: 10000,
    taxRatePercent: 18,
    cgstPaisa: 1800,
    sgstPaisa: 1800,
    lineSubtotalPaisa: 20000,
    lineTotalPaisa: 23600,
  }],
};

test('an e-invoice file carries the amounts and rate of the bill', () => {
  const cafe = { name: 'Beach', address: { street: 'Beach Road', city: 'Kozhikode', state: 'Kerala', pinCode: '673032' } };
  const payload = generateEInvoicePayload({ taxInvoice: buildTaxInvoiceFromBill(BILL, cafe) });
  assert.equal(payload.ItemList[0].PrdDesc, 'Filter Coffee');
  assert.equal(payload.ItemList[0].GstRt, 18);
  assert.equal(payload.ValDtls.AssVal, 200);
  assert.equal(payload.ValDtls.TotInvVal, 236);
  assert.equal(payload.ValDtls.RndOffAmt, 0);
  assert.equal(payload.SellerDtls.Pin, 673032);
});

test('the live app never makes up a government reference number', async (t) => {
  const before = process.env.NODE_ENV;
  t.after(() => { process.env.NODE_ENV = before; });
  process.env.NODE_ENV = 'production';
  await assert.rejects(submitEWayBillToGsp({ ewbPayload: { docNo: '1' } }), { code: 'GST_PROVIDER_NOT_CONNECTED' });
});

test('a supplier sign-in number is one the user record accepts', () => {
  const rule = User.schema.path('userId').options.match;
  const source = require('node:fs').readFileSync(require.resolve('../src/controllers/userController'), 'utf8');
  const prefixes = [...source.match(/const ROLE_PREFIXES = \{([^}]+)\}/)[1].matchAll(/'(\w+)'/g)].map((m) => m[1]);
  assert.equal(prefixes.length, 5);
  for (const prefix of prefixes) assert.match(`${prefix}-0001`, rule);
});

test('asking for a device cannot undo one that is approved or shut out', async (t) => {
  const mongod = await MongoMemoryServer.create();
  t.after(async () => { await mongoose.disconnect(); await mongod.stop(); });
  await mongoose.connect(mongod.getUri());
  const ask = () => deviceTrustService.startEnrollment({
    organisationId: 'ZAMORIN', deviceId: 'dev-1', deviceName: 'Counter', requestedCafeId: 'ZC-0001',
  });

  await ask();
  await ask();
  for (const status of ['ACTIVE', 'REVOKED', 'LOST']) {
    await DeviceRegistration.updateOne({ deviceId: 'dev-1' }, { $set: { status } });
    await assert.rejects(ask(), { code: 'DEVICE_ALREADY_REGISTERED' });
    assert.equal((await DeviceRegistration.findOne({ deviceId: 'dev-1' }).lean()).status, status);
  }
});
