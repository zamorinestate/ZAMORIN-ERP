'use strict';

/**
 * Everything payroll needs from an employee's own pay details: bank account,
 * provident fund number (UAN), ESI number and PAN, and the files made from them.
 * A missing detail is always reported by name. Nothing is ever filled in for it.
 */

const mongoose = require('mongoose');
const { User } = require('../models/User');
const { AuditEvent } = require('../models/AuditEvent');
const { ApiError } = require('../utils/ApiError');
const {
  STATUTORY_CONFIG,
  epfMonthlyShares,
  generateBankDisbursementSchedule,
} = require('./payrollStatutoryService');

const FORMATS = {
  accountNumber: [/^\d{9,18}$/, 'The bank account number must be 9 to 18 digits.'],
  ifsc: [/^[A-Z]{4}0[A-Z0-9]{6}$/, 'The IFSC must be 11 characters, such as SBIN0001234.'],
  uan: [/^\d{12}$/, 'The UAN must be 12 digits.'],
  esiNumber: [/^\d{10}$/, 'The ESI number must be 10 digits.'],
  pan: [/^[A-Z]{5}\d{4}[A-Z]$/, 'The PAN must be 10 characters, such as ABCDE1234F.'],
};
const PAYMENT_METHODS = ['BANK', 'CASH', 'CHEQUE'];

const rupees = (paise) => Math.round(Number(paise || 0)) / 100;
const wholeRupees = (paise) => Math.round(Number(paise || 0) / 100);

function toDetails(user) {
  const bank = user.bankDetails || {};
  const statutory = user.statutoryApplicability || {};
  return {
    employeeUserId: user.userId,
    name: user.name || '',
    dob: user.dob || null,
    paymentMethod: user.paymentMethod || 'BANK',
    bankName: bank.bankName || '',
    accountNumber: bank.accountNumber || '',
    accountNumberMasked: bank.accountNumberMasked || '',
    ifsc: bank.ifsc || '',
    epfApplicable: Boolean(statutory.epfApplicable),
    uan: statutory.uan || '',
    uanMasked: statutory.uanMasked || '',
    esiApplicable: Boolean(statutory.esiApplicable),
    esiNumber: statutory.esiNumber || '',
    esiNumberMasked: statutory.esiNumberMasked || '',
    pan: statutory.pan || '',
    panMasked: statutory.panMasked || '',
  };
}

async function loadPayDetails(organisationId, employeeUserIds) {
  if (mongoose.connection.readyState !== 1 || !employeeUserIds.length) return new Map();
  const users = await User.find({ organisationId, userId: { $in: employeeUserIds } })
    .select('userId name dob paymentMethod bankDetails statutoryApplicability')
    .lean();
  return new Map(users.map((user) => [user.userId, toDetails(user)]));
}

/** What the screens may show: never a full number. */
function maskedView(details) {
  const { accountNumber, uan, esiNumber, pan, dob, ...rest } = details;
  return rest;
}

async function getPayDetails({ organisationId, employeeUserId }) {
  const details = (await loadPayDetails(organisationId, [employeeUserId])).get(employeeUserId);
  if (!details) throw new ApiError(404, 'EMPLOYEE_NOT_FOUND', 'This employee was not found.');
  return maskedView(details);
}

/** Saves only the fields that were sent. An empty number means "leave it as it is"; null clears it. */
async function updatePayDetails({ organisationId, employeeUserId, input = {} }) {
  const user = await User.findOne({ organisationId, userId: employeeUserId });
  if (!user) throw new ApiError(404, 'EMPLOYEE_NOT_FOUND', 'This employee was not found.');
  const changed = [];
  const clean = (value) => String(value).replace(/[\s-]/g, '').toUpperCase();
  const setNumber = (field, path) => {
    const raw = input[field];
    if (raw === undefined || raw === '') return;
    const value = raw === null ? '' : clean(raw);
    if (value && !FORMATS[field][0].test(value)) throw new ApiError(400, 'VALIDATION_FAILED', FORMATS[field][1]);
    user.set(path, value);
    if (!value) user.set(`${path}Masked`, '');
    changed.push(field);
  };
  if (input.paymentMethod !== undefined) {
    if (!PAYMENT_METHODS.includes(input.paymentMethod)) throw new ApiError(400, 'VALIDATION_FAILED', 'Choose bank, cash or cheque.');
    user.paymentMethod = input.paymentMethod;
    changed.push('paymentMethod');
  }
  if (input.bankName !== undefined) {
    user.set('bankDetails.bankName', String(input.bankName || '').trim().slice(0, 120));
    changed.push('bankName');
  }
  setNumber('accountNumber', 'bankDetails.accountNumber');
  setNumber('ifsc', 'bankDetails.ifsc');
  for (const field of ['epfApplicable', 'esiApplicable']) {
    if (input[field] === undefined) continue;
    user.set(`statutoryApplicability.${field}`, input[field] === true);
    changed.push(field);
  }
  setNumber('uan', 'statutoryApplicability.uan');
  setNumber('esiNumber', 'statutoryApplicability.esiNumber');
  setNumber('pan', 'statutoryApplicability.pan');
  await user.save();
  return { details: maskedView(toDetails(user.toObject())), changed };
}

function missingBankFields(details) {
  return [
    !details.accountNumber && 'bank account number',
    !details.ifsc && 'IFSC',
  ].filter(Boolean);
}

/** The payslip with the employee's real numbers, for the PDF. */
async function withPayDetails(organisationId, payslip) {
  const plain = payslip.toObject ? payslip.toObject() : payslip;
  const details = (await loadPayDetails(organisationId, [plain.employeeUserId])).get(plain.employeeUserId);
  if (!details) return plain;
  return {
    ...plain,
    bankAccountNumber: details.accountNumber,
    bankIfscCode: details.ifsc,
    panNumber: details.pan,
    uanNumber: details.uan,
  };
}

const live = (payslips) => payslips.filter((p) => p.status !== 'VOIDED');

async function buildBankFile({ organisationId, run, payslips }) {
  const rows = live(payslips);
  const details = await loadPayDetails(organisationId, rows.map((p) => p.employeeUserId));
  const ready = [];
  const notInFile = [];
  for (const p of rows) {
    const own = details.get(p.employeeUserId) || {};
    const who = { employeeUserId: p.employeeUserId, name: p.employeeName, netPayPaise: p.netPayPaise };
    const missing = missingBankFields(own);
    if (['CASH', 'CHEQUE'].includes(own.paymentMethod)) notInFile.push({ ...who, reason: `Paid by ${own.paymentMethod.toLowerCase()}` });
    else if (missing.length) notInFile.push({ ...who, reason: `Missing ${missing.join(' and ')}` });
    else if (!(p.netPayPaise > 0)) notInFile.push({ ...who, reason: 'Nothing to pay' });
    else {
      ready.push({
        employeeName: p.employeeName,
        employeeNumber: p.employeeUserId,
        bankAccountNumber: own.accountNumber,
        bankIfscCode: own.ifsc,
        netPayablePaise: p.netPayPaise,
        periodKey: run.periodKey,
      });
    }
  }
  return {
    ...generateBankDisbursementSchedule({ payrollRunId: run.payrollRunId, cafeId: run.cafeId, paymentRecords: ready }),
    notInFile,
  };
}

function ageAtMonthEnd(dob, periodKey) {
  const born = dob ? new Date(dob) : null;
  if (!born || Number.isNaN(born.getTime())) return null;
  const [year, month] = periodKey.split('-').map(Number);
  const end = new Date(Date.UTC(year, month, 0));
  let age = end.getUTCFullYear() - born.getUTCFullYear();
  if (end.getUTCMonth() < born.getUTCMonth() || (end.getUTCMonth() === born.getUTCMonth() && end.getUTCDate() < born.getUTCDate())) age -= 1;
  return age;
}

const plainName = (name) => String(name || '').replace(/[^A-Za-z ]+/g, ' ').replace(/\s+/g, ' ').trim().toUpperCase();

/**
 * Provident fund return (ECR): one line per member, 11 fields joined by #~#:
 * UAN, name, gross, EPF wages, EPS wages, EDLI wages, employee share,
 * pension share, employer share, days without pay, refund.
 */
function buildEpfFile({ run, payslips, details }) {
  const lines = [];
  const problems = [];
  let employee = 0;
  let employer = 0;
  for (const p of live(payslips)) {
    const own = details.get(p.employeeUserId) || {};
    const deducted = wholeRupees(p.deductions?.providentFundPaise);
    if (!own.epfApplicable && !deducted) continue;
    const say = (text) => problems.push({ employeeUserId: p.employeeUserId, name: p.employeeName, reason: text });
    if (!own.uan) { say('Missing UAN. Left out of the file'); continue; }
    const shares = epfMonthlyShares({
      wagesPaise: p.earnings?.basicPayPaise, periodKey: run.periodKey, ageYears: ageAtMonthEnd(own.dob, run.periodKey),
    });
    if (Math.abs(deducted - shares.employeeRupees) > 1) {
      say(`The payslip takes Rs ${deducted}, but 12% comes to Rs ${shares.employeeRupees}. The file uses the payslip amount`);
    }
    const days = p.attendanceSummary || {};
    lines.push([
      own.uan, plainName(p.employeeName), wholeRupees(p.earnings?.grossPayPaise),
      shares.wagesRupees, shares.pensionWagesRupees, shares.wagesRupees,
      deducted, shares.pensionRupees, shares.employerProvidentRupees,
      Math.round(Number(days.unpaidLeaveDays || 0)), 0,
    ].join('#~#'));
    employee += deducted;
    employer += shares.pensionRupees + shares.employerProvidentRupees;
  }
  return {
    fileName: `PF-ECR-${run.periodKey}-${run.cafeId}.txt`,
    text: lines.length ? `${lines.join('\r\n')}\r\n` : '',
    count: lines.length,
    problems,
    totals: { employeeRupees: employee, employerRupees: employer },
    note: 'Upload this on the EPFO employer portal and check its totals there before you pay.',
  };
}

/** ESI monthly contribution, in the column order of the ESIC template. */
function buildEsiFile({ run, payslips, details }) {
  const rows = [];
  const problems = [];
  let wages = 0;
  for (const p of live(payslips)) {
    const own = details.get(p.employeeUserId) || {};
    if (!own.esiApplicable && !(p.deductions?.employeeStateInsurancePaise > 0)) continue;
    if (!own.esiNumber) {
      problems.push({ employeeUserId: p.employeeUserId, name: p.employeeName, reason: 'Missing ESI number. Left out of the file' });
      continue;
    }
    const gross = wholeRupees(p.earnings?.grossPayPaise);
    const expected = Math.ceil(Number((gross * STATUTORY_CONFIG.ESI.EMPLOYEE_RATE).toFixed(4)));
    const deducted = wholeRupees(p.deductions?.employeeStateInsurancePaise);
    if (Math.abs(expected - deducted) > 1) {
      problems.push({ employeeUserId: p.employeeUserId, name: p.employeeName, reason: `The payslip takes Rs ${deducted}, but 0.75% comes to Rs ${expected}` });
    }
    const day = p.attendanceSummary || {};
    const daysPaid = day.payableDays > 0 ? Math.ceil(day.payableDays) : '';
    if (daysPaid === '') problems.push({ employeeUserId: p.employeeUserId, name: p.employeeName, reason: 'No paid days on the payslip. Fill in the days yourself' });
    rows.push([own.esiNumber, plainName(p.employeeName), daysPaid, gross, 0, '']);
    wages += gross;
  }
  return {
    fileName: `ESI-${run.periodKey}-${run.cafeId}.xlsx`,
    headers: ['IP Number', 'IP Name', 'No of Days for which wages paid/payable during the month', 'Total Monthly Wages', 'Reason Code for Zero workings days', 'Last Working Day'],
    rows,
    count: rows.length,
    problems,
    totals: { wagesRupees: wages, employerRupees: Math.ceil(Number((wages * STATUTORY_CONFIG.ESI.EMPLOYER_RATE).toFixed(4))) },
    note: 'Copy these rows into the monthly contribution sheet from the ESIC portal. ESIC accepts only its own .xls sheet.',
  };
}

/** One balanced accounting entry for the month, from the payslips. */
function buildJournalFile({ run, payslips, details }) {
  const rows = live(payslips);
  const sum = (pick) => rows.reduce((total, p) => total + Number(pick(p) || 0), 0);
  const d = (field) => sum((p) => p.deductions?.[field]);
  const employerPf = buildEpfFile({ run, payslips, details }).totals.employerRupees * 100;
  const employerEsi = buildEsiFile({ run, payslips, details }).totals.employerRupees * 100;
  const lines = [
    ['Salaries and wages', sum((p) => p.earnings?.grossPayPaise) - d('unpaidLeaveDeductionPaise'), 0],
    ['Employer provident fund', employerPf, 0],
    ['Employer ESI', employerEsi, 0],
    ['Provident fund payable', 0, d('providentFundPaise') + employerPf],
    ['ESI payable', 0, d('employeeStateInsurancePaise') + employerEsi],
    ['Professional tax payable', 0, d('professionalTaxPaise')],
    ['Income tax (TDS) payable', 0, d('incomeTaxPaise')],
    ['Staff loans and advances recovered', 0, d('loanAdvanceDeductionPaise')],
    ['Other deductions', 0, d('otherDeductionPaise')],
    ['Salaries payable', 0, sum((p) => p.netPayPaise)],
  ].filter(([, debit, credit]) => debit || credit);
  const debit = lines.reduce((t, l) => t + l[1], 0);
  const credit = lines.reduce((t, l) => t + l[2], 0);
  if (debit !== credit) throw new ApiError(409, 'PAYROLL_JOURNAL_UNBALANCED', 'The payslips of this run do not add up, so no journal was made.');
  return {
    fileName: `Payroll-journal-${run.periodKey}-${run.cafeId}.xlsx`,
    headers: ['Payroll run', 'Month', 'Cafe', 'Account', 'Debit (Rs)', 'Credit (Rs)'],
    rows: [
      ...lines.map(([account, dr, cr]) => [run.payrollRunId, run.periodKey, run.cafeId, account, dr ? rupees(dr).toFixed(2) : '', cr ? rupees(cr).toFixed(2) : '']),
      [run.payrollRunId, run.periodKey, run.cafeId, 'TOTAL', rupees(debit).toFixed(2), rupees(credit).toFixed(2)],
    ],
    count: rows.length,
    problems: [],
    note: 'Employer provident fund and ESI are worked out from the rates. PF admin and insurance charges are not included.',
  };
}

async function buildHistoryFile({ organisationId, run }) {
  const events = await AuditEvent.find({
    organisationId,
    module: 'PAYROLL',
    $or: [{ entityId: run.payrollRunId }, { 'after.payrollRunId': run.payrollRunId }, { 'metadata.payrollRunId': run.payrollRunId }],
  }).sort({ serverTimestamp: 1 }).limit(5000).lean();
  const when = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'medium' });
  return {
    fileName: `Payroll-history-${run.payrollRunId}.xlsx`,
    headers: ['Time (IST)', 'Person', 'Role', 'Action', 'Record', 'Result', 'Reason'],
    rows: events.map((e) => [when.format(e.serverTimestamp), e.actorUserId, e.actorRole, e.action, e.entityId, e.result, e.reason || '']),
    count: events.length,
    problems: [],
    note: '',
  };
}

/** Provident fund and ESI to start a payslip with, when the employee pays them. */
function statutorySuggestion({ details, earnings, periodKey }) {
  const result = {};
  if (!earnings) return result;
  if (details.epfApplicable) {
    result.providentFundPaise = epfMonthlyShares({ wagesPaise: earnings.basicPayPaise, periodKey }).employeeRupees * 100;
  }
  if (details.esiApplicable) {
    const gross = ['basicPayPaise', 'houseRentAllowancePaise', 'otherAllowancePaise'].reduce((t, f) => t + Number(earnings[f] || 0), 0);
    result.employeeStateInsurancePaise = Math.ceil(Number(((gross / 100) * STATUTORY_CONFIG.ESI.EMPLOYEE_RATE).toFixed(4))) * 100;
  }
  return result;
}

module.exports = {
  loadPayDetails,
  getPayDetails,
  updatePayDetails,
  missingBankFields,
  withPayDetails,
  buildBankFile,
  buildEpfFile,
  buildEsiFile,
  buildJournalFile,
  buildHistoryFile,
  statutorySuggestion,
};
