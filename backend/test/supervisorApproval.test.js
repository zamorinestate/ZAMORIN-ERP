'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');

const { User } = require('../src/models/User');
const { defaultLimiter } = require('../src/services/distributedRateLimiter');
const auditService = require('../src/services/auditService');
const approvals = require('../src/services/supervisorApprovalService');

const auth = { organisationId: 'ORG-T', userId: 'USR-TILL', role: 'CAFE_ADMIN', email: 'till@example.com' };
const cafeId = 'ZC-0001';
const rejects = (promise, code) => assert.rejects(promise, (err) => err.code === code);

test('manager approval for till actions', async (t) => {
  const managers = [
    { userId: 'USR-MGR', role: 'CAFE_ADMIN', name: 'Mgr', email: 'mgr@example.com', operatorPinHash: await bcrypt.hash('482913', 4) },
    { userId: 'USR-BOSS', role: 'MASTER', name: 'Boss', email: 'boss@example.com', appPinEnabled: true, appPinHash: await bcrypt.hash('730165', 4) },
    { userId: 'USR-OFF', role: 'MASTER', name: 'Off', email: '', appPinEnabled: false, appPinHash: await bcrypt.hash('915372', 4) },
  ];
  let lastQuery = null;
  t.mock.method(User, 'find', (query) => {
    lastQuery = query;
    const chain = { select: () => chain, limit: () => chain, lean: async () => managers };
    return chain;
  });
  t.mock.method(auditService, 'recordAuditEvent', async () => {});
  t.beforeEach(() => defaultLimiter.reset());

  await t.test('accepts a manager operator PIN or an enabled app PIN', async () => {
    assert.equal((await approvals.verifySupervisorPin({ auth, cafeId, pin: '482913', action: 'X' })).userId, 'USR-MGR');
    assert.equal((await approvals.verifySupervisorPin({ auth, cafeId, pin: '730165', action: 'X' })).userId, 'USR-BOSS');
  });

  await t.test('never looks at the PIN of the person asking, or at other cafés', async () => {
    assert.deepEqual(lastQuery.userId, { $ne: 'USR-TILL' });
    assert.equal(lastQuery.organisationId, 'ORG-T');
    assert.equal(lastQuery.$or[1].$or[0].primaryCafeId, cafeId);
  });

  await t.test('refuses built-in codes, disabled PINs and wrong PINs', async () => {
    for (const pin of ['9999', 'SUPERVISOR', '915372', '']) {
      await rejects(approvals.verifySupervisorPin({ auth, cafeId, pin, action: 'X' }), 'SUPERVISOR_PIN_INVALID');
    }
  });

  await t.test('locks after five wrong PINs, even for the right one', async () => {
    for (let i = 0; i < 5; i += 1) {
      await rejects(approvals.verifySupervisorPin({ auth, cafeId, pin: '111222', action: 'X' }), 'SUPERVISOR_PIN_INVALID');
    }
    await rejects(approvals.verifySupervisorPin({ auth, cafeId, pin: '482913', action: 'X' }), 'SUPERVISOR_APPROVAL_LOCKED');
  });

  await t.test('emailed code works once, for one bill and one person', async () => {
    const otp = approvals.issueVoidOtp({ auth, billId: 'BILL-1' });
    await rejects(approvals.consumeVoidOtp({ auth, cafeId, billId: 'BILL-2', otp }), 'CANCELLATION_OTP_INVALID');
    await rejects(approvals.consumeVoidOtp({ auth: { ...auth, userId: 'USR-X' }, cafeId, billId: 'BILL-1', otp }), 'CANCELLATION_OTP_INVALID');
    await approvals.consumeVoidOtp({ auth, cafeId, billId: 'BILL-1', otp });
    await rejects(approvals.consumeVoidOtp({ auth, cafeId, billId: 'BILL-1', otp }), 'CANCELLATION_OTP_INVALID');
  });

  await t.test('codes go to managers on record', async () => {
    assert.deepEqual(await approvals.approverEmails({ auth, cafeId }), ['mgr@example.com', 'boss@example.com']);
  });
});
