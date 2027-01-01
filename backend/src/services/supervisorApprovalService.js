'use strict';

/**
 * Manager approval for till actions (voids, large discounts, high-value open items).
 *
 * An approval is either the manager's own 6-digit PIN (the app PIN or the operator
 * PIN stored on their account) or a one-use code emailed to the café's managers.
 * There are no built-in codes.
 */

const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');

const { User } = require('../models/User');
const { ApiError } = require('../utils/ApiError');
const { defaultLimiter } = require('./distributedRateLimiter');
const auditService = require('./auditService');

const MAX_FAILED_ATTEMPTS = 5;
const LOCK_MS = 15 * 60 * 1000;
const VOID_OTP_TTL_MS = 5 * 60 * 1000;
const MAX_OTP_ATTEMPTS = 5;
const MAX_MANAGERS_CHECKED = 50;
const LIMITS = { maxAttempts: MAX_FAILED_ATTEMPTS, windowMs: LOCK_MS, lockoutMs: LOCK_MS };

const voidOtps = new Map();

const normalize = (value) => String(value || '').trim().toUpperCase();

function limiterKey(auth) {
  return {
    organisationId: normalize(auth.organisationId),
    userId: normalize(auth.userId),
    scope: 'PIN',
    deviceId: 'SUPERVISOR_APPROVAL',
  };
}

async function assertNotLocked(auth) {
  const state = await defaultLimiter.isLocked(limiterKey(auth), LIMITS);
  if (state.locked) {
    throw new ApiError(429, 'SUPERVISOR_APPROVAL_LOCKED', 'Too many wrong approval codes. Please try again in 15 minutes.');
  }
}

/** Active managers who may approve for this café: every Master, and the café's own admins. */
function managersQuery(auth, cafeId) {
  const query = {
    organisationId: normalize(auth.organisationId),
    accountStatus: 'ACTIVE',
    $or: [
      { role: 'MASTER' },
      { role: 'CAFE_ADMIN', $or: [{ primaryCafeId: normalize(cafeId) }, { assignedCafeIds: normalize(cafeId) }] },
    ],
  };
  // Nobody approves their own request.
  query.userId = { $ne: normalize(auth.userId) };
  return query;
}

async function recordDenied({ auth, cafeId, action, entityId }) {
  try {
    await auditService.recordAuditEvent({
      organisationId: normalize(auth.organisationId),
      cafeId: normalize(cafeId),
      actorUserId: auth.userId,
      actorRole: auth.role,
      module: 'POS',
      action: 'SUPERVISOR_APPROVAL_DENIED',
      entityType: 'POS_APPROVAL',
      entityId: entityId || action,
      result: 'DENIED',
      riskClassification: 'HIGH',
      correlationId: crypto.randomUUID(),
      metadata: { requestedAction: action },
    });
  } catch (error) {
    console.warn('[POS] Could not record denied approval:', error.message);
  }
}

/**
 * Checks a manager PIN. Returns { userId, role, displayName } of the approving manager,
 * or throws. Wrong PINs count against the person asking, who is locked out after five.
 */
async function verifySupervisorPin({ auth, cafeId, pin, action, entityId = null }) {
  await assertNotLocked(auth);

  const value = String(pin || '').trim();
  const now = new Date();
  let approver = null;

  if (/^\d{6}$/.test(value)) {
    const managers = await User.find(managersQuery(auth, cafeId))
      .select('userId role name operatorPinHash operatorPinLockedUntil appPinHash appPinEnabled appPinLockedUntil')
      .limit(MAX_MANAGERS_CHECKED)
      .lean();

    for (const manager of managers) {
      const hashes = [];
      if (manager.operatorPinHash && !(manager.operatorPinLockedUntil > now)) hashes.push(manager.operatorPinHash);
      if (manager.appPinHash && manager.appPinEnabled && !(manager.appPinLockedUntil > now)) hashes.push(manager.appPinHash);
      for (const hash of hashes) {
        if (await bcrypt.compare(value, hash)) {
          approver = manager;
          break;
        }
      }
      if (approver) break;
    }
  }

  if (!approver) {
    await defaultLimiter.recordFailure(limiterKey(auth), LIMITS);
    await recordDenied({ auth, cafeId, action, entityId });
    throw new ApiError(
      403,
      'SUPERVISOR_PIN_INVALID',
      'That PIN does not belong to another manager of this café. Ask a manager to enter their own 6-digit PIN.'
    );
  }

  await defaultLimiter.recordSuccess(limiterKey(auth));
  return {
    userId: approver.userId,
    role: approver.role,
    displayName: approver.name || approver.userId,
  };
}

function otpKey(auth, billId) {
  return `${normalize(auth.organisationId)}:${normalize(billId)}`;
}

/** Creates a one-use code for voiding one bill, asked for by one person. */
function issueVoidOtp({ auth, billId }) {
  const now = Date.now();
  for (const [key, entry] of voidOtps) {
    if (entry.expiresAt <= now) voidOtps.delete(key);
  }
  const otp = String(crypto.randomInt(100000, 1000000));
  voidOtps.set(otpKey(auth, billId), {
    digest: crypto.createHash('sha256').update(otp).digest(),
    requestedBy: normalize(auth.userId),
    expiresAt: now + VOID_OTP_TTL_MS,
    attempts: 0,
  });
  return otp;
}

function discardVoidOtp({ auth, billId }) {
  voidOtps.delete(otpKey(auth, billId));
}

/** Checks and uses up a void code. Throws when it is wrong, expired or already used. */
async function consumeVoidOtp({ auth, cafeId, billId, otp }) {
  await assertNotLocked(auth);

  const key = otpKey(auth, billId);
  const entry = voidOtps.get(key);
  const digest = crypto.createHash('sha256').update(String(otp || '').trim()).digest();

  const valid = Boolean(
    entry &&
    entry.expiresAt > Date.now() &&
    entry.requestedBy === normalize(auth.userId) &&
    crypto.timingSafeEqual(entry.digest, digest)
  );

  if (!valid) {
    if (entry) {
      entry.attempts += 1;
      if (entry.attempts >= MAX_OTP_ATTEMPTS || entry.expiresAt <= Date.now()) voidOtps.delete(key);
    }
    await defaultLimiter.recordFailure(limiterKey(auth), LIMITS);
    await recordDenied({ auth, cafeId, action: 'VOID_BILL', entityId: billId });
    throw new ApiError(403, 'CANCELLATION_OTP_INVALID', 'That code is wrong, expired or already used. Request a new one.');
  }

  voidOtps.delete(key);
  await defaultLimiter.recordSuccess(limiterKey(auth));
}

/** Email addresses of the managers who may approve, never taken from the request. */
async function approverEmails({ auth, cafeId }) {
  const managers = await User.find(managersQuery(auth, cafeId))
    .select('email')
    .limit(MAX_MANAGERS_CHECKED)
    .lean();
  const emails = managers.map((manager) => String(manager.email || '').trim().toLowerCase()).filter(Boolean);
  const configured = String(process.env.STORE_MANAGER_EMAIL || '').trim().toLowerCase();
  if (configured) emails.push(configured);
  const own = String(auth.email || '').trim().toLowerCase();
  return [...new Set(emails)].filter((email) => email !== own);
}

module.exports = {
  verifySupervisorPin,
  issueVoidOtp,
  discardVoidOtp,
  consumeVoidOtp,
  approverEmails,
  VOID_OTP_TTL_MS,
};
