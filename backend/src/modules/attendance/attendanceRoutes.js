'use strict';

/**
 * ATTENDANCE & SHIFTS ROUTES (SCREEN 004)
 * Mounted at: /api/v1/attendance (registered in routes/index.js)
 */

const express = require('express');

const {
  authenticate,
} = require('../../middleware/authenticate');

const {
  getAttendanceOverview,
  getLiveAttendance,
  recordMasterManualAttendance,
  getEmployeeMonthlyCalendar,
  getAttendanceSummary,
  getRoster,
  saveRoster,
  publishRoster,
  decideOvertime,
  getOvertimeList,
  getExceptionList,
  resolveException,
  closePeriod,
  reopenPeriod,
  purgeSelfieEvidence,
  getServerTime,
  getStaffPolicy,
  getStaffToday,
  staffCheckIn,
  staffCheckOut,
  staffStartBreak,
  staffEndBreak,
  correctAttendance,
  previewRecalculation,
  getStaffHistory,
  requestStaffCorrection,
  getMyCorrections,
  getPendingCorrections,
  reviewStaffCorrection,
  recordStaffAttestation,
  getActiveCafeQr,
  verifyScannedQr,
  verifyPunchGeofence,
  uploadPunchSelfie,
  getEvidenceMedia,
  getAttendanceEvidenceRecord,
} = require('./attendanceController');

const { attachDeviceContext } = require('../../middleware/deviceContext');

const { ApiError } = require('../../utils/ApiError');

const router = express.Router();

/** Leaving needs the same proof as arriving: the café's QR, the location and a photo. */
function requirePunchProof(request, _response, next) {
  const { qrToken, latitude, longitude, selfieMediaId, selfieFileId } = request.body || {};
  if (!qrToken) return next(new ApiError(400, 'QR_TOKEN_REQUIRED', 'Scan the attendance QR shown at the café.'));
  if (typeof latitude !== 'number' || typeof longitude !== 'number') {
    return next(new ApiError(400, 'GEOLOCATION_REQUIRED', 'Your location is needed to check out.'));
  }
  if (!selfieMediaId && !selfieFileId) {
    return next(new ApiError(400, 'SELFIE_EVIDENCE_REQUIRED', 'A live photo is needed to check out.'));
  }
  return next();
}

router.use(authenticate);
router.use(attachDeviceContext);

// Staff Self-Service Endpoints
router.get('/server-time', getServerTime);
router.get('/policy', getStaffPolicy);
router.get('/today', getStaffToday);
router.get('/history', getStaffHistory);
router.post('/check-in', staffCheckIn);
router.post('/check-out', requirePunchProof, staffCheckOut);
router.post('/break/start', staffStartBreak);
router.post('/break/end', staffEndBreak);
router.post('/corrections', requestStaffCorrection);
router.get('/corrections/mine', getMyCorrections);
router.get('/corrections/pending', getPendingCorrections);
router.post('/corrections/:requestId/review', reviewStaffCorrection);
router.post('/attestation', recordStaffAttestation);

// Secure Presence & Rotating QR Verification
router.get('/qr/active', getActiveCafeQr);
router.post('/qr/verify', verifyScannedQr);
router.post('/geofence/verify', verifyPunchGeofence);
router.post('/evidence/upload', uploadPunchSelfie);
router.get('/evidence/media/:mediaId', getEvidenceMedia);
router.get('/evidence/record/:attendanceId', getAttendanceEvidenceRecord);

// Overview & Live Presence
router.get('/overview', getAttendanceOverview);
router.get('/live', getLiveAttendance);
router.get('/', getLiveAttendance);

// Master & Management Attendance Mutation & Correction
router.post('/master-manual', recordMasterManualAttendance);
router.post('/manual', recordMasterManualAttendance);
router.patch('/:attendanceId', correctAttendance);
router.patch('/:attendanceId/correct', correctAttendance);
router.post('/preview-recalculation', previewRecalculation);

// Employee Attendance 360 Calendar
router.get('/calendar-360/:userId', getEmployeeMonthlyCalendar);

// Shift Roster
router.get('/summary', getAttendanceSummary);
router.get('/roster', getRoster);
router.post('/roster', saveRoster);
router.post('/roster/:rosterId/publish', publishRoster);

// Overtime & Exceptions
router.get('/overtime', getOvertimeList);
router.post('/overtime/decide', decideOvertime);
router.get('/exceptions', getExceptionList);
router.post('/exceptions/:exceptionId/resolve', resolveException);

// Period Closure & Reopen
router.post('/periods/:periodId/close', closePeriod);
router.post('/periods/:periodId/reopen', reopenPeriod);

// Privacy & Selfie Evidence Purge (Primary Master)
router.post('/evidence/purge', purgeSelfieEvidence);

module.exports = router;