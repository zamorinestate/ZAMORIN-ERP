'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const service = require('../src/services/financeStatementsService');
const vendorLedger = require('../src/services/vendorLedgerService');
const finance = require('../src/controllers/financeController');
const { Bill } = require('../src/models/Bill');
const { Expense } = require('../src/models/Expense');
const { APInvoice } = require('../src/models/APInvoice');
const { Vendor } = require('../src/models/Vendor');
const { VendorLedgerEntry } = require('../src/models/VendorLedgerEntry');
const { FinancialPeriod } = require('../src/models/FinancialPeriod');
const { BudgetPlan } = require('../src/models/BudgetPlan');

const ORG = 'TEST-ORG';
const auth = { organisationId: ORG, userId: 'MU-1', role: 'MASTER', isPrimaryMaster: true, assignedCafeIds: [] };

function call(handler, { body = {}, params = {}, query = {} } = {}) {
  return new Promise((resolve, reject) => {
    const response = { status(code) { this.code = code; return this; }, json(data) { resolve({ code: this.code, data }); return this; } };
    Promise.resolve(handler({ auth, body, params, query, headers: {} }, response, reject)).catch(reject);
  });
}

let replica;
test.before(async () => {
  replica = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replica.getUri());
  // Payments run in transactions, which fail while tables and indexes are still being made.
  await Promise.all(Object.values(mongoose.models).map((model) => model.init()));
  // Raw rows: these tests are about the sums, not about how a bill is made.
  const bill = (billId, businessDate, totalPaisa, taxPaisa, more = {}) => ({
    organisationId: ORG, cafeId: 'C1', billId, invoiceNumber: billId, saleAttemptId: billId, correlationId: billId, businessDate,
    status: 'COMPLETED', totalPaisa, taxPaisa, cgstPaisa: taxPaisa / 2, sgstPaisa: taxPaisa / 2, refundedTotalPaisa: 0, items: [], ...more,
  });
  await Bill.collection.insertMany([
    bill('B1', '2026-11-05', 10500, 500),
    bill('B2', '2026-11-06', 21000, 1000, { status: 'PARTIALLY_REFUNDED', refundedTotalPaisa: 10500 }),
    bill('B3', '2026-11-07', 5000, 0, { status: 'VOIDED' }),
    bill('B4', '2026-12-01', 99999, 0),
  ]);
  await Expense.collection.insertMany([
    { organisationId: ORG, cafeId: 'C1', expenseId: 'E1', businessDate: '2026-11-08', status: 'APPROVED', category: 'RENT_OCCUPANCY', totalPaisa: 4000 },
    { organisationId: ORG, cafeId: 'C1', expenseId: 'E2', businessDate: '2026-11-08', status: 'SUBMITTED', category: 'OTHER', totalPaisa: 7000 },
  ]);
});
test.after(async () => {
  await mongoose.disconnect();
  await replica.stop();
});

test('periods follow the Indian financial year', () => {
  assert.equal(service.describePeriod('2026-04-10').periodId, 'FY2026-P01');
  const january = service.describePeriod('2027-01-01');
  assert.deepEqual([january.periodId, january.fiscalYear, january.endDate], ['FY2026-P10', '2026-27', '2027-01-31']);
  assert.equal(service.describePeriod('2028-02-01').endDate, '2028-02-29');
});

test('profit leaves out GST, refunds, cancelled bills and undecided expenses', async () => {
  const pnl = await service.buildProfitAndLoss({ organisationId: ORG, from: '2026-11-01', to: '2026-11-30' });
  assert.equal(pnl.revenue.taxCollectedPaisa, 1000);
  assert.equal(pnl.revenue.totalRevenuePaisa, 20000);
  assert.equal(pnl.operatingExpenses.totalOpexPaisa, 4000);
  assert.equal(pnl.netOperatingProfitPaisa, 16000);
});

test('the GST summary counts only the GST that was kept', async () => {
  const tax = await service.buildTaxReview({ organisationId: ORG, period: service.describePeriod('2026-11-01') });
  assert.equal(tax.gstr1Readiness.totalTaxPaisa, 1000);
  assert.equal(tax.gstr2bReconciliation.matchedCount, null);
  assert.equal(tax.tdsRegister.totalDeductedPaisa, null);
});

test('a month closes only when it is over and nothing is waiting', async () => {
  const current = await service.ensurePeriod(ORG);
  await assert.rejects(call(finance.closeFinancialPeriod, { params: { periodId: current.periodId } }), { code: 'PERIOD_NOT_OVER' });

  const november = await service.ensurePeriod(ORG, '2026-11-01');
  await assert.rejects(call(finance.closeFinancialPeriod, { params: { periodId: november.periodId } }), { code: 'PERIOD_HAS_OPEN_WORK' });

  await Expense.collection.updateOne({ expenseId: 'E2' }, { $set: { status: 'REJECTED' } });
  await call(finance.closeFinancialPeriod, { params: { periodId: november.periodId }, body: { signOffNotes: 'done' } });
  const closed = await FinancialPeriod.findOne({ organisationId: ORG, periodId: november.periodId }).lean();
  assert.equal(closed.status, 'CLOSED');
  assert.equal(closed.closeSnapshot.netResultPaisa, 16000);
});

test('a typed-in supplier bill goes on the supplier account and can be paid in parts', async () => {
  await Vendor.collection.insertOne({ organisationId: ORG, vendorId: 'VEN-1', name: 'Milk Co', status: 'ACTIVE' });
  const { data } = await call(finance.createAPInvoice, {
    body: { vendorId: 'VEN-1', vendorName: 'Milk Co', supplierInvoiceNumber: 'M-1', invoiceDate: '2027-01-01', dueDate: '2027-01-08', amount: 1000, tax: 50, cafeId: 'C1' },
  });
  await vendorLedger.recordVendorPayment({
    organisationId: ORG, vendorId: 'VEN-1', paymentAmountPaisa: 40000, allocations: [{ invoiceId: data.invoice.invoiceId, amountPaisa: 40000 }], idempotencyKey: 'pay-1', auth,
  });
  const invoice = await APInvoice.findOne({ invoiceId: data.invoice.invoiceId }).lean();
  assert.equal(invoice.outstandingPayableAmountPaisa, 65000);
  const entries = await VendorLedgerEntry.find({ vendorId: 'VEN-1' }).sort({ createdAt: 1 }).lean();
  assert.deepEqual(entries.map((entry) => entry.runningBalancePaisa), [105000, 65000]);
});

test('setting a budget again replaces it', async () => {
  await call(finance.createBudget, { body: { category: 'RENT_OCCUPANCY', budget: 100 } });
  await call(finance.createBudget, { body: { category: 'WATER', budget: 20 } });
  await call(finance.createBudget, { body: { category: 'RENT_OCCUPANCY', budget: 150 } });
  assert.equal(await BudgetPlan.countDocuments({ organisationId: ORG }), 1);
  const { data } = await call(finance.getBudgetsAndAllocations);
  assert.equal(data.budgets.find((row) => row.category === 'RENT_OCCUPANCY').monthlyBudgetPaisa, 15000);
});

test('a payout statement cannot be entered twice or go below zero', async () => {
  const body = { platform: 'SWIGGY', cafeId: 'C1', externalSettlementId: 'S1', periodStart: '2026-12-20', periodEnd: '2026-12-26', grossSalesPaisa: 100000, commissionPaisa: 22000 };
  const { data } = await call(finance.createMarketplaceSettlement, { body });
  assert.equal(data.settlement.netSettlementPaisa, 78000);
  await assert.rejects(call(finance.createMarketplaceSettlement, { body }), { code: 'SETTLEMENT_EXISTS' });
  await assert.rejects(call(finance.createMarketplaceSettlement, { body: { ...body, externalSettlementId: 'S2', commissionPaisa: 200000 } }), { code: 'VALIDATION_FAILED' });
});
