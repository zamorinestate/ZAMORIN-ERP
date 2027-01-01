'use strict';

/**
 * Profit and loss, balance sheet, tax review and month-end close, worked out
 * from the records the cafés make every day. Nothing here is estimated: a
 * figure with no records behind it is zero, and a figure that cannot be worked
 * out is null with a reason in `notes`.
 */

const { Bill } = require('../models/Bill');
const { Expense } = require('../models/Expense');
const { Payslip } = require('../models/Payslip');
const { APInvoice } = require('../models/APInvoice');
const { BankAccount } = require('../models/BankAccount');
const { Journal } = require('../models/Journal');
const { Receivable } = require('../models/Receivable');
const { RegisterSession } = require('../models/RegisterSession');
const { MarketplaceSettlement } = require('../models/MarketplaceSettlement');
const { InventoryCycleCount } = require('../models/InventoryCycleCount');
const { CafeInventoryConfig } = require('../models/CafeInventoryConfig');
const { SafeCustody } = require('../models/SafeCustody');
const { Asset } = require('../models/Asset');
const { FinancialPeriod } = require('../models/FinancialPeriod');
const cogsService = require('./cogsService');

const SOLD = ['COMPLETED', 'PARTIALLY_REFUNDED'];
const SPENT = ['APPROVED', 'PAID', 'POSTED', 'CLOSED'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const total = (rows, pick) => rows.reduce((sum, row) => sum + (Number(pick(row)) || 0), 0);

function istToday() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

/** Indian financial year: April is period 1. FY2026-P10 is January 2027. */
function describePeriod(date = istToday()) {
  const [year, month] = date.split('-').map(Number);
  const startYear = month >= 4 ? year : year - 1;
  const number = month >= 4 ? month - 3 : month + 9;
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const key = `${year}-${String(month).padStart(2, '0')}`;
  return {
    periodId: `FY${startYear}-P${String(number).padStart(2, '0')}`,
    fiscalYear: `${startYear}-${String(startYear + 1).slice(-2)}`,
    periodNumber: number,
    periodName: `${MONTHS[month - 1]} ${year}`,
    startDate: `${key}-01`,
    endDate: `${key}-${lastDay}`,
  };
}

function monthBefore(date) {
  const [year, month] = date.split('-').map(Number);
  return month === 1 ? `${year - 1}-12-01` : `${year}-${String(month - 1).padStart(2, '0')}-01`;
}

/** Makes sure the month exists as an accounting period. Safe to call twice. */
async function ensurePeriod(organisationId, date = istToday()) {
  const details = describePeriod(date);
  return FinancialPeriod.findOneAndUpdate(
    { organisationId, periodId: details.periodId },
    { $setOnInsert: { organisationId, ...details, status: 'OPEN' } },
    { upsert: true, returnDocument: 'after' }
  ).lean();
}

/** Last month until it is closed, then the current one. */
async function periodToClose(organisationId) {
  const today = istToday();
  const current = await ensurePeriod(organisationId, today);
  const first = await Bill.findOne({ organisationId, status: { $in: SOLD } }).sort({ businessDate: 1 }).select('businessDate').lean();
  const lastMonth = monthBefore(today);
  if (!first || first.businessDate >= current.startDate) return current;
  const previous = await ensurePeriod(organisationId, lastMonth);
  return previous.status === 'CLOSED' ? current : previous;
}

async function buildProfitAndLoss({ organisationId, cafeScope = null, from, to }) {
  const scope = cafeScope ? { cafeId: Array.isArray(cafeScope) ? { $in: cafeScope } : cafeScope } : {};
  const [[sales], expenses, payslips, cogs] = await Promise.all([
    Bill.aggregate([
      { $match: { organisationId, ...scope, status: { $in: [...SOLD, 'REFUNDED'] }, businessDate: { $gte: from, $lte: to } } },
      {
        $group: {
          _id: null,
          billCount: { $sum: 1 },
          billedPaisa: { $sum: '$totalPaisa' },
          taxPaisa: { $sum: '$taxPaisa' },
          refundsPaisa: { $sum: '$refundedTotalPaisa' },
          // Tax goes back to the guest in the same share as the refund.
          refundedTaxPaisa: {
            $sum: {
              $cond: [
                { $gt: ['$totalPaisa', 0] },
                { $multiply: ['$taxPaisa', { $divide: [{ $ifNull: ['$refundedTotalPaisa', 0] }, '$totalPaisa'] }] },
                0,
              ],
            },
          },
        },
      },
    ]),
    Expense.aggregate([
      { $match: { organisationId, ...scope, status: { $in: SPENT }, businessDate: { $gte: from, $lte: to } } },
      { $group: { _id: '$category', amountPaisa: { $sum: { $ifNull: ['$totalPaisa', '$amountPaisa'] } } } },
      { $sort: { amountPaisa: -1 } },
    ]),
    Payslip.aggregate([
      { $match: { organisationId, ...scope, status: { $in: ['ISSUED', 'PAID'] }, periodKey: { $gte: from.slice(0, 7), $lte: to.slice(0, 7) } } },
      { $group: { _id: null, grossPaisa: { $sum: '$earnings.grossPayPaise' } } },
    ]),
    cogsService.deriveFinanceCogsBlock({ organisationId, cafeScope, dateFrom: from, dateTo: to }),
  ]);

  const billed = sales || { billCount: 0, billedPaisa: 0, taxPaisa: 0, refundsPaisa: 0, refundedTaxPaisa: 0 };
  const taxPaisa = Math.round(billed.taxPaisa - billed.refundedTaxPaisa);
  const revenuePaisa = Math.round(billed.billedPaisa - billed.refundsPaisa) - taxPaisa;
  const salariesPaisa = payslips[0]?.grossPaisa || 0;
  const otherPaisa = total(expenses, (row) => row.amountPaisa);
  const opexPaisa = salariesPaisa + otherPaisa;
  const notes = [];
  if (billed.billCount > 0 && !cogs.available) notes.push('The cost of goods is not known yet. Add recipes and item costs, then it is taken off here.');
  else if (cogs.partialCoverage) notes.push(`The cost of goods covers ${cogs.costCoveragePct}% of what was sold. Items without a recipe cost are missing.`);
  const cogsPaisa = cogs.available ? cogs.cogsPaisa : 0;

  return {
    basis: 'Sales without GST, approved expenses and issued payslips',
    fromDate: from,
    toDate: to,
    revenue: { billedPaisa: billed.billedPaisa, refundsPaisa: billed.refundsPaisa, taxCollectedPaisa: taxPaisa, totalRevenuePaisa: revenuePaisa, billCount: billed.billCount },
    costOfGoodsSold: { available: cogs.available || billed.billCount === 0, totalCogsPaisa: cogsPaisa },
    grossProfitPaisa: revenuePaisa - cogsPaisa,
    operatingExpenses: {
      staffSalariesPaisa: salariesPaisa,
      byCategory: expenses.map((row) => ({ category: row._id || 'OTHER', amountPaisa: row.amountPaisa })),
      totalOpexPaisa: opexPaisa,
    },
    netOperatingProfitPaisa: revenuePaisa - cogsPaisa - opexPaisa,
    notes,
  };
}

async function buildBalanceSheet({ organisationId }) {
  const today = istToday();
  const financialYear = describePeriod(today).fiscalYear.slice(0, 4);
  const yearStart = `${financialYear}-04-01`;
  const [banks, safes, tills, receivables, stock, costs, assets, payables, output] = await Promise.all([
    BankAccount.find({ organisationId, status: 'ACTIVE' }).select('bookBalancePaisa').lean(),
    SafeCustody.find({ organisationId }).select('currentBalancePaisa').lean(),
    RegisterSession.find({ organisationId, status: 'OPEN' }).select('expectedCashPaisa openingFloatPaisa').lean(),
    Receivable.aggregate([{ $match: { organisationId, status: { $in: ['OUTSTANDING', 'PARTIALLY_COLLECTED', 'DISPUTED'] } } }, { $group: { _id: null, due: { $sum: '$outstandingAmountPaisa' } } }]),
    CafeInventoryConfig.aggregate([{ $match: { organisationId } }, { $group: { _id: '$itemId', quantity: { $sum: '$currentQuantityBase' } } }]),
    cogsService.getLatestItemCostMap({ organisationId }),
    Asset.find({ organisationId, status: { $nin: ['DISPOSED', 'RETIRED', 'ARCHIVED', 'WRITTEN_OFF'] } }).select('acquisitionCostPaisa').lean(),
    APInvoice.aggregate([{ $match: { organisationId, outstandingPayableAmountPaisa: { $gt: 0 } } }, { $group: { _id: null, due: { $sum: '$outstandingPayableAmountPaisa' } } }]),
    buildProfitAndLoss({ organisationId, from: yearStart, to: today }),
  ]);
  const cashPaisa = total(safes, (row) => row.currentBalancePaisa) + total(tills, (row) => row.expectedCashPaisa || row.openingFloatPaisa);
  const bankPaisa = total(banks, (row) => row.bookBalancePaisa);
  const receivablePaisa = receivables[0]?.due || 0;
  const stockPaisa = Math.round(total(stock, (row) => Math.max(0, row.quantity) * (costs.get(String(row._id).toUpperCase())?.unitPricePaisa || 0)));
  const equipmentPaisa = total(assets, (row) => row.acquisitionCostPaisa);
  const payablePaisa = payables[0]?.due || 0;
  const taxPaisa = Math.max(0, output.revenue.taxCollectedPaisa);
  const assetsPaisa = cashPaisa + bankPaisa + receivablePaisa + stockPaisa + equipmentPaisa;
  const liabilitiesPaisa = payablePaisa + taxPaisa;
  return {
    asOf: today,
    assets: {
      currentAssets: { cashPaisa, bankPaisa, accountsReceivablePaisa: receivablePaisa, inventoryValuationPaisa: stockPaisa },
      nonCurrentAssets: { equipmentAtCostPaisa: equipmentPaisa },
      totalAssetsPaisa: assetsPaisa,
    },
    liabilities: {
      currentLiabilities: { accountsPayablePaisa: payablePaisa, gstCollectedThisYearPaisa: taxPaisa },
      totalLiabilitiesPaisa: liabilitiesPaisa,
    },
    equity: { totalEquityPaisa: assetsPaisa - liabilitiesPaisa },
    notes: [
      'Equipment is shown at the price paid, without depreciation.',
      'GST is all GST collected this financial year. GST already paid to the government is not recorded in the app, so it is still included.',
      'The owners\' share is what is left after taking what is owed from what the company has.',
    ],
  };
}

async function buildStatements({ organisationId, cafeScope, period }) {
  const details = period || describePeriod();
  const today = istToday();
  const to = details.endDate > today ? today : details.endDate;
  const pnl = await buildProfitAndLoss({ organisationId, cafeScope, from: details.startDate, to });
  return { pnl: { period: details.periodName, periodId: details.periodId, ...pnl }, balanceSheet: await buildBalanceSheet({ organisationId }) };
}

async function buildTaxReview({ organisationId, period }) {
  const details = period || describePeriod();
  const match = { organisationId, businessDate: { $gte: details.startDate, $lte: details.endDate } };
  const [[sales], unregistered, [inward]] = await Promise.all([
    Bill.aggregate([
      { $match: { ...match, status: { $in: [...SOLD, 'REFUNDED'] } } },
      {
        $addFields: {
          kept: { $cond: [{ $gt: ['$totalPaisa', 0] }, { $subtract: [1, { $divide: [{ $ifNull: ['$refundedTotalPaisa', 0] }, '$totalPaisa'] }] }, 0] },
        },
      },
      {
        $group: {
          _id: null,
          bills: { $sum: 1 },
          taxable: { $sum: { $cond: [{ $gt: ['$taxPaisa', 0] }, { $multiply: [{ $subtract: ['$totalPaisa', '$taxPaisa'] }, '$kept'] }, 0] } },
          cgst: { $sum: { $multiply: [{ $ifNull: ['$cgstPaisa', 0] }, '$kept'] } },
          sgst: { $sum: { $multiply: [{ $ifNull: ['$sgstPaisa', 0] }, '$kept'] } },
          tax: { $sum: { $multiply: ['$taxPaisa', '$kept'] } },
        },
      },
    ]),
    Bill.countDocuments({ ...match, status: { $in: SOLD }, taxPaisa: 0 }),
    APInvoice.aggregate([
      { $match: { organisationId, invoiceDate: { $gte: details.startDate, $lte: details.endDate } } },
      { $group: { _id: null, count: { $sum: 1 }, tax: { $sum: '$taxPaisa' }, withTax: { $sum: { $cond: [{ $gt: ['$taxPaisa', 0] }, 1, 0] } } } },
    ]),
  ]);
  const taxPaisa = Math.round(sales?.tax || 0);
  const inwardTaxPaisa = inward?.tax || 0;
  return {
    period: { periodId: details.periodId, periodName: details.periodName, startDate: details.startDate, endDate: details.endDate },
    gstr1Readiness: {
      status: taxPaisa > 0 ? 'READY_TO_CHECK' : 'NO_GST_SALES',
      billCount: sales?.bills || 0,
      billsWithoutGst: unregistered,
      outwardTaxablePaisa: Math.round(sales?.taxable || 0),
      cgstPaisa: Math.round(sales?.cgst || 0),
      sgstPaisa: Math.round(sales?.sgst || 0),
      totalTaxPaisa: taxPaisa,
    },
    gstr2bReconciliation: {
      status: 'NOT_COMPARED',
      totalInwardInvoices: inward?.count || 0,
      invoicesWithGst: inward?.withTax || 0,
      matchedCount: null,
      mismatchCount: null,
      itcEligiblePaisa: inwardTaxPaisa,
    },
    gstr3b: {
      outputTaxPaisa: taxPaisa,
      inputTaxPaisa: inwardTaxPaisa,
      netPayablePaisa: Math.max(0, taxPaisa - inwardTaxPaisa),
    },
    tdsRegister: { status: 'NOT_RECORDED', totalDeductedPaisa: null, depositedPaisa: null },
  };
}

/** What still has to be done before the month can be locked. */
async function listCloseChecks({ organisationId, period }) {
  const range = { $gte: period.startDate, $lte: period.endDate };
  const until = new Date(`${period.endDate}T23:59:59.999+05:30`);
  const [openBills, openTills, expenses, invoices, journals, settlements, counts, banks] = await Promise.all([
    Bill.countDocuments({ organisationId, status: 'OPEN', businessDate: range }),
    RegisterSession.countDocuments({ organisationId, status: 'OPEN', businessDate: range }),
    Expense.countDocuments({ organisationId, businessDate: range, status: { $in: ['SUBMITTED', 'PENDING_APPROVAL', 'RETURNED'] } }),
    APInvoice.countDocuments({ organisationId, invoiceDate: range, approvalStatus: 'PENDING' }),
    Journal.countDocuments({ organisationId, periodId: period.periodId, status: { $nin: ['POSTED', 'REVERSED', 'VOIDED', 'REJECTED'] } }),
    MarketplaceSettlement.countDocuments({ organisationId, periodEnd: range, status: { $ne: 'RECONCILED' } }),
    InventoryCycleCount.countDocuments({ organisationId, createdAt: { $lte: until }, status: { $in: ['SUBMITTED', 'RECOUNT_REQUIRED'] } }),
    BankAccount.countDocuments({ organisationId, status: 'ACTIVE', $or: [{ lastReconciledDate: null }, { lastReconciledDate: { $lt: period.endDate } }] }),
  ]);
  const line = (task, waiting, unit, blocker) => ({
    task, waiting, blocker: blocker && waiting > 0, status: waiting === 0 ? 'COMPLETED' : 'PENDING', detail: waiting === 0 ? 'Done' : `${waiting} ${unit}`,
  });
  const closeChecklist = [
    line('Every bill is paid or cancelled', openBills, 'still open', true),
    line('Every till is closed', openTills, 'still open', true),
    line('Every expense is decided', expenses, 'waiting for a decision', true),
    line('Every supplier bill is approved', invoices, 'waiting for approval', true),
    line('Every journal is posted', journals, 'not posted', true),
    line('Delivery-app payouts are matched', settlements, 'not matched', false),
    line('Stock counts are approved', counts, 'waiting', false),
    line('Bank accounts are matched to the statement', banks, 'not matched up to the end of the month', false),
  ];
  return { closeChecklist, blockers: closeChecklist.filter((row) => row.blocker) };
}

async function buildCloseStatus({ organisationId }) {
  const period = await periodToClose(organisationId);
  const { closeChecklist, blockers } = await listCloseChecks({ organisationId, period });
  const monthOver = istToday() > period.endDate;
  return { currentPeriod: period, closeChecklist, monthOver, readyToClose: monthOver && blockers.length === 0, blockerCount: blockers.length };
}

/** Cost of goods per café from recipe costs. A café without any recipe cost is left out. */
async function buildGrossProfitByCafe({ organisationId, cafeScope, from, to }) {
  if (!from || !to) return { available: false, cogsPaisa: 0, byCafe: {} };
  const whole = await cogsService.deriveFinanceCogsBlock({ organisationId, cafeScope, dateFrom: from, dateTo: to });
  const byCafe = {};
  if (whole.available) {
    const cafeIds = await Bill.distinct('cafeId', { organisationId, ...(cafeScope ? { cafeId: { $in: [].concat(cafeScope) } } : {}), status: { $in: SOLD }, businessDate: { $gte: from, $lte: to } });
    for (const cafeId of cafeIds) {
      const row = await cogsService.deriveFinanceCogsBlock({ organisationId, cafeScope: cafeId, dateFrom: from, dateTo: to });
      if (row.available) byCafe[cafeId] = { cogsPaisa: row.cogsPaisa };
    }
  }
  return { available: whole.available, cogsPaisa: whole.available ? whole.cogsPaisa : 0, byCafe };
}

module.exports = { listCloseChecks, buildGrossProfitByCafe, describePeriod, ensurePeriod, periodToClose, buildStatements, buildProfitAndLoss, buildBalanceSheet, buildTaxReview, buildCloseStatus };
