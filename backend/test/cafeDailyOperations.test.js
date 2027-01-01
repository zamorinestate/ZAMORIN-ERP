'use strict';

process.env.JWT_ACCESS_SECRET ||= 'test-only-secret-value-of-at-least-32-characters';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const { convertQuantity, unitsMatch } = require('../src/utils/uom');
const {
  cafePrintIdentity,
  publicInvoiceRef,
  readPublicInvoiceRef,
  isPublicInvoiceSignatureValid,
} = require('../src/utils/cafePrintIdentity');
const { PosOrderService } = require('../src/services/posOrderService');
const { BomDepletionService } = require('../src/services/bomDepletionService');
const { FefoService } = require('../src/services/fefoService');
const { recordCashOut, reverseCashOut } = require('../src/services/cashLedgerService');
const { CafeInventoryConfig } = require('../src/models/CafeInventoryConfig');
const { GlobalInventoryItem } = require('../src/models/GlobalInventoryItem');
const { InventoryLot } = require('../src/models/InventoryLot');
const { MenuItem } = require('../src/models/MenuItem');
const { Recipe } = require('../src/models/Recipe');
const { CashTransaction } = require('../src/models/CashTransaction');

const organisationId = 'ORG-DAILY';
const cafeId = 'ZC-0001';

describe('Daily café operations', () => {
  let server;

  before(async () => {
    server = await MongoMemoryServer.create();
    await mongoose.connect(server.getUri('daily'));
    const raw = (model, doc) => model.collection.insertOne({ organisationId, ...doc });
    await raw(GlobalInventoryItem, { itemId: 'ITEM-BEAN', name: 'Beans', baseUnit: 'kg', status: 'ACTIVE' });
    await raw(CafeInventoryConfig, { cafeId, itemId: 'ITEM-BEAN', currentQuantityBase: 2, availableQuantityBase: 2 });
    await raw(InventoryLot, {
      cafeId, itemId: 'ITEM-BEAN', lotId: 'LOT-1', quantityBase: 1, status: 'AVAILABLE', expiryDate: '2099-01-01',
    });
    await raw(Recipe, {
      recipeId: 'RCP-1', name: 'Espresso', status: 'APPROVED', batchYield: 10,
      ingredients: [{ inventoryItemId: 'ITEM-BEAN', name: 'Beans', quantity: 180, uom: 'g' }],
    });
    await raw(MenuItem, { menuItemId: 'MENU-1', name: 'Espresso', primaryRecipeId: 'RCP-1', status: 'ACTIVE' });
  });

  after(async () => {
    await mongoose.disconnect();
    await server.stop();
  });

  const onHand = async () => {
    const config = await CafeInventoryConfig.findOne({ organisationId, cafeId, itemId: 'ITEM-BEAN' }).lean();
    return config.currentQuantityBase;
  };
  const sell = (billId, quantity) => BomDepletionService.depleteOrderBOM({
    organisationId, cafeId, billId, lineItems: [{ menuItemId: 'MENU-1', quantity }],
  });

  it('converts recipe quantities into the unit an item is stocked in', () => {
    assert.equal(convertQuantity(18, 'g', 'kg'), 0.018);
    assert.equal(convertQuantity(2, 'dozen', 'pcs'), 24);
    assert.equal(unitsMatch('ml', 'L'), true);
    assert.equal(unitsMatch('g', 'L'), false);
  });

  it('lowers the stock figure on a sale and puts it back when an unmade order is voided', async () => {
    await sell('BILL-1', 10);
    assert.equal(await onHand(), 1.82);
    const lot = await InventoryLot.findOne({ lotId: 'LOT-1' }).lean();
    assert.ok(Math.abs(lot.quantityBase - 0.82) < 1e-6);

    const result = await BomDepletionService.reverseOrderBOM({ organisationId, cafeId, billId: 'BILL-1', userId: 'MGR-1' });
    assert.equal(result.reversedCount, 1);
    assert.equal(await onHand(), 2);
  });

  it('uses stock entered without a batch and never goes below zero', async () => {
    await sell('BILL-2', 60); // needs 1.08 kg, the batch holds 1 kg
    assert.equal(await onHand(), 0.92);
    await sell('BILL-3', 100); // needs 1.8 kg, only 0.92 kg is left
    assert.equal(await onHand(), 0);
  });

  it('takes wastage out of the batches too', async () => {
    await InventoryLot.updateOne({ lotId: 'LOT-1' }, { $set: { quantityBase: 3, status: 'AVAILABLE' } });
    await FefoService.drainLots({ organisationId, cafeId, itemId: 'ITEM-BEAN', quantity: 1.25 });
    assert.equal((await InventoryLot.findOne({ lotId: 'LOT-1' }).lean()).quantityBase, 1.75);
  });

  it('charges GST on the discounted price', () => {
    const totals = PosOrderService.calculateTotals({
      lineItems: [{ itemNameSnapshot: 'Latte', quantity: 1, unitPricePaisa: 20000, taxRatePercent: 5 }],
      discountPaisa: 2000,
      chargesGst: true,
    });
    assert.equal(totals.taxPaisa, 900);
    assert.equal(totals.totalPaisa, 18900);
  });

  it('writes one cash-out entry for a refund, and another to cancel it', async () => {
    const refund = {
      organisationId, cafeId, businessDate: '2027-01-01', amountPaisa: 5000, category: 'REFUND',
      referenceType: 'BILL', referenceId: 'BILL-9', description: 'Refund', userId: 'MGR-1',
    };
    await recordCashOut(refund);
    await recordCashOut(refund);
    const entries = await CashTransaction.find({ organisationId }).lean();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].amountPaisa, 5000);
    await reverseCashOut({ organisationId, category: 'REFUND', referenceType: 'BILL', referenceId: 'BILL-9', userId: 'MGR-1', reason: 'Entered twice' });
    assert.equal(await CashTransaction.countDocuments({ organisationId, status: 'POSTED' }), 0);
  });

  it('prints only details the café has entered', () => {
    assert.equal(cafePrintIdentity({ name: 'Beach' }).address, '');
    assert.equal(
      cafePrintIdentity({ address: { street: 'Beach Road', city: 'Kozhikode', state: 'Kerala', pinCode: '673011' } }).address,
      'Beach Road, Kozhikode, Kerala - 673011'
    );
  });

  it('opens a public bill only with the code printed on it', () => {
    const bill = { organisationId, billId: 'BILL-20270101-0001' };
    const parsed = readPublicInvoiceRef(publicInvoiceRef(bill));
    assert.equal(isPublicInvoiceSignatureValid(bill, parsed.signature), true);
    assert.equal(isPublicInvoiceSignatureValid({ ...bill, billId: 'BILL-20270101-0002' }, parsed.signature), false);
    assert.equal(readPublicInvoiceRef('BILL-20270101-0001'), null);
  });
});
