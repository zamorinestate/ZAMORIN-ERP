'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'attendance-end-to-end-test-secret-value-1234567890';
process.env.QR_SIGNING_SECRET = process.env.QR_SIGNING_SECRET || 'attendance-qr-test-secret-value-1234567890';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const qrService = require('../src/services/attendanceQrService');
const { isForgottenSession } = require('../src/modules/attendance/attendanceController');
const { Attendance } = require('../src/modules/attendance/Attendance');
const { AttendanceException } = require('../src/models/AttendanceException');
const { refreshExceptions, settleExceptions } = require('../src/services/attendanceExceptionSweep');
const { generatePdf } = require('../src/utils/exportGenerators');

const person = { userId: 'ST-0001', employeeOrgId: 'ORG-T', employeeAssignedCafes: ['ZC-0001'], employeeRole: 'STAFF' };
const scan = { userId: 'ST-0001', organisationId: 'ORG-T', cafeId: 'ZC-0001', challengeId: 'CH-1' };

test('a scan stays good for the person who made it, and for nobody else', async () => {
  const { punchToken } = qrService.issuePunchPass(scan);
  const result = await qrService.validateChallengeToken(punchToken, person);
  assert.equal(result.cafeId, 'ZC-0001');

  await assert.rejects(
    async () => qrService.validateChallengeToken(punchToken, { ...person, userId: 'ST-0002' }),
    (error) => error.code === 'SCAN_BELONGS_TO_SOMEONE_ELSE'
  );
  await assert.rejects(
    async () => qrService.validateChallengeToken(`${punchToken.slice(0, -4)}0000`, person),
    (error) => error.code === 'INVALID_CHALLENGE_SIGNATURE'
  );
});

test('a scan runs out after five minutes', async (t) => {
  const { punchToken } = qrService.issuePunchPass(scan);
  const later = Date.now() + 5 * 60 * 1000 + 1000;
  t.mock.method(Date, 'now', () => later);
  await assert.rejects(
    async () => qrService.validateChallengeToken(punchToken, person),
    (error) => error.code === 'EXPIRED_ATTENDANCE_QR'
  );
});

test('a missing check-out from an earlier day is forgotten, a night shift is still running', () => {
  const now = Date.parse('2027-01-02T04:00:00Z'); // 9:30 am in India
  assert.equal(isForgottenSession({ businessDate: '2027-01-01', checkInAt: '2027-01-01T03:30:00Z' }, now), true);
  assert.equal(isForgottenSession({ businessDate: '2027-01-01', checkInAt: '2027-01-01T17:30:00Z' }, now), false);
  assert.equal(isForgottenSession({ businessDate: '2027-01-02', checkInAt: '2027-01-02T01:30:00Z' }, now), false);
  assert.equal(isForgottenSession({ businessDate: '2027-01-01', checkInAt: '2027-01-01T03:30:00Z', checkOutAt: '2027-01-01T11:30:00Z' }, now), false);
});

test('a missing check-out becomes an exception and closes once it is corrected', async (t) => {
  const mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  t.after(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  const day = new Date(Date.now() + 330 * 60000 - 2 * 86400000).toISOString().slice(0, 10);
  const key = { organisationId: 'ORG-T', userId: 'ST-0001', businessDate: day };
  await Attendance.create({ ...key, attendanceId: `AT-${day.replace(/-/g, '')}-001`, createdBy: 'ST-0001', cafeId: 'ZC-0001', status: 'CHECKED_IN', checkInAt: new Date(`${day}T03:30:00Z`) });

  await refreshExceptions({ organisationId: 'ORG-T' });
  assert.equal(await AttendanceException.countDocuments({ ...key, type: 'MISSED_PUNCH', status: 'OPEN' }), 1);

  await Attendance.updateOne(key, { $set: { status: 'CHECKED_OUT', checkOutAt: new Date(`${day}T11:30:00Z`) } });
  await settleExceptions(key);
  assert.equal(await AttendanceException.countDocuments({ ...key, type: 'MISSED_PUNCH', status: 'OPEN' }), 0);
});

test('a long attendance PDF has every row, on as many pages as it needs', () => {
  const file = generatePdf({
    reportTitle: 'Attendance',
    columns: [{ header: 'Employee', key: 'name' }],
    rows: Array.from({ length: 150 }, (_, index) => ({ name: `Person ${index + 1}` })),
  });
  const text = Buffer.from(file.buffer || file).toString('latin1');
  assert.ok((text.match(/\/Type\s*\/Page\b(?!s)/g) || []).length > 1, 'more than one page');
  assert.ok(text.includes('Person 150'), 'the last row is printed');
});
