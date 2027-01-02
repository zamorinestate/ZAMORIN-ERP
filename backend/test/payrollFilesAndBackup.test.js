'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

process.env.NODE_ENV = 'test';

const { User } = require('../src/models/User');
const statutory = require('../src/services/payrollStatutoryService');
const files = require('../src/services/payrollFilesService');
const backup = require('../src/services/backupDownloadService');
const { syncZkTecoBiometricPunches } = require('../src/services/hardwareBridgeService');
const { createMaintenanceMiddleware, maintenanceManager } = require('../src/middleware/maintenanceMode');

const organisationId = 'ZAMORIN';
const run = { payrollRunId: 'PR-202612-0001', cafeId: 'ZC-0001', periodKey: '2026-12', status: 'APPROVED' };
const payslip = (employeeUserId, employeeName, basic, extra = {}) => {
  const gross = basic + (extra.allowance || 0);
  const pf = extra.pf || 0;
  const esi = extra.esi || 0;
  return {
    employeeUserId, employeeName, status: extra.status || 'DRAFT',
    earnings: { basicPayPaise: basic, otherAllowancePaise: extra.allowance || 0, grossPayPaise: gross },
    deductions: { providentFundPaise: pf, employeeStateInsurancePaise: esi, totalDeductionPaise: pf + esi },
    attendanceSummary: { payableDays: 31, unpaidLeaveDays: 0 },
    netPayPaise: gross - pf - esi,
  };
};

let mongo;
test.before(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  await mongoose.connect(mongo.getUri('payroll_files'));
  const person = (userId, name) => ({
    _id: new mongoose.Types.ObjectId(), userId, organisationId, name, email: `${userId.toLowerCase()}@example.test`,
    role: 'STAFF', primaryCafeId: 'ZC-0001', assignedCafeIds: ['ZC-0001'], passwordHash: 'not-a-real-hash', accountStatus: 'ACTIVE', createdBy: 'MU-0001', isPrimaryMaster: false,
  });
  await User.collection.insertMany([person('ST-0001', 'Asha Nair'), person('ST-0002', 'Ravi K.'), person('ST-0003', 'Meera')]);
});
test.after(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

test('provident fund follows the ceiling of the month', () => {
  const share = (wages, periodKey, ageYears) => statutory.epfMonthlyShares({ wagesPaise: wages, periodKey, ageYears });
  assert.equal(share(3000000, '2026-08').employeeRupees, 1800);
  assert.deepEqual(share(3000000, '2026-10'), {
    wagesRupees: 25000, pensionWagesRupees: 25000, employeeRupees: 3000, pensionRupees: 2083, employerProvidentRupees: 917,
  });
  assert.equal(share(2000000, '2027-01').employeeRupees, 2400);
  // September 2026: 16 days under Rs 15,000 and 14 days under Rs 25,000.
  assert.equal(statutory.epfContributionWages(2000000, '2026-09'), 1733333);
  // From 58 there is no pension share.
  assert.equal(share(2000000, '2027-01', 60).pensionRupees, 0);
  assert.equal(share(2000000, '2027-01', 60).employerProvidentRupees, 2400);
});

test('the national rule changes on 17 September 2026', async () => {
  assert.equal((await statutory.resolveStatutoryRule('EPF', { effectiveDate: new Date('2026-09-16T12:00:00Z') })).wageCeilingPaise, 1500000);
  assert.equal((await statutory.resolveStatutoryRule('EPF', { effectiveDate: new Date('2026-09-17T12:00:00Z') })).wageCeilingPaise, 2500000);
});

test('pay details are checked, masked and kept when left empty', async () => {
  const save = (input) => files.updatePayDetails({ organisationId, employeeUserId: 'ST-0001', input });
  await assert.rejects(save({ ifsc: 'WRONG' }), /IFSC/);
  await assert.rejects(save({ accountNumber: '12ab' }), /9 to 18 digits/);
  const { details } = await save({
    accountNumber: '5010 0123 4567', ifsc: 'hdfc0000123', uan: '100200300400', esiNumber: '3112345678', pan: 'abcde1234f', epfApplicable: true, esiApplicable: true,
  });
  assert.equal(details.accountNumber, undefined);
  assert.match(details.accountNumberMasked, /4567$/);
  assert.ok(!JSON.stringify(details).includes('100200300400'));
  await save({ accountNumber: '', bankName: 'HDFC Bank' });
  const stored = (await files.loadPayDetails(organisationId, ['ST-0001'])).get('ST-0001');
  assert.equal(stored.accountNumber, '501001234567');
  assert.equal(stored.ifsc, 'HDFC0000123');
  await assert.rejects(files.updatePayDetails({ organisationId: 'OTHER', employeeUserId: 'ST-0001', input: {} }), /not found/);
});

test('the bank list holds only real accounts and names everyone left out', async () => {
  await files.updatePayDetails({ organisationId, employeeUserId: 'ST-0003', input: { paymentMethod: 'CASH' } });
  const file = await files.buildBankFile({
    organisationId, run,
    payslips: [
      payslip('ST-0001', 'Asha Nair', 2000000), payslip('ST-0002', 'Ravi K.', 1500000), payslip('ST-0003', 'Meera', 1000000),
      payslip('ST-0001', 'Asha Nair', 900000, { status: 'VOIDED' }),
    ],
  });
  assert.deepEqual(file.records.map((r) => [r.accountNumber, r.ifscCode, r.amountInRupees]), [['501001234567', 'HDFC0000123', '20000.00']]);
  assert.deepEqual(file.notInFile.map((p) => p.reason), ['Missing bank account number and IFSC', 'Paid by cash']);
});

test('provident fund, ESI and journal files come from the payslips', async () => {
  const payslips = [payslip('ST-0001', 'Asha Nair', 2000000, { pf: 240000, esi: 15000 }), payslip('ST-0002', 'Ravi K.', 1500000, { pf: 180000 })];
  const details = await files.loadPayDetails(organisationId, ['ST-0001', 'ST-0002']);
  const epf = files.buildEpfFile({ run, payslips, details });
  assert.equal(epf.text, '100200300400#~#ASHA NAIR#~#20000#~#20000#~#20000#~#20000#~#2400#~#1666#~#734#~#0#~#0\r\n');
  assert.match(epf.problems[0].reason, /Missing UAN/);
  const esi = files.buildEsiFile({ run, payslips, details });
  assert.deepEqual(esi.rows, [['3112345678', 'ASHA NAIR', 31, 20000, 0, '']]);
  assert.equal(esi.totals.employerRupees, 650);
  const journal = files.buildJournalFile({ run, payslips, details });
  const total = journal.rows.at(-1);
  assert.equal(total[3], 'TOTAL');
  assert.equal(total[4], total[5]);
});

test('a payslip PDF never invents numbers', async () => {
  const text = async (id) => (await statutory.renderZamorinCorporatePayslipPdf(
    await files.withPayDetails(organisationId, { ...payslip(id, 'Person', 2000000), periodKey: '2026-12' }), {}
  )).buffer.toString('latin1');
  const unknown = await text('ST-0002');
  assert.ok(unknown.includes('Bank A/C: Not on file') && unknown.includes('UAN: Not on file'));
  assert.ok(!/100987654321|9012|ABCDEXXXXF/.test(unknown));
  assert.ok((await text('ST-0001')).includes('UAN: 100200300400'));
});

test('suggested provident fund and ESI follow what the employee pays', () => {
  const earnings = { basicPayPaise: 2000000, otherAllowancePaise: 50000 };
  assert.deepEqual(files.statutorySuggestion({ details: {}, earnings, periodKey: '2027-01' }), {});
  assert.deepEqual(files.statutorySuggestion({ details: { epfApplicable: true, esiApplicable: true }, earnings, periodKey: '2027-01' }), {
    providentFundPaise: 240000, employeeStateInsurancePaise: 15400,
  });
});

test('a backup restores every record with its exact type', async () => {
  const db = mongoose.connection.db;
  const sample = { _id: new mongoose.Types.ObjectId(), at: new Date('2026-12-31T18:30:00Z'), file: Buffer.from([0, 255, 10]), price: mongoose.Types.Decimal128.fromString('12.50'), whole: new mongoose.mongo.Double(5), text: 'ചായ\nline' };
  await db.collection('samples').insertOne(sample);
  await db.collection('sessions').insertOne({ refreshTokenHash: 'secret' });
  const file = path.join(os.tmpdir(), `backup-${process.pid}.gz`);
  const made = await backup.writeDatabaseCopy(db, fs.createWriteStream(file), { organisationId, actorUserId: 'MU-0001' });
  const raw = zlib.gunzipSync(fs.readFileSync(file)).toString();
  assert.ok(!raw.includes('refreshTokenHash'));

  const target = mongoose.connection.useDb('restored_copy').db;
  const restored = await backup.restoreDatabaseCopy(() => fs.createReadStream(file), target);
  assert.equal(restored.total, made.total);
  const options = { promoteValues: false };
  assert.deepEqual(
    JSON.stringify(await target.collection('samples').findOne({}, options)), JSON.stringify(await db.collection('samples').findOne({}, options))
  );
  assert.equal(await target.collection('users').countDocuments(), 3);
  // Never over existing records.
  await assert.rejects(backup.restoreDatabaseCopy(() => fs.createReadStream(file), target), /already has records/);

  const bytes = fs.readFileSync(file);
  fs.writeFileSync(file, bytes.subarray(0, bytes.length - 40));
  await assert.rejects(backup.readDatabaseCopy(fs.createReadStream(file)), /not usable/);
  fs.writeFileSync(file, zlib.gzipSync(raw.replace('Asha', 'Usha')));
  await assert.rejects(backup.readDatabaseCopy(fs.createReadStream(file)), /were changed/);
  fs.writeFileSync(file, zlib.gzipSync(raw.slice(0, raw.lastIndexOf('{"end"'))));
  await assert.rejects(backup.readDatabaseCopy(fs.createReadStream(file)), /cut short/);
  fs.unlinkSync(file);
});

test('only the Primary Master can download a backup', async () => {
  await assert.rejects(backup.downloadBackup({ actor: { organisationId, userId: 'OW-0001', role: 'OWNER' }, output: null }), /Primary Master/);
});

test('the fingerprint clock never returns invented attendance', async () => {
  await assert.rejects(syncZkTecoBiometricPunches(), /not connected/);
});

test('maintenance mode can always be turned off again', () => {
  maintenanceManager.setMaintenanceMode({ enabled: true });
  try {
    let passed = false;
    createMaintenanceMiddleware()({ path: '/api/v1/system/maintenance', method: 'POST' }, {}, () => { passed = true; });
    assert.ok(passed);
  } finally {
    maintenanceManager.setMaintenanceMode({ enabled: false });
  }
});
