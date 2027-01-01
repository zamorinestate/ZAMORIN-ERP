'use strict';

process.env.MFA_ENCRYPTION_KEY = process.env.MFA_ENCRYPTION_KEY || '0123456789abcdef'.repeat(4);

const test = require('node:test');
const assert = require('node:assert/strict');

const { User } = require('../src/models/User');
const auditService = require('../src/services/auditService');
const { hashPassword } = require('../src/services/authService');
const { generateTotpCode } = require('../src/services/mfaService');
const controller = require('../src/controllers/authController');

const PASSWORD = 'correct-horse-battery-staple';

async function call(handler, body, session) {
  const result = {};
  const response = {
    status(code) { result.status = code; return response; },
    json(payload) { result.body = payload; return response; },
  };
  await new Promise((resolve, reject) => {
    const request = { auth: { organisationId: 'ORG-T', userId: 'USR-1' }, body, authenticatedSession: session };
    Promise.resolve(handler(request, response, reject)).then(resolve, reject);
  });
  return result;
}

const codeFor = (secret, offset = 0) => generateTotpCode(secret, Date.now() + offset).code;

test('a signed-in user sets up and replaces an authenticator app', async (t) => {
  const user = {
    userId: 'USR-1',
    email: 'owner@example.com',
    passwordHash: await hashPassword(PASSWORD),
    mfaEnabled: false,
    recoveryCodeHashes: [],
    save: async () => {},
  };
  let steppedUp = 0;
  const session = { markStepUpVerified: async () => { steppedUp += 1; } };
  t.mock.method(User, 'findOne', () => ({ select: async () => user }));
  t.mock.method(auditService, 'recordRequestAudit', async () => {});

  const fails = (promise, code) => assert.rejects(promise, (err) => err.code === code);

  await fails(call(controller.startMfaEnrollment, { password: 'wrong' }), 'INVALID_PASSWORD');
  const started = await call(controller.startMfaEnrollment, { password: PASSWORD });
  const secret = started.body.data.manualEntrySecret;
  assert.equal(user.mfaEnabled, false, 'nothing changes until a code is confirmed');

  const confirmed = await call(controller.confirmMfaEnrollment, { code: codeFor(secret) }, session);
  assert.equal(confirmed.body.data.recoveryCodes.length, 10);
  assert.equal(user.mfaEnabled, true);
  assert.equal(steppedUp, 1);

  // Replacing it needs more than the password.
  await fails(call(controller.startMfaEnrollment, { password: PASSWORD }), 'CURRENT_MFA_CODE_REQUIRED');
  await fails(call(controller.startMfaEnrollment, { password: PASSWORD, currentCode: 'WRONG-CODE' }), 'INVALID_RECOVERY_CODE');
  const recoveryCode = confirmed.body.data.recoveryCodes[0];
  assert.equal((await call(controller.startMfaEnrollment, { password: PASSWORD, currentCode: recoveryCode })).status, 200);
  await fails(call(controller.startMfaEnrollment, { password: PASSWORD, currentCode: recoveryCode }), 'INVALID_RECOVERY_CODE');
});
