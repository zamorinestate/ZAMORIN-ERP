'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const { LoanAdvanceService } = require('../src/services/loanAdvanceService');
const { StaffLoanAdvance } = require('../src/models/StaffLoanAdvance');
const { LoanRepaymentSchedule } = require('../src/models/LoanRepaymentSchedule');
const { LoanTransaction } = require('../src/models/LoanTransaction');

const ORG = 'TEST-ORG';
const payslips = (paise) => [{ employeeUserId: 'ST-0001', deductions: { loanAdvanceDeductionPaise: paise } }];
const collect = (payrollRunId, paise, periodKey = '2027-01') => LoanAdvanceService.collectFromPaidPayslips({
  organisationId: ORG, payrollRunId, periodKey, payslips: payslips(paise), performerUserId: 'MU-0001',
});
const loan = (loanAdvanceId) => StaffLoanAdvance.findOne({ loanAdvanceId }).lean();

let replica;
test.before(async () => {
  replica = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replica.getUri());
  const row = (loanAdvanceId, principal, instalment, day) => ({
    organisationId: ORG, loanAdvanceId, employeeUserId: 'ST-0001', employeeName: 'Staff', cafeId: 'C1', requestType: 'LOAN', loanCategory: 'WELFARE',
    requestedAmountPaise: principal, principalPaise: principal, disbursedAmountPaise: principal, outstandingPrincipalPaise: principal, arrearsPaise: 0, totalRepaidPaise: 0,
    monthlyInstalmentPaise: instalment, createdByUserId: 'MU-0001', tenureMonths: principal / instalment, status: 'ACTIVE', createdAt: new Date(`2026-12-0${day}`), updatedAt: new Date(),
  });
  await StaffLoanAdvance.collection.insertMany([row('LN-20260001', 30000, 10000, 1), row('LN-20260002', 20000, 5000, 2)]);
  await LoanRepaymentSchedule.collection.insertMany([1, 2, 3].map((instalmentNumber) => ({
    organisationId: ORG, loanAdvanceId: 'LN-20260001', instalmentNumber, duePayrollPeriod: `2027-0${instalmentNumber}`, principalPaise: 10000, interestPaise: 0,
    expectedTotalPaise: 10000, actualPaidPaise: 0, balanceAfterPaise: 30000 - instalmentNumber * 10000, status: 'UPCOMING',
  })));
});
test.after(async () => {
  await mongoose.disconnect();
  await replica.stop();
});

test('the month\'s instalments are suggested', async () => {
  const due = await LoanAdvanceService.listDueRecoveries({ organisationId: ORG, employeeUserIds: ['ST-0001'], periodKey: '2027-01' });
  assert.deepEqual(due.map((row) => [row.loanAdvanceId, row.duePaise]), [['LN-20260001', 10000], ['LN-20260002', 5000]]);
});

test('paying the payroll takes each instalment once, even when it is run again', async () => {
  await collect('PR-1', 15000);
  await collect('PR-1', 15000);
  assert.equal((await loan('LN-20260001')).outstandingPrincipalPaise, 20000);
  assert.equal((await loan('LN-20260002')).outstandingPrincipalPaise, 15000);
  assert.equal(await LoanTransaction.countDocuments({ payrollRunId: 'PR-1' }), 2);
  const statuses = await LoanRepaymentSchedule.find({ loanAdvanceId: 'LN-20260001' }).sort({ instalmentNumber: 1 }).distinct('status');
  assert.deepEqual(statuses.sort(), ['PAID', 'UPCOMING']);
  assert.deepEqual(await LoanAdvanceService.listDueRecoveries({ organisationId: ORG, employeeUserIds: ['ST-0001'], periodKey: '2027-01' }), []);
});

test('a smaller deduction leaves the rest owed without adding to the debt', async () => {
  await collect('PR-2', 4000, '2027-02');
  const first = await loan('LN-20260001');
  assert.deepEqual([first.outstandingPrincipalPaise, first.arrearsPaise, first.status], [16000, 0, 'ACTIVE']);
});

test('cancelling a paid payroll puts the loans back', async () => {
  await LoanAdvanceService.returnFromVoidedPayroll({ organisationId: ORG, payrollRunId: 'PR-2', performerUserId: 'MU-0001' });
  await LoanAdvanceService.returnFromVoidedPayroll({ organisationId: ORG, payrollRunId: 'PR-2', performerUserId: 'MU-0001' });
  assert.equal((await loan('LN-20260001')).outstandingPrincipalPaise, 20000);
  const second = await LoanRepaymentSchedule.findOne({ loanAdvanceId: 'LN-20260001', instalmentNumber: 2 }).lean();
  assert.deepEqual([second.status, second.actualPaidPaise], ['UPCOMING', 0]);
});
