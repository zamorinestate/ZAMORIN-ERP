'use strict';

const crypto = require('node:crypto');
const { AttendanceQrChallenge } = require('../models/AttendanceQrChallenge');
const { AttendanceSubmission } = require('../models/AttendanceSubmission');
const { AttendanceOfflineLease } = require('../models/AttendanceOfflineLease');
const { DeviceRegistration } = require('../models/DeviceRegistration');
const { DeviceSecurityEvent } = require('../models/DeviceSecurityEvent');
const { Attendance } = require('../modules/attendance/Attendance');
const { Cafe } = require('../models/Cafe');
const ApiError = require('../utils/ApiError');
const mongoose = require('mongoose');
const { User } = require('../models/User');

// Fail closed in production: the rotating QR challenge must be signed with a
// configured secret (validated at boot by the startup validator). Dev/test keep
// a deterministic local fallback.
const QR_SIGNING_SECRET =
  process.env.QR_SIGNING_SECRET ||
  (process.env.NODE_ENV === 'production' ? null : 'zamorin_qr_master_signing_secret_key_2026_dsec');

// How long a person has to finish the location check and photo after scanning.
const PUNCH_PASS_SECONDS = 5 * 60;
const PUNCH_PASS_PREFIX = 'ZAM_PASS_';

/** Secret for the compact QR text. Never a value that is published in the source code of a live server. */
function compactTokenSecret() {
  const secret = process.env.ATTENDANCE_QR_SECRET || QR_SIGNING_SECRET;
  if (!secret) {
    throw new ApiError(500, 'QR_SIGNING_SECRET_NOT_CONFIGURED', 'QR_SIGNING_SECRET must be configured.');
  }
  return secret;
}

function sameText(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

/** Staff may only punch at a café they are assigned to. */
function ensureStaffAssigned(role, assignedCafes, cafeId) {
  if (role !== 'STAFF') return;
  const allowed = (assignedCafes || []).map((id) => String(id).toUpperCase());
  if (!allowed.includes(String(cafeId).toUpperCase())) {
    throw new ApiError(403, 'CROSS_CAFE_UNAUTHORIZED', 'You are not assigned to check in at this café.');
  }
}

function calculateDistanceMetres(lat1, lon1, lat2, lon2) {
  const R = 6371000; // Earth radius in metres
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

class AttendanceQrService {
  constructor() {
    // In-process cache; DB (User.attendancePinFailedAttempts/LockedUntil) is the
    // source of truth so lockout survives restarts and is shared across instances.
    this.userPinAttempts = new Map();
  }

  calculateDistance(lat1, lon1, lat2, lon2) {
    return calculateDistanceMetres(lat1, lon1, lat2, lon2);
  }

  async getUserPinAttemptState(userId) {
    const key = String(userId || '').trim().toUpperCase();
    if (this.userPinAttempts.has(key)) {
      return this.userPinAttempts.get(key);
    }

    let state = { failedAttempts: 0, lockedUntil: null };
    try {
      if (mongoose.connection?.readyState === 1) {
        const user = await User.findOne({ userId: key }).lean();
        if (user) {
          state = {
            failedAttempts: Number(user.attendancePinFailedAttempts) || 0,
            lockedUntil: user.attendancePinLockedUntil ? new Date(user.attendancePinLockedUntil) : null,
          };
        }
      }
    } catch (_) {
      // DB unavailable / mocked User — fall back to in-memory default
    }

    this.userPinAttempts.set(key, state);
    return state;
  }

  async setUserPinAttemptState(userId, state) {
    const key = String(userId || '').trim().toUpperCase();
    const normalized = {
      failedAttempts: Number(state?.failedAttempts) || 0,
      lockedUntil: state?.lockedUntil ? new Date(state.lockedUntil) : null,
    };
    this.userPinAttempts.set(key, normalized);

    try {
      if (mongoose.connection?.readyState === 1) {
        await User.updateMany(
          { userId: key },
          {
            $set: {
              attendancePinFailedAttempts: normalized.failedAttempts,
              attendancePinLockedUntil: normalized.lockedUntil,
            },
          }
        );
      }
    } catch (_) {
      // Best-effort persistence; in-memory cache remains authoritative for this process
    }
  }

  async clearUserPinAttemptState(userId) {
    const key = String(userId || '').trim().toUpperCase();
    this.userPinAttempts.delete(key);

    try {
      if (mongoose.connection?.readyState === 1) {
        await User.updateMany(
          { userId: key },
          { $set: { attendancePinFailedAttempts: 0, attendancePinLockedUntil: null } }
        );
      }
    } catch (_) {
      // Best-effort
    }
  }

  /**
   * Generates HMAC-SHA256 signature for challenge payload.
   */
  signPayload(payload) {
    if (!QR_SIGNING_SECRET) {
      throw new ApiError(500, 'QR_SIGNING_SECRET_NOT_CONFIGURED', 'QR_SIGNING_SECRET must be configured.');
    }
    const serialized = JSON.stringify(payload);
    return crypto.createHmac('sha256', QR_SIGNING_SECRET).update(serialized).digest('hex');
  }

  /**
   * Authoritatively issues or retrieves the currently active rotating challenge for an authorised display.
   */
  async getActiveOrNewChallenge({
    organisationId,
    cafeId,
    deviceId = 'OPS_CONSOLE',
    requestedByUserId = 'SYSTEM',
    requestedByRole = 'SYSTEM',
    assignedCafeIds = [],
    rotationIntervalSeconds = 45,
  }) {
    if (!organisationId) {
      throw new ApiError(400, 'ORGANISATION_CONTEXT_REQUIRED', 'Organisation context is required.');
    }
    if (!cafeId) {
      throw new ApiError(400, 'CAFE_ID_REQUIRED', 'A cafeId must be provided to display the attendance QR.');
    }

    // Role-based authorization for displaying the live rotating QR challenge
    if (requestedByRole === 'STAFF') {
      throw new ApiError(403, 'FORBIDDEN', 'Staff members are not permitted to generate or view raw QR challenges.');
    }

    if (requestedByRole === 'CAFE_ADMIN' && Array.isArray(assignedCafeIds) && assignedCafeIds.length > 0) {
      const allowedSet = new Set(assignedCafeIds.map((c) => String(c).toUpperCase()));
      if (!allowedSet.has(String(cafeId).toUpperCase())) {
        throw new ApiError(403, 'CAFE_SCOPE_MISMATCH', 'You are not authorised to display Attendance QR for this café.');
      }
    }

    const cafe = await Cafe.findOne({ cafeId, organisationId }).lean();
    if (!cafe) {
      throw new ApiError(404, 'CAFE_NOT_FOUND', 'Café not found in organisation.');
    }

    // 8-Second Pre-Expiry Threshold:
    // When querying for an active challenge, only return an existing challenge if it has > 8s remaining TTL.
    // This prevents handing a client a challenge that will expire while the employee is aligning their camera in-flight.
    // NOTE: This is NOT a post-expiry grace window. Once Date.now() > expiresAt, punches are strictly rejected with 403.
    let challenge = await AttendanceQrChallenge.findOne({
      organisationId,
      cafeId,
      isRevoked: false,
      expiresAt: { $gt: new Date(Date.now() + 8 * 1000) },
    }).sort({ expiresAt: -1 });

    if (!challenge) {
      const challengeId = `CHL_${Date.now()}_${crypto.randomBytes(8).toString('hex')}`;
      const opaqueToken = `ZAM_ATT_${crypto.randomBytes(32).toString('hex')}`;
      const fallbackPin = Math.floor(100000 + Math.random() * 900000).toString();
      const issuedAt = new Date();
      const expiresAt = new Date(Date.now() + rotationIntervalSeconds * 1000);
      const nonce = crypto.randomBytes(16).toString('hex');

      const envelopeData = {
        ver: 1,
        cid: challengeId,
        did: deviceId || 'OPS_CONSOLE',
        cafeId,
        orgId: organisationId,
        iat: Math.floor(issuedAt.getTime() / 1000),
        exp: Math.floor(expiresAt.getTime() / 1000),
        nonce,
        purpose: 'ATTENDANCE_PUNCH',
      };

      const signature = this.signPayload(envelopeData);

      challenge = await AttendanceQrChallenge.create({
        challengeId,
        opaqueToken,
        organisationId,
        deviceId: deviceId || 'OPS_CONSOLE',
        cafeId,
        fallbackPin,
        purpose: 'ATTENDANCE_PUNCH',
        issuedByUserId: requestedByUserId || 'SYSTEM',
        issuedByRole: requestedByRole || 'SYSTEM',
        rotationIntervalSeconds,
        issuedAt,
        expiresAt,
        nonce,
        signature,
      });
    } else if (!challenge.opaqueToken) {
      const opaqueToken = `ZAM_ATT_${crypto.randomBytes(32).toString('hex')}`;
      challenge.opaqueToken = opaqueToken;
      await AttendanceQrChallenge.updateOne({ _id: challenge._id }, { $set: { opaqueToken } });
    }

    const envelope = {
      ver: 1,
      cid: challenge.challengeId,
      did: challenge.deviceId,
      cafeId: challenge.cafeId,
      orgId: challenge.organisationId,
      iat: Math.floor(challenge.issuedAt.getTime() / 1000),
      exp: Math.floor(challenge.expiresAt.getTime() / 1000),
      nonce: challenge.nonce,
      purpose: challenge.purpose || 'ATTENDANCE_PUNCH',
      sig: challenge.signature,
    };

    const expiresAtSec = Math.floor(challenge.expiresAt.getTime() / 1000);
    const issuedAtSec = Math.floor(challenge.issuedAt.getTime() / 1000);
    const dotPayload = `${challenge.challengeId}.${challenge.organisationId}.${challenge.cafeId}.${issuedAtSec}.${expiresAtSec}`;
    const dotSig = crypto.createHmac('sha256', compactTokenSecret()).update(dotPayload).digest('hex');
    const dotToken = `${challenge.challengeId}.${challenge.organisationId}.${challenge.cafeId}.${expiresAtSec}.${dotSig}`;

    return {
      challengeId: challenge.challengeId,
      purpose: challenge.purpose || 'ATTENDANCE_PUNCH',
      envelope,
      qrToken: dotToken,
      dotToken,
      opaqueToken: challenge.opaqueToken,
      qrString: JSON.stringify(envelope),
      cafeId: challenge.cafeId,
      cafeName: cafe.name,
      fallbackPin: challenge.fallbackPin,
      issuedAt: challenge.issuedAt,
      expiresAt: challenge.expiresAt,
      rotationIntervalSeconds: challenge.rotationIntervalSeconds || rotationIntervalSeconds,
      remainingSeconds: Math.max(0, Math.floor((challenge.expiresAt.getTime() - Date.now()) / 1000)),
    };
  }

  /**
   * The QR changes every 45 seconds, but the location check and the photo come after the scan.
   * A successful scan therefore gives that one person a pass to finish within a few minutes.
   */
  issuePunchPass({ userId, organisationId, cafeId, challengeId }) {
    const expiresAt = Date.now() + PUNCH_PASS_SECONDS * 1000;
    const data = Buffer.from(JSON.stringify({ userId, organisationId, cafeId, challengeId, expiresAt })).toString('base64url');
    const signature = crypto.createHmac('sha256', compactTokenSecret()).update(`pass.${data}`).digest('hex');
    return { punchToken: `${PUNCH_PASS_PREFIX}${data}.${signature}`, punchTokenExpiresAt: new Date(expiresAt) };
  }

  readPunchPass(token, { userId, employeeOrgId, employeeAssignedCafes, employeeRole }) {
    const [data = '', signature = ''] = token.slice(PUNCH_PASS_PREFIX.length).split('.');
    const expected = crypto.createHmac('sha256', compactTokenSecret()).update(`pass.${data}`).digest('hex');
    if (!sameText(signature, expected)) {
      throw new ApiError(403, 'INVALID_CHALLENGE_SIGNATURE', 'This code is not valid. Scan the café QR again.');
    }
    const pass = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (!userId || pass.userId !== userId || pass.organisationId !== employeeOrgId) {
      throw new ApiError(403, 'SCAN_BELONGS_TO_SOMEONE_ELSE', 'This scan belongs to another person. Scan the café QR yourself.');
    }
    if (Date.now() > pass.expiresAt) {
      throw new ApiError(403, 'EXPIRED_ATTENDANCE_QR', 'Too much time passed since you scanned. Scan the café QR again.');
    }
    ensureStaffAssigned(employeeRole, employeeAssignedCafes, pass.cafeId);
    return {
      valid: true,
      verified: true,
      challenge: { challengeId: pass.challengeId, cafeId: pass.cafeId, organisationId: pass.organisationId },
      challengeId: pass.challengeId,
      resolvedCafeId: pass.cafeId,
      cafeId: pass.cafeId,
      organisationId: pass.organisationId,
      expiresAt: new Date(pass.expiresAt),
    };
  }

  /**
   * Validates a scanned QR token and resolves the authoritative organisationId and cafeId.
   */
  async validateChallengeToken(qrToken, { employeeOrgId, employeeAssignedCafes = [], employeeRole = 'STAFF', userId = null } = {}) {
    if (!qrToken) {
      throw new ApiError(400, 'QR_TOKEN_REQUIRED', 'Scan the café QR code first.');
    }

    const trimmedToken = typeof qrToken === 'string' ? qrToken.trim() : '';

    if (trimmedToken.startsWith(PUNCH_PASS_PREFIX)) {
      return this.readPunchPass(trimmedToken, { userId, employeeOrgId, employeeAssignedCafes, employeeRole });
    }

    // Branch 0: Opaque High-Entropy Token (ZAM_ATT_<hex>)
    // Privacy-hardened architecture: Does not expose organisationId, cafeId, or DB identifiers in QR payload
    if (trimmedToken.startsWith('ZAM_ATT_')) {
      const challenge = await AttendanceQrChallenge.findOne({ opaqueToken: trimmedToken });
      if (!challenge || challenge.isRevoked) {
        throw new ApiError(404, 'QR_CHALLENGE_NOT_FOUND', 'This is not a current attendance code. Scan the code on the café screen.');
      }

      if (Date.now() > new Date(challenge.expiresAt).getTime()) {
        throw new ApiError(403, 'EXPIRED_ATTENDANCE_QR', 'This code is out of date. Scan the code now on the café screen.');
      }

      if (challenge.purpose && challenge.purpose !== 'ATTENDANCE_PUNCH') {
        throw new ApiError(403, 'INVALID_CHALLENGE_PURPOSE', 'This code is not for attendance.');
      }

      if (employeeOrgId && challenge.organisationId !== String(employeeOrgId).toUpperCase()) {
        throw new ApiError(403, 'ORGANISATION_MISMATCH', 'This code belongs to another company.');
      }

      const resolvedCafeId = challenge.cafeId;
      ensureStaffAssigned(employeeRole, employeeAssignedCafes, resolvedCafeId);

      return {
        valid: true,
        verified: true,
        challenge,
        challengeId: challenge.challengeId,
        resolvedCafeId,
        cafeId: resolvedCafeId,
        resolvedOrgId: challenge.organisationId,
        organisationId: challenge.organisationId,
        expiresAt: challenge.expiresAt,
        purpose: challenge.purpose || 'ATTENDANCE_PUNCH',
      };
    }

    // Branch A: Dot-separated compact token (challengeId.orgId.cafeId.expiresAt.signature)
    if (typeof qrToken === 'string' && !qrToken.trim().startsWith('{')) {
      const parts = qrToken.split('.');
      if (parts.length !== 5) {
        throw new ApiError(400, 'INVALID_CHALLENGE_FORMAT', 'This is not an attendance code.');
      }

      const [tokenCid, tokenOrgId, tokenCafeId, tokenExp, tokenSig] = parts;
      const expSec = Number(tokenExp);
      if (isNaN(expSec)) {
        throw new ApiError(400, 'INVALID_CHALLENGE_FORMAT', 'This is not an attendance code.');
      }

      if (Date.now() > expSec * 1000) {
        throw new ApiError(403, 'EXPIRED_ATTENDANCE_QR', 'This code is out of date. Scan the code now on the café screen.');
      }

      // Only a code that this server issued and still holds can be accepted.
      const challenge = await AttendanceQrChallenge.findOne({ challengeId: tokenCid });
      if (!challenge || challenge.isRevoked) {
        throw new ApiError(404, 'QR_CHALLENGE_NOT_FOUND', 'This is not a current attendance code. Scan the code on the café screen.');
      }

      const issuedAtSec = Math.floor(new Date(challenge.issuedAt).getTime() / 1000);
      const expiresAtSec = Math.floor(new Date(challenge.expiresAt).getTime() / 1000);
      const signed = `${challenge.challengeId}.${challenge.organisationId}.${challenge.cafeId}.${issuedAtSec}.${expiresAtSec}`;
      const expected = crypto.createHmac('sha256', compactTokenSecret()).update(signed).digest('hex');
      const unchanged = tokenOrgId === challenge.organisationId && tokenCafeId === challenge.cafeId && expSec === expiresAtSec;
      if (!unchanged || !sameText(tokenSig, expected)) {
        throw new ApiError(403, 'INVALID_CHALLENGE_SIGNATURE', 'This is not a valid attendance code. Scan the café QR again.');
      }

      if (employeeOrgId && tokenOrgId !== employeeOrgId) {
        throw new ApiError(403, 'ORGANISATION_MISMATCH', 'This code belongs to another company.');
      }

      ensureStaffAssigned(employeeRole, employeeAssignedCafes, tokenCafeId);

      return {
        valid: true,
        verified: true,
        challenge,
        challengeId: tokenCid,
        resolvedCafeId: tokenCafeId,
        cafeId: tokenCafeId,
        organisationId: tokenOrgId,
        expiresAt: new Date(expSec * 1000),
      };
    }

    // Branch B: JSON / base64 object envelope
    let envelopeData;
    if (typeof qrToken === 'string') {
      try {
        envelopeData = JSON.parse(qrToken);
      } catch (_) {
        try {
          envelopeData = JSON.parse(Buffer.from(qrToken, 'base64').toString('utf8'));
        } catch (e) {
          throw new ApiError(400, 'INVALID_QR_PAYLOAD', 'This is not an attendance code.');
        }
      }
    } else if (typeof qrToken === 'object' && qrToken !== null) {
      envelopeData = qrToken;
    } else {
      throw new ApiError(400, 'INVALID_QR_PAYLOAD', 'This is not an attendance code.');
    }

    if (!envelopeData.sig || !envelopeData.cid) {
      throw new ApiError(400, 'INVALID_QR_STRUCTURE', 'This is not an attendance code.');
    }

    if (envelopeData.purpose && envelopeData.purpose !== 'ATTENDANCE_PUNCH') {
      throw new ApiError(400, 'INVALID_QR_PURPOSE', 'This code is not for attendance.');
    }

    const { sig, ...dataToVerify } = envelopeData;
    const expectedSig = this.signPayload(dataToVerify);
    if (sig !== expectedSig) {
      throw new ApiError(400, 'INVALID_QR_SIGNATURE', 'This is not a valid attendance code. Scan the café QR again.');
    }

    const challenge = await AttendanceQrChallenge.findOne({ challengeId: envelopeData.cid });
    if (!challenge || challenge.isRevoked) {
      throw new ApiError(404, 'QR_CHALLENGE_NOT_FOUND', 'This is not a current attendance code. Scan the code on the café screen.');
    }

    if (new Date() > challenge.expiresAt) {
      throw new ApiError(400, 'QR_CHALLENGE_EXPIRED', 'This code is out of date. Scan the code now on the café screen.');
    }

    if (employeeOrgId && challenge.organisationId !== employeeOrgId) {
      throw new ApiError(403, 'ORGANISATION_MISMATCH', 'This code belongs to another company.');
    }

    const resolvedCafeId = challenge.cafeId;
    ensureStaffAssigned(employeeRole, employeeAssignedCafes, resolvedCafeId);

    return {
      valid: true,
      verified: true,
      challenge,
      challengeId: challenge.challengeId,
      resolvedCafeId,
      cafeId: resolvedCafeId,
      organisationId: challenge.organisationId,
      issuedAt: challenge.issuedAt,
      expiresAt: challenge.expiresAt,
    };
  }

  /**
   * Server-authoritative distance calculation and geofence verification against Cafe.address.
   */
  async verifyGeofence({ cafeId, latitude, longitude, accuracyMeters }) {
    if (typeof latitude !== 'number' || typeof longitude !== 'number') {
      throw new ApiError(400, 'COORDINATES_REQUIRED', 'Valid numeric GPS latitude and longitude are required.');
    }

    const cafeDoc = await Cafe.findOne({ cafeId }).lean();
    if (!cafeDoc) {
      throw new ApiError(404, 'CAFE_NOT_FOUND', 'Café not found.');
    }

    if (
      !cafeDoc.address ||
      typeof cafeDoc.address.latitude !== 'number' ||
      typeof cafeDoc.address.longitude !== 'number'
    ) {
      throw new ApiError(
        422,
        'GEOFENCE_NOT_CONFIGURED',
        'Attendance Geofence Not Configured: Café location coordinates are missing in system administration.'
      );
    }

    if (typeof accuracyMeters === 'number' && accuracyMeters > 100) {
      throw new ApiError(
        422,
        'LOW_GPS_ACCURACY',
        `GPS accuracy (${Math.round(accuracyMeters)}m) is too poor to verify presence. Please move near a window or open area and retry.`
      );
    }

    const distance = calculateDistanceMetres(
      latitude,
      longitude,
      cafeDoc.address.latitude,
      cafeDoc.address.longitude
    );

    const allowedRadius = cafeDoc.geofenceRadiusMeters || cafeDoc.address.geofenceRadiusMetres || 100;
    if (distance > allowedRadius) {
      throw new ApiError(
        403,
        'OUTSIDE_GEOFENCE_RADIUS',
        'You are outside the authorised attendance location.'
      );
    }

    return {
      valid: true,
      verified: true,
      geofenceVerified: true,
      distanceMeters: Math.round(distance),
      allowedRadiusMeters: allowedRadius,
      accuracyMeters: typeof accuracyMeters === 'number' ? Math.round(accuracyMeters) : null,
      cafeId,
      cafeName: cafeDoc.name,
    };
  }

  /**
   * Issues a rotating QR attendance challenge for an active bound cafe device.
   */
  async issueChallenge({ organisationId, deviceId, cafeId, correlationId }) {
    const device = await DeviceRegistration.findOne({ deviceId, status: 'ACTIVE', deviceClass: 'CAFE_OWNED' });
    if (!device) {
      throw new Error('DEVICE_NOT_REGISTERED_OR_INACTIVE');
    }

    if (device.assignedCafeId !== cafeId) {
      throw new Error('DEVICE_CAFE_SCOPE_MISMATCH');
    }

    const challengeId = `CHL_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const fallbackPin = Math.floor(100000 + Math.random() * 900000).toString(); // 6 digits
    const issuedAt = new Date();
    const expiresAt = new Date(Date.now() + 60 * 1000); // 60 seconds TTL
    const nonce = crypto.randomBytes(8).toString('hex');

    const envelopeData = {
      ver: 1,
      cid: challengeId,
      did: deviceId,
      cafeId,
      iat: Math.floor(issuedAt.getTime() / 1000),
      exp: Math.floor(expiresAt.getTime() / 1000),
      nonce,
    };

    const signature = this.signPayload(envelopeData);

    const challengeDoc = await AttendanceQrChallenge.create({
      challengeId,
      organisationId,
      deviceId,
      cafeId,
      fallbackPin,
      issuedAt,
      expiresAt,
      nonce,
      signature,
    });

    return {
      challengeId,
      envelope: {
        ...envelopeData,
        sig: signature,
      },
      fallbackPin,
      expiresAt,
      rotationIntervalSeconds: 20,
    };
  }

  /**
   * Submits and validates a QR attendance scan from an authenticated staff personal session.
   */
  async submitAttendance({ organisationId, userId, cafeId, challengeEnvelope, fallbackPin, idempotencyKey, clientScannedAt, latitude, longitude, correlationId }) {
    if (!idempotencyKey) {
      throw new Error('IDEMPOTENCY_KEY_REQUIRED');
    }

    const idempotencyKeyHash = crypto.createHash('sha256').update(String(idempotencyKey)).digest('hex');

    // 1. Check Idempotency Submission
    const existingSubmission = await AttendanceSubmission.findOne({
      organisationId,
      userId,
      idempotencyKeyHash,
    });

    if (existingSubmission) {
      return {
        submissionId: existingSubmission.submissionId,
        result: existingSubmission.result,
        transition: existingSubmission.transition,
        serverReceivedAt: existingSubmission.serverReceivedAt,
        idempotentReplay: true,
      };
    }

    // Geofence Validation if coordinates are provided
    if (typeof latitude === 'number' && typeof longitude === 'number') {
      const cafeDoc = await Cafe.findOne({ cafeId }).lean();
      if (
        cafeDoc &&
        cafeDoc.address &&
        typeof cafeDoc.address.latitude === 'number' &&
        typeof cafeDoc.address.longitude === 'number'
      ) {
        const distance = calculateDistanceMetres(
          latitude,
          longitude,
          cafeDoc.address.latitude,
          cafeDoc.address.longitude
        );
        const maxRadius = cafeDoc.address.geofenceRadiusMetres || 100;
        if (distance > maxRadius) {
          throw new Error(
            `GEOFENCE_RADIUS_EXCEEDED: Distance ${Math.round(distance)}m exceeds allowed radius of ${maxRadius}m`
          );
        }
      }
    }

    // 2. Resolve and Validate Challenge
    let challenge = null;
    let envelopeData = null;

    if (challengeEnvelope) {
      if (typeof challengeEnvelope === 'string') {
        try {
          envelopeData = JSON.parse(Buffer.from(challengeEnvelope, 'base64').toString('utf8'));
        } catch (e) {
          envelopeData = JSON.parse(challengeEnvelope);
        }
      } else {
        envelopeData = challengeEnvelope;
      }

      const { sig, ...dataToVerify } = envelopeData;
      const expectedSig = this.signPayload(dataToVerify);
      if (sig !== expectedSig) {
        throw new Error('INVALID_QR_SIGNATURE');
      }

      challenge = await AttendanceQrChallenge.findOne({ challengeId: envelopeData.cid });
    } else if (fallbackPin) {
      const userAttempt = await this.getUserPinAttemptState(userId);
      if (userAttempt.lockedUntil && userAttempt.lockedUntil > new Date()) {
        throw new Error('FALLBACK_PIN_USER_LOCKED_TOO_MANY_ATTEMPTS');
      }

      challenge = await AttendanceQrChallenge.findOne({
        cafeId,
        fallbackPin,
        expiresAt: { $gt: new Date() },
      });

      if (!challenge) {
        userAttempt.failedAttempts += 1;
        if (userAttempt.failedAttempts >= 5) {
          userAttempt.lockedUntil = new Date(Date.now() + 15 * 60 * 1000);
        }
        await this.setUserPinAttemptState(userId, userAttempt);
        throw new Error('INVALID_OR_EXPIRED_FALLBACK_PIN');
      }

      // Reset user failure counter on successful PIN match
      await this.clearUserPinAttemptState(userId);
    } else {
      throw new Error('CHALLENGE_ENVELOPE_OR_PIN_REQUIRED');
    }

    if (!challenge) {
      throw new Error('CHALLENGE_NOT_FOUND_OR_EXPIRED');
    }

    if (new Date() > challenge.expiresAt) {
      throw new Error('QR_CHALLENGE_EXPIRED');
    }

    if (challenge.cafeId !== cafeId) {
      throw new Error('QR_CAFE_SCOPE_MISMATCH');
    }

    // 3. Determine Transition & Prevent Tuple Replay
    const today = new Date().toISOString().split('T')[0];
    let attendance = await Attendance.findOne({
      organisationId,
      userId,
      businessDate: today,
    });

    let transition = 'CHECK_IN';
    if (attendance && attendance.checkInAt && !attendance.checkOutAt) {
      transition = 'CHECK_OUT';
    } else if (attendance && attendance.checkInAt && attendance.checkOutAt) {
      throw new Error('ATTENDANCE_ALREADY_COMPLETED_FOR_TODAY');
    }

    // Check challenge tuple replay
    const tupleCheck = await AttendanceSubmission.findOne({
      challengeId: challenge.challengeId,
      userId,
      transition,
    });

    if (tupleCheck) {
      throw new Error('QR_CHALLENGE_ALREADY_USED_BY_USER_FOR_TRANSITION');
    }

    const submissionId = `SUB_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const serverReceivedAt = new Date();

    // 4. Atomic Attendance Record Update
    const datePart = today.replaceAll('-', '');
    const timeSlice = Date.now().toString().slice(-6);
    const randDigits = Math.floor(1000 + Math.random() * 9000).toString();
    const generatedAttendanceId = `AT-${datePart}-${timeSlice}${randDigits}`;

    if (transition === 'CHECK_IN') {
      if (!attendance) {
        attendance = new Attendance({
          attendanceId: generatedAttendanceId,
          organisationId,
          cafeId,
          userId,
          businessDate: today,
          checkInAt: serverReceivedAt,
          status: 'CHECKED_IN',
          checkInSource: 'SELF',
          checkInRecordedBy: userId,
          timezone: 'Asia/Kolkata',
          createdBy: userId,
          updatedBy: userId,
        });
      } else {
        attendance.checkInAt = serverReceivedAt;
        attendance.status = 'CHECKED_IN';
        attendance.checkInSource = 'SELF';
        attendance.checkInRecordedBy = userId;
        attendance.updatedBy = userId;
      }
    } else {
      if (attendance) {
        attendance.checkOutAt = serverReceivedAt;
        attendance.status = 'CHECKED_OUT';
        attendance.checkOutSource = 'SELF';
        attendance.checkOutRecordedBy = userId;
        attendance.updatedBy = userId;
      } else {
        attendance = new Attendance({
          attendanceId: generatedAttendanceId,
          organisationId,
          cafeId,
          userId,
          businessDate: today,
          checkOutAt: serverReceivedAt,
          status: 'CHECKED_OUT',
          checkOutSource: 'SELF',
          checkOutRecordedBy: userId,
          timezone: 'Asia/Kolkata',
          createdBy: userId,
          updatedBy: userId,
        });
      }
    }

    await attendance.save();

    // 5. Save Immutable Submission Record
    await AttendanceSubmission.create({
      submissionId,
      organisationId,
      userId,
      cafeId,
      deviceId: challenge.deviceId,
      challengeId: challenge.challengeId,
      idempotencyKeyHash,
      transition,
      challengeIssuedAt: challenge.issuedAt,
      clientScannedAt: clientScannedAt ? new Date(clientScannedAt) : serverReceivedAt,
      serverReceivedAt,
      isOffline: false,
      result: 'ACCEPTED',
      correlationId,
    });

    return {
      submissionId,
      result: 'ACCEPTED',
      transition,
      serverReceivedAt,
      idempotentReplay: false,
    };
  }

  /**
   * Issues a bounded offline signing lease to a verified cafe device.
   */
  async issueOfflineLease({ organisationId, deviceId, cafeId, durationMinutes = 480, correlationId }) {
    const device = await DeviceRegistration.findOne({ deviceId, status: 'ACTIVE', deviceClass: 'CAFE_OWNED' });
    if (!device || device.assignedCafeId !== cafeId) {
      throw new Error('DEVICE_UNAUTHORIZED_FOR_OFFLINE_LEASE');
    }

    const leaseId = `LEASE_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const serverNotBefore = new Date();
    const serverNotAfter = new Date(Date.now() + durationMinutes * 60 * 1000);

    const leasePayload = {
      leaseId,
      deviceId,
      cafeId,
      notBefore: Math.floor(serverNotBefore.getTime() / 1000),
      notAfter: Math.floor(serverNotAfter.getTime() / 1000),
      policyVersion: device.policyVersion,
    };

    const serverSignature = this.signPayload(leasePayload);

    await AttendanceOfflineLease.create({
      leaseId,
      organisationId,
      deviceId,
      cafeId,
      serverNotBefore,
      serverNotAfter,
      maxSequence: 5000,
      policyVersion: device.policyVersion,
      serverSignature,
      status: 'ACTIVE',
    });

    await DeviceSecurityEvent.create({
      eventId: `DEV_EVT_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
      organisationId,
      deviceId,
      deviceClass: 'CAFE_OWNED',
      cafeId,
      actorUserId: 'SYSTEM',
      actorRole: 'CAFE_ADMIN',
      eventType: 'OFFLINE_LEASE_ISSUED',
      severity: 'INFO',
      metadata: { leaseId, durationMinutes },
      correlationId,
    });

    return {
      leaseId,
      serverNotBefore,
      serverNotAfter,
      serverSignature,
    };
  }
}

module.exports = new AttendanceQrService();
