'use strict';

/**
 * ATTENDANCE & SHIFTS CONTROLLER (SCREEN 004)
 */

const {
  Attendance,
  ATTENDANCE_STATUSES,
  ATTENDANCE_SOURCES,
} = require('./Attendance');

const {
  calculateAttendanceMetrics,
} = require('../../services/attendanceCalculationService');

const {
  AttendanceCorrectionRequest,
} = require('../../models/AttendanceCorrectionRequest');

const {
  AttendancePeriod,
  PERIOD_STATUSES,
} = require('../../models/AttendancePeriod');

const {
  ShiftRoster,
} = require('../../models/ShiftRoster');

const {
  AttendanceException,
} = require('../../models/AttendanceException');

const {
  HolidayCalendar,
} = require('../../models/HolidayCalendar');

const {
  PayrollRun,
} = require('../../models/PayrollRun');

const {
  resolveEmployeeShiftForDate,
  buildShiftDateTime,
  getWeekStartDate,
} = require('../../services/shiftResolverService');

const {
  Cafe,
} = require('../../models/Cafe');

const {
  User,
} = require('../../models/User');

const {
  SequenceCounter,
} = require('../../models/SequenceCounter');

const {
  asyncHandler,
} = require('../../utils/asyncHandler');

const {
  ApiError,
} = require('../../utils/ApiError');

const {
  recordRequestAudit,
  recordAuditEvent,
} = require('../../services/auditService');

const crypto = require('node:crypto');
const { notifyStaff, listCafeManagerIds } = require('../../services/staffNotificationService');
const rosterService = require('../../services/rosterService');
const { refreshExceptions, settleExceptions } = require('../../services/attendanceExceptionSweep');
const attendanceSummaryService = require('../../services/attendanceSummaryService');
const attendanceQrService = require('../../services/attendanceQrService');
const { defaultStorageService } = require('../../services/storageAdapterService');
const { PrivateFile } = require('../../models/PrivateFile');
const { AttendanceSubmission } = require('../../models/AttendanceSubmission');

// Days on which the person worked, whatever happened to the record afterwards.
const WORKED_STATUSES = ['CHECKED_IN', 'ON_BREAK', 'CHECKED_OUT', 'MANUALLY_CORRECTED', 'HALF_DAY'];

// A session from an earlier day that is this old was forgotten, not still running.
const FORGOTTEN_AFTER_MS = 16 * 60 * 60 * 1000;

function isForgottenSession(attendance, now = Date.now()) {
  return Boolean(attendance?.checkInAt && !attendance.checkOutAt)
    && attendance.businessDate < getIstBusinessDate(new Date(now))
    && now - new Date(attendance.checkInAt).getTime() > FORGOTTEN_AFTER_MS;
}

function normalizeIdentifier(value) {
  return typeof value === 'string'
    ? value.trim().toUpperCase()
    : '';
}

function getIstBusinessDate(date = new Date()) {
  return new Intl.DateTimeFormat(
    'en-CA',
    {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }
  ).format(date);
}

function ensureCafeOperationsAllowed(request) {
  if (request.auth.role === 'VENDOR') {
    throw new ApiError(403, 'PERMISSION_DENIED', 'Vendor persona has no access to internal workforce or attendance records.');
  }
  if (!['MASTER', 'OWNER', 'CAFE_ADMIN'].includes(request.auth.role)) {
    throw new ApiError(403, 'PERMISSION_DENIED', 'Unauthorized workforce access.');
  }
  if (['MASTER', 'OWNER'].includes(request.auth.role)) return;
  if (request.auth.privilegeProfile === 'SELF_ONLY') {
    throw new ApiError(403, 'PERMISSION_DENIED', 'This computer is not approved yet. Ask a master to approve it under Devices & Sessions.');
  }
}

function ensureCafeAccess(request, cafeId) {
  if (request.auth.role === 'MASTER') return;
  ensureCafeOperationsAllowed(request);
  const assigned = (request.auth.assignedCafeIds || []).map((c) => String(c).trim().toUpperCase());
  if (!assigned.length && request.auth.role === 'OWNER') {
    throw new ApiError(403, 'CROSS_CAFE_RESOURCE_DENIED', 'Owner has no assigned cafés.');
  }
  if (!assigned.includes(String(cafeId).trim().toUpperCase())) {
    const errCode = request.auth.role === 'OWNER' ? 'CROSS_CAFE_RESOURCE_DENIED' : 'CAFE_ACCESS_DENIED';
    throw new ApiError(403, errCode, 'You do not have access to this café.');
  }
}

// Throws 423 if the Attendance period for businessDate is LOCKED
async function ensurePeriodNotLocked(organisationId, businessDate) {
  if (!businessDate || typeof businessDate !== 'string') return;
  const mongoose = require('mongoose');
  const isDbReady = mongoose.connection?.readyState === 1;
  const isStubbed = typeof AttendancePeriod.findOne === 'function' && AttendancePeriod.findOne !== mongoose.Model.findOne;
  if (!isDbReady && !isStubbed) return;
  try {
    const parts = businessDate.slice(0, 7).split('-').map(Number);
    if (parts.length < 2 || isNaN(parts[0]) || isNaN(parts[1])) return;
    const [year, month] = parts;
    const period = await AttendancePeriod.findOne({ organisationId, year, month }).lean();
    if (period && period.status === 'LOCKED') {
      throw new ApiError(423, 'PERIOD_LOCKED', 'Attendance for this month is closed. The main owner account must reopen the month first.');
    }
  } catch (err) {
    if (err.statusCode === 423) throw err;
  }
}

// Flag a PayrollRun as needing recalculation after Attendance change (audit only; never mutates PAID)
/** Adds each employee's name to rows that only carry a userId. */
async function withEmployeeNames(organisationId, rows) {
  const ids = [...new Set((rows || []).map((row) => row.userId).filter(Boolean))];
  const mongoose = require('mongoose');
  if (!ids.length || mongoose.connection?.readyState !== 1) return rows;
  const users = await User.find({ organisationId, userId: { $in: ids } }).select('userId name').lean();
  const names = new Map(users.map((user) => [user.userId, user.name]));
  return rows.map((row) => ({ ...row, name: names.get(row.userId) || row.userId }));
}

/** India clock time (HH:MM) on the business date, a full timestamp, or now. */
function resolvePunchTime(businessDate, clock, timestamp) {
  if (clock) {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(clock)) {
      throw new ApiError(400, 'INVALID_TIME', 'Enter the time as HH:MM.');
    }
    return buildShiftDateTime(businessDate, clock);
  }
  const value = timestamp ? new Date(timestamp) : new Date();
  if (Number.isNaN(value.getTime())) throw new ApiError(400, 'INVALID_TIME', 'Enter a valid time.');
  return value;
}

/** The planned hours for a day. Without a rostered or default shift there are none. */
function scheduleFromShift(businessDate, shift) {
  if (!shift?.startTime || !shift?.endTime) {
    return { shiftId: null, shiftName: 'No shift planned', scheduledStartAt: null, scheduledEndAt: null, graceMinutes: null };
  }
  const scheduledStartAt = buildShiftDateTime(businessDate, shift.startTime);
  const scheduledEndAt = buildShiftDateTime(businessDate, shift.endTime);
  if (scheduledEndAt <= scheduledStartAt) scheduledEndAt.setDate(scheduledEndAt.getDate() + 1);
  return { shiftId: shift.shiftId || null, shiftName: shift.shiftName || 'Assigned shift', scheduledStartAt, scheduledEndAt, graceMinutes: shift.graceMinutes ?? 15 };
}

/** Replaces the recorded breaks with the total a manager entered. */
function applyBreakTotal(attendance, minutes) {
  const total = Math.max(0, Number(minutes) || 0);
  if (total === (attendance.breakMinutes || 0)) return;
  const startedAt = attendance.checkInAt ? new Date(attendance.checkInAt) : new Date();
  attendance.breaks = total
    ? [{ startedAt, endedAt: new Date(startedAt.getTime() + total * 60000), durationMinutes: total }]
    : [];
  attendance.breakMinutes = total;
}

async function flagPayrollRecalculationRequired(organisationId, cafeId, businessDate, actorUserId) {
  if (!businessDate || typeof businessDate !== 'string') return;
  const mongoose = require('mongoose');
  if (mongoose.connection?.readyState !== 1) return;
  try {
    const periodKey = businessDate.slice(0, 7);
    const run = await PayrollRun.findOne({ organisationId, cafeId, periodKey }).lean();
    if (!run) return;
    const finalized = ['APPROVED', 'PAID', 'VOIDED'].includes(run.status);
    await recordAuditEvent({
      module: 'PAYROLL',
      action: finalized ? 'ATTENDANCE_CHANGE_ON_FINALIZED_PAYROLL' : 'ATTENDANCE_PAYROLL_RECALCULATION_REQUIRED',
      entityType: 'PayrollRun',
      entityId: run.payrollRunId,
      systemGenerated: true,
      organisationId,
      metadata: { cafeId, businessDate, actorUserId, payrollStatus: run.status },
    });
  } catch (_) { /* Non-blocking */ }
}

// 1. GET /api/v1/attendance/overview
const getAttendanceOverview = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const businessDate = request.query.date || getIstBusinessDate();

  ensureCafeOperationsAllowed(request);

  const filter = { organisationId, businessDate };
  if (request.query.cafeId) {
    const normCafe = normalizeIdentifier(request.query.cafeId);
    ensureCafeAccess(request, normCafe);
    filter.cafeId = normCafe;
  } else if (request.auth.role === 'OWNER') {
    const assigned = (request.auth.assignedCafeIds || []).map((c) => String(c).trim().toUpperCase()).filter(Boolean);
    if (!assigned.length) {
      throw new ApiError(403, 'CROSS_CAFE_RESOURCE_DENIED', 'Owner has no assigned cafés.');
    }
    filter.cafeId = { $in: assigned };
  } else if (request.auth.role !== 'MASTER') {
    filter.cafeId = { $in: request.auth.assignedCafeIds };
  }

  const attendanceRecords = await Attendance.find(filter).lean();
  let allCafes = [];
  if (request.auth.role === 'MASTER') {
    allCafes = await Cafe.find({ organisationId, status: 'ACTIVE' }).lean();
  } else {
    allCafes = await Cafe.find({ organisationId, cafeId: { $in: request.auth.assignedCafeIds }, status: 'ACTIVE' }).lean();
  }

  let presentNow = 0;
  let onTime = 0;
  let late = 0;
  let absent = 0;
  let onLeave = 0;
  let missingPunches = 0;
  let overtimePending = 0;

  const needsAttention = [];

  for (const record of attendanceRecords) {
    if (record.status === 'CHECKED_IN' || record.status === 'ON_BREAK') presentNow++;
    if (record.isLate) late++;
    else if (WORKED_STATUSES.includes(record.status)) onTime++;

    if (record.status === 'ABSENT') absent++;
    if (record.status === 'ON_LEAVE') onLeave++;
    if (record.status === 'MISSED_PUNCH') {
      missingPunches++;
    }

    if (record.overtimeStatus === 'PENDING_REVIEW' || record.overtimeStatus === 'VERIFIED_BY_ADMIN') {
      overtimePending++;
    }

    if (record.isLate || record.geofenceException || record.qrException) {
      needsAttention.push({
        type: record.isLate ? 'LATE_ARRIVAL' : 'VERIFICATION_EXCEPTION',
        severity: 'MEDIUM',
        userId: record.userId,
        cafeId: record.cafeId,
        businessDate: record.businessDate,
        message: record.isLate ? `Late check-in recorded for ${record.userId}` : `Location/QR exception on punch`,
      });
    }
  }

  const rosters = allCafes.length
    ? await ShiftRoster.find({
        organisationId,
        cafeId: { $in: allCafes.map((cafe) => cafe.cafeId) },
        weekStartDate: getWeekStartDate(businessDate),
        status: { $in: ['PUBLISHED', 'LOCKED'] },
      }).lean()
    : [];
  const planned = rosters.flatMap((roster) =>
    (roster.assignments || [])
      .filter((entry) => entry.date === businessDate)
      .map((entry) => ({ ...entry, cafeId: roster.cafeId }))
  );

  // Someone on today's roster whose start time passed 15 minutes ago without a check-in.
  const recorded = new Set(attendanceRecords.map((record) => record.userId));
  for (const entry of planned) {
    const startedAt = buildShiftDateTime(businessDate, entry.startTime);
    if (!recorded.has(entry.userId) && Date.now() > startedAt.getTime() + 15 * 60000) {
      recorded.add(entry.userId);
      absent++;
      needsAttention.unshift({
        type: 'NOT_ARRIVED',
        severity: 'HIGH',
        userId: entry.userId,
        cafeId: entry.cafeId,
        businessDate,
        message: `Shift started at ${entry.startTime}, no check-in yet`,
      });
    }
  }

  // Shifts from earlier days that were never checked out.
  const openFilter = {
    organisationId,
    businessDate: { $gte: rosterService.addDays(businessDate, -31), $lt: businessDate },
    status: { $in: ['CHECKED_IN', 'ON_BREAK'] },
    checkOutAt: null,
  };
  if (filter.cafeId) openFilter.cafeId = filter.cafeId;
  const forgotten = await Attendance.find(openFilter).sort({ businessDate: -1 }).limit(100).lean();
  for (const record of forgotten) {
    if (record.businessDate >= businessDate) continue;
    missingPunches++;
    needsAttention.push({
      type: 'MISSING_CHECK_OUT',
      severity: 'HIGH',
      userId: record.userId,
      cafeId: record.cafeId,
      businessDate: record.businessDate,
      message: `No check-out on ${record.businessDate}`,
    });
  }

  const cafeWorkforce = allCafes.map((cafe) => {
    const present = attendanceRecords.filter(
      (record) => record.cafeId === cafe.cafeId && ['CHECKED_IN', 'ON_BREAK'].includes(record.status)
    ).length;
    const scheduled = planned.filter((entry) => entry.cafeId === cafe.cafeId).length;
    return {
      cafeId: cafe.cafeId,
      cafeName: cafe.name,
      scheduled,
      present,
      adequacyStatus: scheduled > 0 ? (present >= scheduled ? 'ADEQUATE' : 'UNDERSTAFFED') : 'NO_ROSTER',
    };
  });

  // Taken from published rosters only; 0 when none is published.
  const scheduledToday = planned.length;

  return response.status(200).json({
    success: true,
    data: {
      kpis: {
        scheduledToday,
        presentNow,
        onTime,
        late,
        absent,
        onLeave,
        missingPunches,
        overtimePending,
      },
      cafeWorkforce,
      needsAttention: await withEmployeeNames(organisationId, needsAttention.slice(0, 20)),
    },
    correlationId: request.correlationId || null,
  });
});

// 2. GET /api/v1/attendance/live
const getLiveAttendance = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  const businessDate = request.query.date || getIstBusinessDate();

  ensureCafeOperationsAllowed(request);

  const filter = { organisationId, businessDate };
  if (request.query.cafeId) {
    const normCafe = normalizeIdentifier(request.query.cafeId);
    ensureCafeAccess(request, normCafe);
    filter.cafeId = normCafe;
  } else if (request.auth.role === 'OWNER') {
    const assigned = (request.auth.assignedCafeIds || []).map((c) => String(c).trim().toUpperCase()).filter(Boolean);
    if (!assigned.length) {
      throw new ApiError(403, 'CROSS_CAFE_RESOURCE_DENIED', 'Owner has no assigned cafés.');
    }
    filter.cafeId = { $in: assigned };
  } else if (request.auth.role !== 'MASTER') {
    filter.cafeId = { $in: request.auth.assignedCafeIds };
  }

  if (request.query.status) {
    filter.status = request.query.status.toUpperCase();
  }

  const records = await Attendance.find(filter)
    .sort({ checkInAt: -1 })
    .lean();

  return response.status(200).json({
    success: true,
    data: { attendance: await withEmployeeNames(organisationId, records) },
    correlationId: request.correlationId || null,
  });
});

// 3. POST /api/v1/attendance/master-manual (Primary Master authority)
const recordMasterManualAttendance = asyncHandler(async (request, response) => {
  const {
    userId: rawUserId,
    cafeId: rawCafeId,
    businessDate = getIstBusinessDate(),
    eventType = 'CHECK_IN', // 'CHECK_IN' | 'CHECK_OUT' | 'FULL_DAY' | 'ON_LEAVE'
    time = null, // full date and time
    checkInTime = null, // HH:MM, India time
    checkOutTime = null, // HH:MM, India time
    reason,
    notes = '',
  } = request.body || {};

  if (!['MASTER', 'CAFE_ADMIN'].includes(request.auth.role)) {
    throw new ApiError(403, 'PERMISSION_DENIED', 'Only Master or Café Admin can record manual attendance.');
  }

  ensureCafeOperationsAllowed(request);

  const userId = normalizeIdentifier(rawUserId);
  const cafeId = normalizeIdentifier(rawCafeId);

  if (!userId) throw new ApiError(400, 'USER_ID_REQUIRED', 'Employee userId is required.');
  if (!cafeId) throw new ApiError(400, 'CAFE_ID_REQUIRED', 'cafeId is required.');
  if (!reason || !reason.trim()) throw new ApiError(400, 'REASON_REQUIRED', 'A reason for manual attendance entry is required.');

  ensureCafeAccess(request, cafeId);

  rosterService.requireDate(businessDate, 'Date');
  if (businessDate > getIstBusinessDate()) {
    throw new ApiError(400, 'DATE_IN_FUTURE', 'Attendance cannot be recorded for a future date.');
  }
  await ensurePeriodNotLocked(request.auth.organisationId, businessDate);

  const source = request.auth.role === 'MASTER' ? 'MASTER' : 'CAFE_ADMIN';
  const wantsIn = ['CHECK_IN', 'FULL_DAY'].includes(eventType);
  const wantsOut = ['CHECK_OUT', 'FULL_DAY'].includes(eventType);
  if (!wantsIn && !wantsOut && eventType !== 'ON_LEAVE') {
    throw new ApiError(400, 'INVALID_EVENT_TYPE', 'Choose check-in, check-out, full day or leave.');
  }

  let attendance = await Attendance.findOne({
    organisationId: request.auth.organisationId,
    userId,
    businessDate,
  });

  const inTime = wantsIn ? resolvePunchTime(businessDate, checkInTime, time) : null;
  let outTime = wantsOut ? resolvePunchTime(businessDate, checkOutTime, time) : null;
  const start = inTime || attendance?.checkInAt || null;

  if (wantsIn && attendance?.checkInAt) {
    throw new ApiError(409, 'ALREADY_CHECKED_IN', 'This person already has a check-in for that day. Edit that record instead.');
  }
  if (wantsOut && !start) {
    throw new ApiError(409, 'NO_CHECK_IN', 'There is no check-in for that day. Choose "Full day" and enter both times.');
  }
  if (eventType === 'ON_LEAVE' && attendance?.checkInAt) {
    throw new ApiError(409, 'ALREADY_CHECKED_IN', 'This person worked that day, so it cannot be marked as leave.');
  }
  // A check-out earlier than the check-in belongs to the next morning.
  if (outTime && checkOutTime && outTime <= new Date(start)) outTime = new Date(outTime.getTime() + 86400000);
  if (outTime && outTime <= new Date(start)) {
    throw new ApiError(400, 'INVALID_TIMES', 'The check-out time must be after the check-in time.');
  }
  const limit = Date.now() + 60000;
  if ((inTime && inTime.getTime() > limit) || (outTime && outTime.getTime() > limit)) {
    throw new ApiError(400, 'TIME_IN_FUTURE', 'The time cannot be in the future.');
  }

  if (!attendance) {
    const attendanceId = await SequenceCounter.generateId({
      organisationId: request.auth.organisationId,
      sequenceKey: 'ATTENDANCE',
      prefix: `AT-${businessDate.replace(/-/g, '')}`,
      minimumDigits: 3,
    });
    attendance = new Attendance({
      attendanceId,
      organisationId: request.auth.organisationId,
      cafeId,
      userId,
      businessDate,
      createdBy: request.auth.userId,
      rawTimeEvents: [],
    });
  }

  if (inTime) {
    const shift = await resolveEmployeeShiftForDate({
      organisationId: request.auth.organisationId,
      userId,
      cafeId,
      businessDate,
    });
    Object.assign(attendance, scheduleFromShift(businessDate, shift), {
      checkInAt: inTime,
      checkInSource: source,
      checkInRecordedBy: request.auth.userId,
      status: 'CHECKED_IN',
    });
  }
  if (outTime) {
    attendance.checkOutAt = outTime;
    attendance.checkOutSource = source;
    attendance.checkOutRecordedBy = request.auth.userId;
    attendance.status = 'CHECKED_OUT';
  }
  if (eventType === 'ON_LEAVE') attendance.status = 'ON_LEAVE';

  attendance.isManualEntry = true;
  attendance.updatedBy = request.auth.userId;
  if (notes.trim()) attendance.notes = notes.trim();
  for (const [type, timestamp] of [['CHECK_IN', inTime], ['CHECK_OUT', outTime]]) {
    if (timestamp) {
      attendance.rawTimeEvents.push({
        eventType: type,
        timestamp,
        source,
        recordedByUserId: request.auth.userId,
        notes: reason.trim(),
      });
    }
  }

  await attendance.save();
  await settleExceptions({ organisationId: request.auth.organisationId, userId, businessDate });

  await recordRequestAudit({
    request,
    module: 'ATTENDANCE',
    action: request.auth.role === 'MASTER' ? 'MASTER_MANUAL_ATTENDANCE_RECORDED' : 'CAFE_ADMIN_MANUAL_ATTENDANCE_RECORDED',
    entityType: 'Attendance',
    entityId: attendance.attendanceId,
    metadata: {
      userId,
      cafeId,
      businessDate,
      eventType,
      reason,
      operatorSessionId: request.auth.operatorSession?.sessionId || null,
      deviceId: request.auth.deviceContext?.deviceId || null,
    },
  });

  return response.status(200).json({
    success: true,
    message: 'Manual attendance successfully recorded with full audit trail.',
    data: { attendance },
    correlationId: request.correlationId || null,
  });
});

// 4. GET /api/v1/attendance/calendar-360/:userId
const getEmployeeMonthlyCalendar = asyncHandler(async (request, response) => {
  const normUserId = normalizeIdentifier(request.params.userId);
  const year = Number(request.query.year) || new Date().getFullYear();
  const month = Number(request.query.month) || new Date().getMonth() + 1;

  const monthStr = String(month).padStart(2, '0');
  const datePrefix = `${year}-${monthStr}`;

  // P0-A08: Strict employee privacy check & Cafe Admin boundary enforcement
  if (request.auth.role === 'STAFF') {
    if (request.auth.userId !== normUserId) {
      throw new ApiError(403, 'FORBIDDEN', 'Staff members may only view their own attendance records.');
    }
  } else if (!['MASTER', 'OWNER'].includes(request.auth.role)) {
    ensureCafeOperationsAllowed(request);
  }

  const filter = {
    organisationId: request.auth.organisationId,
    userId: normUserId,
    businessDate: { $regex: `^${datePrefix}` },
  };

  if (!['MASTER', 'STAFF'].includes(request.auth.role)) {
    filter.cafeId = { $in: request.auth.assignedCafeIds || [] };
  }

  const records = await Attendance.find(filter).sort({ businessDate: 1 }).lean();

  let totalWorkedMinutes = 0;
  let totalOvertimeMinutes = 0;
  let daysPresent = 0;
  let daysLate = 0;
  let daysAbsent = 0;

  for (const r of records) {
    totalWorkedMinutes += r.totalWorkedMinutes || 0;
    totalOvertimeMinutes += r.approvedOvertimeMinutes || 0;
    if (WORKED_STATUSES.includes(r.status)) daysPresent++;
    if (r.isLate) daysLate++;
    if (r.status === 'ABSENT') daysAbsent++;
  }

  return response.status(200).json({
    success: true,
    data: {
      userId: normUserId,
      year,
      month,
      summary: {
        totalHoursWorked: (totalWorkedMinutes / 60).toFixed(1),
        totalOvertimeHours: (totalOvertimeMinutes / 60).toFixed(1),
        daysPresent,
        daysLate,
        daysAbsent,
      },
      records,
    },
    correlationId: request.correlationId || null,
  });
});

// 4b. GET /api/v1/attendance/summary?month=YYYY-MM&cafeId=
const getAttendanceSummary = asyncHandler(async (request, response) => {
  ensureCafeOperationsAllowed(request);
  const month = String(request.query.month || getIstBusinessDate().slice(0, 7));
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    throw new ApiError(400, 'INVALID_MONTH', 'Month must look like 2027-01.');
  }

  let cafeIds = null;
  if (request.query.cafeId) {
    const cafeId = normalizeIdentifier(request.query.cafeId);
    ensureCafeAccess(request, cafeId);
    cafeIds = [cafeId];
  } else if (request.auth.role !== 'MASTER') {
    cafeIds = (request.auth.assignedCafeIds || []).map(normalizeIdentifier).filter(Boolean);
  }

  await refreshExceptions({ organisationId: request.auth.organisationId, cafeIds, month });
  const data = await attendanceSummaryService.monthlySummary({
    organisationId: request.auth.organisationId,
    month,
    cafeIds,
  });
  return response.status(200).json({ success: true, data, correlationId: request.correlationId || null });
});

// 5. Shift Rosters
function resolveRosterCafeId(request, rawCafe) {
  ensureCafeOperationsAllowed(request);
  const cafeId = rawCafe
    ? normalizeIdentifier(rawCafe)
    : (request.auth.assignedCafeIds?.[0] || request.auth.primaryCafeId);
  if (!cafeId) {
    throw new ApiError(400, 'CAFE_ID_REQUIRED', 'A café must be specified to load or save a roster.');
  }
  if (rawCafe) ensureCafeAccess(request, cafeId);
  return cafeId;
}

const getRoster = asyncHandler(async (request, response) => {
  const cafeId = resolveRosterCafeId(request, request.query.cafeId);
  const weekStartDate = getWeekStartDate(
    request.query.weekStartDate
      ? rosterService.requireDate(request.query.weekStartDate, 'Week start date')
      : getIstBusinessDate()
  );
  const { organisationId } = request.auth;

  const [roster, staff, leave] = await Promise.all([
    ShiftRoster.findOne({ organisationId, cafeId, weekStartDate }).lean(),
    rosterService.listRosterStaff({ organisationId, cafeId }),
    rosterService.listApprovedLeave({ organisationId, cafeId, weekStartDate }),
  ]);

  return response.status(200).json({
    success: true,
    data: {
      roster: roster || { cafeId, weekStartDate, status: 'DRAFT', assignments: [] },
      staff,
      leave,
    },
    correlationId: request.correlationId || null,
  });
});

const saveRoster = asyncHandler(async (request, response) => {
  const { weekStartDate, assignments = [], expectedUpdatedAt, status } = request.body || {};
  const cafeId = resolveRosterCafeId(request, request.body?.cafeId);
  const { organisationId, userId: actorUserId } = request.auth;

  const cleanAssignments = rosterService.normaliseAssignments({ weekStartDate, assignments });
  await rosterService.ensureRosterStaff({ organisationId, cafeId, assignments: cleanAssignments });

  let roster = await ShiftRoster.findOne({ organisationId, cafeId, weekStartDate });

  if (roster?.status === 'LOCKED') {
    throw new ApiError(409, 'ROSTER_LOCKED', 'This roster is locked and can no longer be changed.');
  }
  if (
    roster && expectedUpdatedAt && roster.updatedAt &&
    new Date(expectedUpdatedAt).getTime() !== new Date(roster.updatedAt).getTime()
  ) {
    throw new ApiError(409, 'ROSTER_CHANGED', 'Someone else changed this roster. Reload it and try again.');
  }

  let changedUserIds = [];
  if (!roster) {
    roster = new ShiftRoster({
      rosterId: `ROS-${weekStartDate.replace(/-/g, '')}-${cafeId}`,
      organisationId,
      cafeId,
      weekStartDate,
      status: 'DRAFT',
      assignments: cleanAssignments,
      createdByUserId: actorUserId,
    });
  } else {
    if (roster.status === 'PUBLISHED') {
      changedUserIds = rosterService.changedStaff(roster.assignments, cleanAssignments);
    }
    roster.assignments = cleanAssignments;
    if (status === 'DRAFT') roster.status = 'DRAFT';
  }

  await roster.save();

  if (roster.status === 'PUBLISHED' && changedUserIds.length) {
    await rosterService.notifyRosterStaff({
      roster,
      userIds: changedUserIds,
      title: 'Shift Schedule Changed',
      message: `Your shifts for the week starting ${weekStartDate} have changed.`,
      actorUserId,
    });
  }

  return response.status(200).json({
    success: true,
    message: roster.status === 'PUBLISHED'
      ? 'Published roster updated. Affected staff were notified.'
      : 'Shift roster saved as draft.',
    data: { roster },
    correlationId: request.correlationId || null,
  });
});

// 5b. POST /api/v1/attendance/roster/:rosterId/publish
const publishRoster = asyncHandler(async (request, response) => {
  const { rosterId: rawId } = request.params;
  const rosterId = normalizeIdentifier(rawId);

  if (!['MASTER', 'OWNER', 'CAFE_ADMIN'].includes(request.auth.role)) {
    throw new ApiError(403, 'PERMISSION_DENIED', 'Only Master, Owner, or Café Admin can publish a roster.');
  }

  const roster = await ShiftRoster.findOne({
    rosterId,
    organisationId: request.auth.organisationId,
  });

  if (!roster) throw new ApiError(404, 'ROSTER_NOT_FOUND', 'Roster not found.');

  ensureCafeAccess(request, roster.cafeId);

  if (!roster.assignments?.length) {
    throw new ApiError(422, 'ROSTER_EMPTY', 'Add at least one shift before publishing this roster.');
  }

  if (roster.status === 'PUBLISHED') {
    return response.status(200).json({
      success: true, message: 'Roster is already published.', data: { roster: roster.toObject() },
      correlationId: request.correlationId || null,
    });
  }

  // Validate assignments: no duplicate userId+date
  const seen = new Set();
  const errors = [];
  for (const a of (roster.assignments || [])) {
    const key = `${a.userId}|${a.date}`;
    if (seen.has(key)) errors.push(`Duplicate assignment for ${a.userId} on ${a.date}`);
    seen.add(key);
    if (!a.startTime || !a.endTime) errors.push(`Assignment for ${a.userId} on ${a.date} missing startTime/endTime`);
  }
  if (errors.length > 0) {
    throw new ApiError(422, 'ROSTER_VALIDATION_FAILED', errors.join('; '));
  }

  // Archive any previously published roster for the same café+week
  await ShiftRoster.updateMany(
    {
      organisationId: request.auth.organisationId,
      cafeId: roster.cafeId,
      weekStartDate: roster.weekStartDate,
      status: 'PUBLISHED',
      rosterId: { $ne: rosterId },
    },
    { $set: { status: 'ARCHIVED' } }
  );

  roster.status = 'PUBLISHED';
  roster.publishedByUserId = request.auth.userId;
  roster.publishedAt = new Date();
  await roster.save();

  await recordRequestAudit({
    request,
    module: 'ATTENDANCE',
    action: 'ROSTER_PUBLISHED',
    entityType: 'ShiftRoster',
    entityId: rosterId,
    metadata: {
      cafeId: roster.cafeId,
      weekStartDate: roster.weekStartDate,
      assignmentCount: roster.assignments.length,
    },
  });

  await rosterService.notifyRosterStaff({
    roster,
    userIds: [...new Set(roster.assignments.map((a) => a.userId).filter(Boolean))],
    title: 'Shift Schedule Published',
    message: `Your shifts for the week starting ${roster.weekStartDate} have been published.`,
    actorUserId: request.auth.userId,
  });

  return response.status(200).json({
    success: true,
    message: `Roster for week ${roster.weekStartDate} published successfully.`,
    data: { roster: roster.toObject() },
    correlationId: request.correlationId || null,
  });
});

// 5c. GET /api/v1/attendance/roster/shifts — list shift templates available for roster builder
const listShiftsForRoster = asyncHandler(async (request, response) => {
  const { Shift } = require('../../models/Shift');
  const cafeId = request.query.cafeId ? normalizeIdentifier(request.query.cafeId) : null;
  const filter = { organisationId: request.auth.organisationId, isActive: true };
  if (cafeId) filter.$or = [{ cafeId }, { cafeId: null }];
  const shifts = await Shift.find(filter).sort({ isDefault: -1, name: 1 }).lean();
  return response.status(200).json({
    success: true, data: { shifts }, correlationId: request.correlationId || null,
  });
});

// 6. Overtime Decision (CAFE_ADMIN verify -> Primary Master final decision)
const decideOvertime = asyncHandler(async (request, response) => {
  const { attendanceId: rawAttId, decision, approvedMinutes = 0, reason = '' } = request.body || {};
  const attendanceId = normalizeIdentifier(rawAttId);
  if (!['APPROVE', 'REJECT', 'VERIFY_ADMIN'].includes(decision)) {
    throw new ApiError(400, 'INVALID_DECISION', 'Choose to check, approve or reject the overtime.');
  }

  const attendance = await Attendance.findOne({
    attendanceId,
    organisationId: request.auth.organisationId,
  });

  if (!attendance) throw new ApiError(404, 'ATTENDANCE_NOT_FOUND', 'Attendance record not found.');

  ensureCafeAccess(request, attendance.cafeId);
  await ensurePeriodNotLocked(request.auth.organisationId, attendance.businessDate);

  const isPrimary = request.auth.isPrimaryMaster === true;

  if (decision === 'APPROVE') {
    if (!isPrimary || request.auth.role !== 'MASTER') {
      throw new ApiError(403, 'PRIMARY_MASTER_AUTHORITY_REQUIRED', 'Primary Master authority is required for final Overtime decision.');
    }
    attendance.overtimeStatus = 'APPROVED_BY_PRIMARY';
    const worked = attendance.detectedOvertimeMinutes || 0;
    const minutes = Number(approvedMinutes) || worked;
    if (minutes < 0 || minutes > worked) {
      throw new ApiError(400, 'INVALID_OVERTIME_MINUTES', `You can approve up to ${worked} minutes for this day.`);
    }
    attendance.approvedOvertimeMinutes = minutes;
    attendance.overtimeDecidedByUserId = request.auth.userId;
    attendance.overtimeDecidedAt = new Date();
    attendance.overtimeReason = reason.trim();
  } else if (decision === 'VERIFY_ADMIN') {
    if (!['MASTER', 'CAFE_ADMIN'].includes(request.auth.role)) {
      throw new ApiError(403, 'PERMISSION_DENIED', 'Only a manager or the master can check overtime.');
    }
    if (['APPROVED_BY_PRIMARY', 'REJECTED'].includes(attendance.overtimeStatus)) {
      throw new ApiError(409, 'ALREADY_DECIDED', 'The master already decided this overtime.');
    }
    attendance.overtimeStatus = 'VERIFIED_BY_ADMIN';
  } else {
    if (!isPrimary || request.auth.role !== 'MASTER') {
      throw new ApiError(403, 'PRIMARY_MASTER_AUTHORITY_REQUIRED', 'Primary Master authority is required for final Overtime decision.');
    }
    attendance.overtimeStatus = 'REJECTED';
    attendance.approvedOvertimeMinutes = 0;
    attendance.overtimeDecidedByUserId = request.auth.userId;
    attendance.overtimeDecidedAt = new Date();
    attendance.overtimeReason = reason.trim();
  }

  await attendance.save();
  await flagPayrollRecalculationRequired(
    request.auth.organisationId, attendance.cafeId, attendance.businessDate, request.auth.userId
  );
  await recordRequestAudit({
    request,
    module: 'ATTENDANCE',
    action: 'ATTENDANCE_OVERTIME_DECIDED',
    entityType: 'Attendance',
    entityId: attendance.attendanceId,
    metadata: { decision, approvedMinutes: attendance.approvedOvertimeMinutes, reason: reason.trim(), userId: attendance.userId },
  });

  return response.status(200).json({
    success: true,
    message: `Overtime ${decision.toLowerCase()} processed.`,
    data: { attendance },
    correlationId: request.correlationId || null,
  });
});

// 7. Period Closure (Primary Master Lock & Controlled Reopen)
const closePeriod = asyncHandler(async (request, response) => {
  const { periodId: rawPid } = request.params;
  const periodId = normalizeIdentifier(rawPid);

  if (request.auth.role !== 'MASTER' || !request.auth.isPrimaryMaster) {
    throw new ApiError(403, 'PRIMARY_MASTER_AUTHORITY_REQUIRED', 'Only Primary Master can lock attendance periods for payroll.');
  }

  if (!/^PER-\d{4}-(0[1-9]|1[0-2])$/.test(periodId)) {
    throw new ApiError(400, 'INVALID_PERIOD', 'Choose a valid month to close.');
  }
  if (periodId.slice(4) >= getIstBusinessDate().slice(0, 7)) {
    throw new ApiError(409, 'PERIOD_NOT_ENDED', 'This month has not ended yet. Close it once the month is over.');
  }

  let period = await AttendancePeriod.findOne({
    periodId,
    organisationId: request.auth.organisationId,
  });

  if (!period) {
    const [year, month] = periodId.replace('PER-', '').split('-').map(Number);
    period = new AttendancePeriod({
      periodId,
      organisationId: request.auth.organisationId,
      year,
      month,
    });
  }

  await refreshExceptions({ organisationId: request.auth.organisationId, month: periodId.slice(4) });
  const totals = await attendanceSummaryService.periodTotals({
    organisationId: request.auth.organisationId,
    month: periodId.slice(4),
  });
  period.totalEmployees = totals.employees;
  period.totalHoursWorked = Math.round(totals.workedMinutes / 6) / 10;
  period.totalOvertimeHours = Math.round(totals.approvedOvertimeMinutes / 6) / 10;
  period.unresolvedExceptionsCount = totals.openExceptions;
  period.status = 'LOCKED';
  period.lockedByUserId = request.auth.userId;
  period.lockedAt = new Date();
  await period.save();

  await recordRequestAudit({
    request,
    module: 'ATTENDANCE',
    action: 'ATTENDANCE_PERIOD_LOCKED',
    entityType: 'AttendancePeriod',
    entityId: period.periodId,
    metadata: { periodId, lockedByUserId: request.auth.userId },
  });

  return response.status(200).json({
    success: true,
    message: `Attendance Period ${periodId} locked. Attendance for this month can no longer be changed.`,
    data: { period },
    correlationId: request.correlationId || null,
  });
});

const reopenPeriod = asyncHandler(async (request, response) => {
  const { periodId: rawPid } = request.params;
  const { reason = '' } = request.body || {};
  const periodId = normalizeIdentifier(rawPid);

  if (request.auth.role !== 'MASTER' || !request.auth.isPrimaryMaster) {
    throw new ApiError(403, 'PRIMARY_MASTER_AUTHORITY_REQUIRED', 'Only Primary Master can reopen a locked attendance period.');
  }

  if (!reason.trim()) throw new ApiError(400, 'REASON_REQUIRED', 'A mandatory reason is required to reopen a locked period.');

  const period = await AttendancePeriod.findOne({
    periodId,
    organisationId: request.auth.organisationId,
  });

  if (!period) throw new ApiError(404, 'PERIOD_NOT_FOUND', 'Attendance period not found.');

  period.status = 'OPEN';
  period.reopenedByUserId = request.auth.userId;
  period.reopenedAt = new Date();
  period.reopenReason = reason.trim();
  period.reopenHistory.push({
    reopenedAt: new Date(),
    reopenedByUserId: request.auth.userId,
    reason: reason.trim(),
  });

  await period.save();

  await recordRequestAudit({
    request,
    module: 'ATTENDANCE',
    action: 'ATTENDANCE_PERIOD_REOPENED',
    entityType: 'AttendancePeriod',
    entityId: period.periodId,
    metadata: { periodId, reason },
  });

  return response.status(200).json({
    success: true,
    message: `Attendance Period ${periodId} reopened for corrections.`,
    data: { period },
    correlationId: request.correlationId || null,
  });
});

// 8. Selfie Evidence Purge (Primary Master Only)
/** Keeps the location and QR facts of a punch and drops only its photo. */
function withoutPhoto(side) {
  const path = `$attendanceEvidence.${side}`;
  return {
    $cond: [
      { $eq: [{ $type: path }, 'object'] },
      { $mergeObjects: [path, { photoFileId: null, selfieMediaId: null }] },
      null,
    ],
  };
}

async function deleteSelfieFiles(organisationId, purgeable) {
  const mongoose = require('mongoose');
  if (mongoose.connection?.readyState !== 1) return;
  const records = await Attendance.find(purgeable).select('selfieFileId attendanceEvidence').lean();
  const fileIds = [...new Set(records.flatMap((record) => [
    record.selfieFileId,
    record.attendanceEvidence?.checkIn?.photoFileId,
    record.attendanceEvidence?.checkOut?.photoFileId,
  ]).filter(Boolean))];
  const files = await PrivateFile.find({ organisationId, fileId: { $in: fileIds } }).lean();
  for (const file of files) await defaultStorageService.deleteObject({ fileKey: file.storagePath });
  await PrivateFile.deleteMany({ organisationId, fileId: { $in: fileIds } });
}

const purgeSelfieEvidence = asyncHandler(async (request, response) => {
  if (request.auth.role !== 'MASTER' || !request.auth.isPrimaryMaster) {
    throw new ApiError(403, 'PRIMARY_MASTER_AUTHORITY_REQUIRED', 'Only Primary Master holds authority to execute selfie evidence retention purge.');
  }

  const purgeable = attendanceSummaryService.purgeableSelfieFilter(request.auth.organisationId);
  await deleteSelfieFiles(request.auth.organisationId, purgeable);
  const result = await Attendance.updateMany(purgeable, [
    {
      $set: {
        isSelfiePurged: true,
        selfiePurgedAt: new Date(),
        selfieFileId: null,
        attendanceEvidence: {
          checkIn: withoutPhoto('checkIn'),
          checkOut: withoutPhoto('checkOut'),
        },
      },
    },
  ]);

  await recordRequestAudit({
    request,
    module: 'ATTENDANCE',
    action: 'SELFIE_EVIDENCE_PURGED',
    entityType: 'Attendance',
    entityId: 'ALL_ELIGIBLE',
    metadata: { purgedCount: result.modifiedCount || 0 },
  });

  return response.status(200).json({
    success: true,
    message: `Purged selfie evidence for ${result.modifiedCount || 0} eligible records. Attendance audit history preserved.`,
    correlationId: request.correlationId || null,
  });
});

// 9. GET /api/v1/attendance/server-time
const getServerTime = asyncHandler(async (request, response) => {
  const now = new Date();
  const istDisplay = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  }).format(now);

  return response.status(200).json({
    success: true,
    data: {
      utc: now.toISOString(),
      istDisplay: `${istDisplay} IST`,
      istDateKey: getIstBusinessDate(now),
    },
    correlationId: request.correlationId || null,
  });
});

// 10. GET /api/v1/attendance/policy
const getStaffPolicy = asyncHandler(async (request, response) => {
  const cafeId = normalizeIdentifier(request.query.cafeId) || (request.auth.assignedCafeIds && request.auth.assignedCafeIds[0]) || request.auth.primaryCafeId;
  if (!cafeId) {
    throw new ApiError(400, 'CAFE_ID_REQUIRED', 'A café assignment is required to load the attendance policy.');
  }

  return response.status(200).json({
    success: true,
    data: {
      cafeId,
      verificationMode: 'SECURE',
      geofenceEnabled: true,
      liveSelfieRequired: true,
      rotatingQrRequired: true,
      qrRotationSeconds: 45,
      gracePeriodMinutes: 15,
      unpaidBreakMinutes: 30,
    },
    correlationId: request.correlationId || null,
  });
});

// 11. GET /api/v1/attendance/today
const getStaffToday = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const businessDate = getIstBusinessDate();

  // P0-A05: Look for any open session first (handles overnight shifts)
  let attendance = await Attendance.findOne({
    organisationId,
    userId,
    status: { $in: ['CHECKED_IN', 'ON_BREAK'] },
    checkOutAt: null,
  }).sort({ checkInAt: -1 }).lean();

  // A forgotten check-out must not stop the person from starting today's shift.
  const forgottenDate = isForgottenSession(attendance) ? attendance.businessDate : null;

  if (!attendance || forgottenDate) {
    attendance = await Attendance.findOne({
      organisationId,
      userId,
      businessDate,
    }).lean();
  }

  const status = attendance ? attendance.status : 'NOT_STARTED';
  const canCheckIn = !attendance?.checkInAt;
  const canCheckOut = status === 'CHECKED_IN' || status === 'ON_BREAK';
  const canStartBreak = status === 'CHECKED_IN';
  const canEndBreak = status === 'ON_BREAK';

  let assignedCafeName = '';
  try {
    const user = await User.findOne({ organisationId, userId }).lean();
    if (user?.primaryCafeName) {
      assignedCafeName = user.primaryCafeName;
    } else if (user?.primaryCafeId) {
      const cafe = await Cafe.findOne({ organisationId, cafeId: user.primaryCafeId }).lean();
      if (cafe) assignedCafeName = cafe.name;
    }
  } catch (e) {}

  const cafeIdForShift = attendance?.cafeId || request.auth.primaryCafeId || (request.auth.assignedCafeIds && request.auth.assignedCafeIds[0]);
  let resolvedShift = null;
  try {
    resolvedShift = await resolveEmployeeShiftForDate({
      organisationId,
      userId,
      cafeId: cafeIdForShift,
      businessDate,
    });
  } catch (_) {}

  const defaultShift = {
    ...scheduleFromShift(businessDate, resolvedShift),
    assignedCafeName: assignedCafeName || 'Assigned Café',
    unpaidBreakMinutes: 30,
  };

  return response.status(200).json({
    success: true,
    data: {
      attendance: attendance || null,
      shift: attendance?.scheduledStartAt ? {
        shiftId: attendance.shiftId,
        shiftName: attendance.shiftName,
        scheduledStartAt: attendance.scheduledStartAt,
        scheduledEndAt: attendance.scheduledEndAt,
        assignedCafeName,
      } : defaultShift,
      canCheckIn,
      canCheckOut,
      canStartBreak,
      canEndBreak,
      businessDate,
      forgottenDate,
    },
    correlationId: request.correlationId || null,
  });
});

// 12. POST /api/v1/attendance/check-in
const staffCheckIn = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const {
    cafeId: rawCafeId,
    latitude,
    longitude,
    accuracyMeters,
    qrToken,
    selfieMediaId: rawSelfieMediaId,
    selfieFileId,
    deviceFingerprint,
    idempotencyKey,
  } = request.body || {};
  const selfieMediaId = rawSelfieMediaId || selfieFileId;

  // P0-A06: Enforce café assignment for STAFF if cafeId is explicitly supplied
  if (rawCafeId && request.auth.role === 'STAFF') {
    const allowed = new Set([...(request.auth.assignedCafeIds || [])]);
    if (request.auth.primaryCafeId) {
      allowed.add(request.auth.primaryCafeId.toUpperCase());
    }
    if (allowed.size > 0 && !allowed.has(rawCafeId.toUpperCase())) {
      throw new ApiError(403, 'CAFE_NOT_ASSIGNED', 'You are not assigned to check in at this café.');
    }
  }

  // Mandatory presence evidence parameter enforcement
  if (!qrToken) {
    throw new ApiError(400, 'QR_TOKEN_REQUIRED', 'Scan the café QR code first.');
  }
  if (typeof latitude !== 'number' || typeof longitude !== 'number') {
    throw new ApiError(400, 'GEOLOCATION_REQUIRED', 'Live GPS geolocation coordinates are required.');
  }
  // Check if there is an active session (including overnight)
  const openSessionQuery = Attendance.findOne({
    organisationId,
    userId,
    status: { $in: ['CHECKED_IN', 'ON_BREAK'] },
    checkOutAt: null,
  });
  const openSession = await (typeof openSessionQuery?.sort === 'function'
    ? openSessionQuery.sort({ checkInAt: -1 })
    : openSessionQuery);

  if (openSession && !isForgottenSession(openSession)) {
    throw new ApiError(400, 'ALREADY_CHECKED_IN', 'You already have an active check-in session.');
  }

  if (!selfieMediaId) {
    throw new ApiError(400, 'SELFIE_EVIDENCE_REQUIRED', 'A live selfie verification photograph is required.');
  }

  // Validate QR challenge token
  const qrValidation = await attendanceQrService.validateChallengeToken(qrToken, {
    employeeOrgId: organisationId,
    employeeAssignedCafes: [
      ...(request.auth.assignedCafeIds || []),
      request.auth.primaryCafeId,
    ].filter(Boolean),
    employeeRole: request.auth.role,
    userId,
  });

  // Authoritative café: derived strictly from validated QR challenge
  const resolvedCafeId = qrValidation.resolvedCafeId || normalizeIdentifier(rawCafeId);
  const cafeId = resolvedCafeId || request.auth.primaryCafeId || (request.auth.assignedCafeIds && request.auth.assignedCafeIds[0]);
  if (!cafeId) {
    throw new ApiError(400, 'CAFE_ID_REQUIRED', 'A cafeId must be provided.');
  }

  // Server-authoritative geofence verification
  let geofenceResult = null;
  if (typeof latitude === 'number' && typeof longitude === 'number') {
    geofenceResult = await attendanceQrService.verifyGeofence({
      cafeId,
      latitude,
      longitude,
      accuracyMeters,
    });
  }

  // Validate uploaded selfie photograph
  if (selfieMediaId) {
    const selfieFile = await PrivateFile.findOne({
      fileId: selfieMediaId,
      organisationId,
    });
    if (!selfieFile) {
      throw new ApiError(400, 'INVALID_SELFIE_MEDIA', 'Uploaded selfie photograph was not found.');
    }
  }

  const businessDate = getIstBusinessDate();
  const punchTime = new Date();

  let attendance = await Attendance.findOne({
    organisationId,
    userId,
    businessDate,
  });

  if (attendance && attendance.status === 'CHECKED_OUT') {
    throw new ApiError(400, 'ALREADY_COMPLETED', 'Attendance is already completed for today.');
  }

  let resolvedShift = null;
  try {
    resolvedShift = await resolveEmployeeShiftForDate({
      organisationId,
      userId,
      cafeId,
      businessDate,
    });
  } catch (_) {}

  const { shiftId, shiftName, scheduledStartAt, scheduledEndAt, graceMinutes } = scheduleFromShift(businessDate, resolvedShift);

  const metrics = calculateAttendanceMetrics({
    checkInAt: punchTime,
    scheduledStartAt,
    scheduledEndAt,
    gracePeriodMinutes: graceMinutes ?? 15,
  });

  const checkInEvidence = {
    photoFileId: selfieMediaId || null,
    selfieMediaId: selfieMediaId || null,
    verificationStatus: 'VERIFIED',
    qrChallengeId: qrValidation?.challengeId || null,
    latitude: typeof latitude === 'number' ? latitude : null,
    longitude: typeof longitude === 'number' ? longitude : null,
    accuracyMeters: typeof accuracyMeters === 'number' ? Math.round(accuracyMeters) : null,
    distanceMeters: geofenceResult?.distanceMeters ?? null,
    geofenceVerified: Boolean(geofenceResult?.geofenceVerified || geofenceResult?.valid),
    qrVerified: Boolean(qrValidation?.valid),
    serverTimestamp: punchTime,
    deviceId: qrValidation?.challenge?.deviceId || 'OPS_CONSOLE',
    deviceFingerprint: deviceFingerprint || null,
  };

  if (!attendance) {
    const attendanceId = await SequenceCounter.generateId({
      organisationId,
      sequenceKey: 'ATTENDANCE',
      prefix: `AT-${businessDate.replace(/-/g, '')}`,
      minimumDigits: 3,
    });

    attendance = new Attendance({
      attendanceId,
      organisationId,
      cafeId,
      userId,
      businessDate,
      status: 'CHECKED_IN',
      checkInAt: punchTime,
      checkInSource: 'SELF',
      checkInRecordedBy: userId,
      shiftId,
      shiftName,
      scheduledStartAt,
      scheduledEndAt,
      graceMinutes,
      isLate: metrics.isLate,
      lateMinutes: metrics.lateMinutes,
      selfieFileId: selfieMediaId || null,
      attendanceEvidence: {
        checkIn: checkInEvidence,
        checkOut: null,
      },
      rawTimeEvents: [
        {
          eventType: 'CHECK_IN',
          timestamp: punchTime,
          source: 'SELF',
          recordedByUserId: userId,
          isGeofenceVerified: Boolean(geofenceResult?.geofenceVerified || geofenceResult?.valid),
          isQrVerified: Boolean(qrValidation?.valid),
          isSelfieVerified: Boolean(selfieMediaId),
          selfieFileId: selfieMediaId || null,
        },
      ],
      createdBy: userId,
    });
  } else {
    attendance.status = 'CHECKED_IN';
    attendance.cafeId = cafeId;
    attendance.checkInAt = punchTime;
    attendance.checkInSource = 'SELF';
    attendance.checkInRecordedBy = userId;
    attendance.shiftId = shiftId;
    attendance.shiftName = shiftName;
    attendance.scheduledStartAt = scheduledStartAt;
    attendance.scheduledEndAt = scheduledEndAt;
    attendance.graceMinutes = graceMinutes;
    attendance.isLate = metrics.isLate;
    attendance.lateMinutes = metrics.lateMinutes;
    if (selfieMediaId) attendance.selfieFileId = selfieMediaId;
    attendance.attendanceEvidence = attendance.attendanceEvidence || {};
    attendance.attendanceEvidence.checkIn = checkInEvidence;
    if (!Array.isArray(attendance.rawTimeEvents)) attendance.rawTimeEvents = [];
    attendance.rawTimeEvents.push({
      eventType: 'CHECK_IN',
      timestamp: punchTime,
      source: 'SELF',
      recordedByUserId: userId,
      isGeofenceVerified: Boolean(geofenceResult?.geofenceVerified || geofenceResult?.valid),
      isQrVerified: Boolean(qrValidation?.valid),
      isSelfieVerified: Boolean(selfieMediaId),
      selfieFileId: selfieMediaId || null,
    });
  }

  try {
    await attendance.save();
  } catch (error) {
    // Concurrent punch: the unique (organisationId, userId, businessDate) index
    // picked a single winner. Report "already checked in" instead of a 500.
    if (error && error.code === 11000) {
      throw new ApiError(400, 'ALREADY_CHECKED_IN', 'You already have an active check-in session.');
    }
    throw error;
  }

  // Persist submission record for idempotency & replay protection
  if (qrValidation?.challengeId || idempotencyKey) {
    const keyToHash = idempotencyKey || `${userId}_CHECK_IN_${punchTime.getTime()}`;
    const idempotencyKeyHash = crypto.createHash('sha256').update(String(keyToHash)).digest('hex');
    await AttendanceSubmission.create({
      submissionId: `SUB_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
      organisationId,
      userId,
      cafeId,
      deviceId: qrValidation?.challenge?.deviceId || 'OPS_CONSOLE',
      challengeId: qrValidation?.challengeId || 'CHL_MANUAL',
      idempotencyKeyHash,
      transition: 'CHECK_IN',
      challengeIssuedAt: qrValidation?.issuedAt || punchTime,
      clientScannedAt: punchTime,
      serverReceivedAt: punchTime,
      isOffline: false,
      result: 'ACCEPTED',
    }).catch(() => {});
  }

  await recordRequestAudit({
    request,
    module: 'ATTENDANCE',
    action: 'ATTENDANCE_SECURE_CHECK_IN',
    entityType: 'Attendance',
    entityId: attendance.attendanceId || 'ATT-FALLBACK',
    metadata: {
      userId,
      cafeId,
      businessDate,
      punchTime,
      isLate: attendance.isLate,
      qrVerified: Boolean(qrValidation?.valid),
      geofenceVerified: Boolean(geofenceResult?.geofenceVerified || geofenceResult?.valid),
      selfieMediaId: selfieMediaId || null,
    },
  });

  return response.status(201).json({
    success: true,
    message: 'Check-in recorded successfully.',
    data: {
      attendance,
      receipt: {
        attendanceId: attendance.attendanceId,
        serverTime: punchTime,
        cafeId: attendance.cafeId,
        geofenceVerified: Boolean(geofenceResult?.geofenceVerified || geofenceResult?.valid),
        qrVerified: Boolean(qrValidation?.valid),
        evidenceStatus: selfieMediaId ? 'VERIFIED' : 'PENDING_SELFIE',
      },
    },
    correlationId: request.correlationId || null,
  });
});

// 12a. POST /api/v1/attendance/break/start
const staffStartBreak = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const punchTime = new Date();

  const sessionQuery = Attendance.findOne({
    organisationId,
    userId,
    status: { $in: ['CHECKED_IN', 'ON_BREAK'] },
    checkOutAt: null,
  });
  const attendance = await (typeof sessionQuery?.sort === 'function'
    ? sessionQuery.sort({ checkInAt: -1 })
    : sessionQuery);

  if (!attendance) {
    throw new ApiError(400, 'NOT_CHECKED_IN', 'Cannot start a break when not checked in.');
  }

  if (attendance.status === 'ON_BREAK' || (attendance.breaks && attendance.breaks.some((b) => !b.endedAt))) {
    throw new ApiError(400, 'ALREADY_ON_BREAK', 'A break is already in progress.');
  }

  attendance.status = 'ON_BREAK';
  if (!attendance.breaks) attendance.breaks = [];
  attendance.breaks.push({
    startedAt: punchTime,
    endedAt: null,
    durationMinutes: 0,
  });

  if (!Array.isArray(attendance.rawTimeEvents)) attendance.rawTimeEvents = [];
  attendance.rawTimeEvents.push({
    eventType: 'BREAK_START',
    timestamp: punchTime,
    source: 'SELF',
    recordedByUserId: userId,
  });

  await attendance.save();

  await recordRequestAudit({
    request,
    module: 'ATTENDANCE',
    action: 'STAFF_BREAK_START',
    entityType: 'Attendance',
    entityId: attendance.attendanceId,
    metadata: { userId, cafeId: attendance.cafeId, punchTime },
  });

  return response.status(200).json({
    success: true,
    message: 'Break started successfully.',
    data: { attendance },
    correlationId: request.correlationId || null,
  });
});

// 12b. POST /api/v1/attendance/break/end
const staffEndBreak = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const punchTime = new Date();

  const sessionQuery = Attendance.findOne({
    organisationId,
    userId,
    status: 'ON_BREAK',
    checkOutAt: null,
  });
  const attendance = await (typeof sessionQuery?.sort === 'function'
    ? sessionQuery.sort({ checkInAt: -1 })
    : sessionQuery);

  if (!attendance) {
    throw new ApiError(400, 'NOT_ON_BREAK', 'No active break found to end.');
  }

  const openBreak = attendance.breaks ? attendance.breaks.slice().reverse().find((b) => !b.endedAt) : null;
  if (openBreak) {
    openBreak.endedAt = punchTime;
    openBreak.durationMinutes = Math.max(0, Math.round((punchTime.getTime() - new Date(openBreak.startedAt).getTime()) / 60000));
  }

  attendance.status = 'CHECKED_IN';
  if (!Array.isArray(attendance.rawTimeEvents)) attendance.rawTimeEvents = [];
  attendance.rawTimeEvents.push({
    eventType: 'BREAK_END',
    timestamp: punchTime,
    source: 'SELF',
    recordedByUserId: userId,
  });

  await attendance.save();

  await recordRequestAudit({
    request,
    module: 'ATTENDANCE',
    action: 'STAFF_BREAK_END',
    entityType: 'Attendance',
    entityId: attendance.attendanceId,
    metadata: { userId, cafeId: attendance.cafeId, punchTime, breakDurationMinutes: openBreak?.durationMinutes || 0 },
  });

  return response.status(200).json({
    success: true,
    message: 'Break ended successfully.',
    data: { attendance },
    correlationId: request.correlationId || null,
  });
});

// 13. POST /api/v1/attendance/check-out
const staffCheckOut = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const {
    qrToken,
    latitude,
    longitude,
    accuracyMeters,
    selfieMediaId: rawSelfieMediaId,
    selfieFileId,
    deviceFingerprint,
    idempotencyKey,
  } = request.body || {};
  const selfieMediaId = rawSelfieMediaId || selfieFileId;

  const punchTime = new Date();

  // P0-A05: Look for any open active session across business dates (handles overnight shifts)
  const openSessionQuery = Attendance.findOne({
    organisationId,
    userId,
    status: { $in: ['CHECKED_IN', 'ON_BREAK'] },
    checkOutAt: null,
  });
  let attendance = await (typeof openSessionQuery?.sort === 'function'
    ? openSessionQuery.sort({ checkInAt: -1 })
    : openSessionQuery);

  if (!attendance) {
    attendance = await Attendance.findOne({
      organisationId,
      userId,
      businessDate: getIstBusinessDate(),
    });
  }

  if (!attendance || (attendance.status !== 'CHECKED_IN' && attendance.status !== 'ON_BREAK')) {
    throw new ApiError(400, 'NOT_CHECKED_IN', 'You must be checked in before checking out.');
  }

  // Validate QR challenge token if provided
  let qrValidation = null;
  if (qrToken) {
    qrValidation = await attendanceQrService.validateChallengeToken(qrToken, {
      employeeOrgId: organisationId,
      employeeAssignedCafes: [
        ...(request.auth.assignedCafeIds || []),
        request.auth.primaryCafeId,
      ].filter(Boolean),
      employeeRole: request.auth.role,
      userId,
    });

    if (qrValidation && qrValidation.resolvedCafeId.toUpperCase() !== attendance.cafeId.toUpperCase()) {
      throw new ApiError(403, 'CAFE_SCOPE_MISMATCH', 'Check-out QR code must belong to the same café as your check-in.');
    }
  }

  // Server-authoritative geofence verification
  let geofenceResult = null;
  if (typeof latitude === 'number' && typeof longitude === 'number') {
    geofenceResult = await attendanceQrService.verifyGeofence({
      cafeId: qrValidation?.resolvedCafeId || attendance.cafeId,
      latitude,
      longitude,
      accuracyMeters,
    });
  }

  // Validate that Check-Out selfie is fresh and not reused from Check-In
  if (selfieMediaId) {
    const existingCheckInSelfie = attendance.attendanceEvidence?.checkIn?.selfieMediaId || attendance.attendanceEvidence?.checkIn?.photoFileId || attendance.selfieFileId;
    if (existingCheckInSelfie && existingCheckInSelfie === selfieMediaId) {
      throw new ApiError(
        400,
        'SAME_SELFIE_REUSED',
        'Check-In selfie cannot be reused as Check-Out selfie. A fresh live photo is required.'
      );
    }

    const selfieFile = await PrivateFile.findOne({
      fileId: selfieMediaId,
      organisationId,
    });
    if (!selfieFile) {
      throw new ApiError(400, 'INVALID_SELFIE_MEDIA', 'Uploaded selfie photograph was not found.');
    }
  }

  // Auto-close any open break
  if (attendance.breaks && attendance.breaks.length > 0) {
    const openBreak = attendance.breaks.slice().reverse().find((b) => !b.endedAt);
    if (openBreak) {
      openBreak.endedAt = punchTime;
      openBreak.durationMinutes = Math.max(0, Math.round((punchTime.getTime() - new Date(openBreak.startedAt).getTime()) / 60000));
    }
  }

  const checkOutEvidence = {
    photoFileId: selfieMediaId || null,
    selfieMediaId: selfieMediaId || null,
    verificationStatus: 'VERIFIED',
    qrChallengeId: qrValidation?.challengeId || null,
    latitude: typeof latitude === 'number' ? latitude : null,
    longitude: typeof longitude === 'number' ? longitude : null,
    accuracyMeters: typeof accuracyMeters === 'number' ? Math.round(accuracyMeters) : null,
    distanceMeters: geofenceResult?.distanceMeters ?? null,
    geofenceVerified: Boolean(geofenceResult?.geofenceVerified || geofenceResult?.valid),
    qrVerified: Boolean(qrValidation?.valid),
    serverTimestamp: punchTime,
    deviceId: qrValidation?.challenge?.deviceId || 'OPS_CONSOLE',
    deviceFingerprint: deviceFingerprint || null,
  };

  attendance.status = 'CHECKED_OUT';
  attendance.checkOutAt = punchTime;
  attendance.checkOutSource = 'SELF';
  attendance.checkOutRecordedBy = userId;
  attendance.attendanceEvidence = attendance.attendanceEvidence || {};
  attendance.attendanceEvidence.checkOut = checkOutEvidence;

  if (!Array.isArray(attendance.rawTimeEvents)) attendance.rawTimeEvents = [];
  attendance.rawTimeEvents.push({
    eventType: 'CHECK_OUT',
    timestamp: punchTime,
    source: 'SELF',
    recordedByUserId: userId,
    isGeofenceVerified: Boolean(geofenceResult?.geofenceVerified || geofenceResult?.valid),
    isQrVerified: Boolean(qrValidation?.valid),
    isSelfieVerified: Boolean(selfieMediaId),
    selfieFileId: selfieMediaId || null,
  });

  if (typeof attendance.calculateWorkedMinutes === 'function') {
    attendance.calculateWorkedMinutes();
  }
  try {
    await attendance.save();
  } catch (error) {
    // Concurrent check-out: optimistic concurrency already committed a winner.
    // Report the session as closed instead of surfacing a VersionError 500.
    if (error && error.name === 'VersionError') {
      throw new ApiError(400, 'NOT_CHECKED_IN', 'You must be checked in before checking out.');
    }
    throw error;
  }

  // Save submission for idempotency & replay protection
  if (qrValidation?.challengeId || idempotencyKey) {
    const keyToHash = idempotencyKey || `${userId}_CHECK_OUT_${punchTime.getTime()}`;
    const idempotencyKeyHash = crypto.createHash('sha256').update(String(keyToHash)).digest('hex');
    await AttendanceSubmission.create({
      submissionId: `SUB_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
      organisationId,
      userId,
      cafeId: attendance.cafeId,
      deviceId: qrValidation?.challenge?.deviceId || 'OPS_CONSOLE',
      challengeId: qrValidation?.challengeId || 'CHL_MANUAL',
      idempotencyKeyHash,
      transition: 'CHECK_OUT',
      challengeIssuedAt: qrValidation?.issuedAt || punchTime,
      clientScannedAt: punchTime,
      serverReceivedAt: punchTime,
      isOffline: false,
      result: 'ACCEPTED',
    }).catch(() => {});
  }

  await recordRequestAudit({
    request,
    module: 'ATTENDANCE',
    action: 'ATTENDANCE_SECURE_CHECK_OUT',
    entityType: 'Attendance',
    entityId: attendance.attendanceId || 'ATT-FALLBACK',
    metadata: {
      userId,
      cafeId: attendance.cafeId,
      businessDate: attendance.businessDate,
      punchTime,
      totalWorkedMinutes: attendance.totalWorkedMinutes,
      payableMinutes: attendance.payableMinutes,
      breakMinutes: attendance.breakMinutes,
      qrVerified: Boolean(qrValidation?.valid),
      geofenceVerified: Boolean(geofenceResult?.geofenceVerified || geofenceResult?.valid),
      selfieMediaId: selfieMediaId || null,
    },
  });

  return response.status(200).json({
    success: true,
    message: 'Check-out recorded successfully.',
    data: {
      attendance,
      receipt: {
        attendanceId: attendance.attendanceId,
        serverTime: punchTime,
        cafeId: attendance.cafeId,
        geofenceVerified: Boolean(geofenceResult?.geofenceVerified || geofenceResult?.valid),
        qrVerified: Boolean(qrValidation?.valid),
        evidenceStatus: selfieMediaId ? 'VERIFIED' : 'PENDING_SELFIE',
      },
    },
    correlationId: request.correlationId || null,
  });
});

// 13b. PATCH /api/v1/attendance/:attendanceId & PATCH /api/v1/attendance/:attendanceId/correct
const correctAttendance = asyncHandler(async (request, response) => {
  const { attendanceId: rawAttId } = request.params;
  const attendanceId = normalizeIdentifier(rawAttId);
  const {
    status,
    checkInAt,
    checkOutAt,
    breakMinutes,
    approvedOvertimeMinutes,
    shiftId,
    shiftName,
    scheduledStartAt,
    scheduledEndAt,
    notes,
    reason = '',
  } = request.body || {};

  if (!['MASTER', 'CAFE_ADMIN'].includes(request.auth.role)) {
    throw new ApiError(403, 'PERMISSION_DENIED', 'You do not have permission to correct attendance records.');
  }

  if (!reason || !reason.trim()) {
    throw new ApiError(400, 'REASON_REQUIRED', 'A mandatory reason is required for attendance correction.');
  }

  const attendance = await Attendance.findOne({
    attendanceId,
    organisationId: request.auth.organisationId,
  });

  if (!attendance) {
    throw new ApiError(404, 'ATTENDANCE_NOT_FOUND', 'Attendance record not found.');
  }

  await ensurePeriodNotLocked(request.auth.organisationId, attendance.businessDate);

  ensureCafeOperationsAllowed(request);
  ensureCafeAccess(request, attendance.cafeId);
  if (checkInAt && checkOutAt && new Date(checkOutAt) <= new Date(checkInAt)) {
    throw new ApiError(400, 'INVALID_TIMES', 'The check-out time must be after the check-in time.');
  }

  const beforeSnapshot = {
    status: attendance.status,
    checkInAt: attendance.checkInAt,
    checkOutAt: attendance.checkOutAt,
    breakMinutes: attendance.breakMinutes,
    totalWorkedMinutes: attendance.totalWorkedMinutes,
    payableMinutes: attendance.payableMinutes,
    overtimeMinutes: attendance.overtimeMinutes,
    isLate: attendance.isLate,
    isOvertime: attendance.isOvertime,
  };

  if (status && ATTENDANCE_STATUSES.includes(status)) {
    attendance.status = status;
  }
  if (checkInAt !== undefined) {
    attendance.checkInAt = checkInAt ? new Date(checkInAt) : null;
  }
  if (checkOutAt !== undefined) {
    attendance.checkOutAt = checkOutAt ? new Date(checkOutAt) : null;
  }
  if (attendance.checkInAt && attendance.checkOutAt && attendance.checkOutAt <= attendance.checkInAt) {
    throw new ApiError(400, 'INVALID_TIMES', 'The check-out time must be after the check-in time.');
  }
  // Entering the times of a day that had none turns it into a worked day.
  if (!status && attendance.checkInAt && (checkInAt || checkOutAt)) {
    attendance.status = attendance.checkOutAt ? 'CHECKED_OUT' : 'CHECKED_IN';
  }
  if (breakMinutes !== undefined) {
    applyBreakTotal(attendance, breakMinutes);
  }
  if (approvedOvertimeMinutes !== undefined) {
    attendance.approvedOvertimeMinutes = Math.max(0, Number(approvedOvertimeMinutes) || 0);
  }
  if (shiftId !== undefined) attendance.shiftId = shiftId;
  if (shiftName !== undefined) attendance.shiftName = shiftName;
  if (scheduledStartAt !== undefined) attendance.scheduledStartAt = scheduledStartAt ? new Date(scheduledStartAt) : null;
  if (scheduledEndAt !== undefined) attendance.scheduledEndAt = scheduledEndAt ? new Date(scheduledEndAt) : null;
  if (notes !== undefined) attendance.notes = String(notes).trim();

  attendance.isManualEntry = true;
  attendance.isCorrection = true;
  attendance.correctionReason = reason.trim();
  attendance.updatedBy = request.auth.userId;

  if (!Array.isArray(attendance.rawTimeEvents)) attendance.rawTimeEvents = [];
  for (const [eventType, timestamp] of [['CHECK_IN', checkInAt], ['CHECK_OUT', checkOutAt]]) {
    if (!timestamp) continue;
    attendance.rawTimeEvents.push({
      eventType,
      timestamp: new Date(timestamp),
      source: request.auth.role === 'MASTER' ? 'MASTER' : 'CAFE_ADMIN',
      recordedByUserId: request.auth.userId,
      isGeofenceVerified: false,
      isQrVerified: false,
      isSelfieVerified: false,
      notes: `Correction by ${request.auth.role} (${request.auth.userId}): ${reason.trim()}`,
    });
  }

  const metrics = calculateAttendanceMetrics({
    checkInAt: attendance.checkInAt,
    checkOutAt: attendance.checkOutAt,
    breaks: attendance.breaks,
    breakMinutes: attendance.breakMinutes,
    scheduledStartAt: attendance.scheduledStartAt,
    scheduledEndAt: attendance.scheduledEndAt,
    scheduledDurationMinutes: attendance.scheduledDurationMinutes,
    approvedOvertimeMinutes: attendance.approvedOvertimeMinutes,
    gracePeriodMinutes: attendance.graceMinutes ?? 15,
  });
  attendance.totalWorkedMinutes = metrics.totalWorkedMinutes;
  attendance.workedMinutes = metrics.totalWorkedMinutes;
  attendance.regularMinutes = metrics.regularMinutes;
  attendance.detectedOvertimeMinutes = metrics.detectedOvertimeMinutes;
  attendance.overtimeMinutes = metrics.approvedOvertimeMinutes || 0;
  attendance.isLate = metrics.isLate;
  attendance.lateMinutes = metrics.lateMinutes;
  attendance.payableMinutes = metrics.payableMinutes;

  if (typeof attendance.calculateWorkedMinutes === 'function') {
    attendance.calculateWorkedMinutes();
  }
  await attendance.save();
  await settleExceptions({
    organisationId: request.auth.organisationId, userId: attendance.userId, businessDate: attendance.businessDate,
  });
  await flagPayrollRecalculationRequired(
    request.auth.organisationId,
    attendance.cafeId,
    attendance.businessDate,
    request.auth.userId
  );

  const afterSnapshot = {
    status: attendance.status,
    checkInAt: attendance.checkInAt,
    checkOutAt: attendance.checkOutAt,
    breakMinutes: attendance.breakMinutes,
    totalWorkedMinutes: attendance.totalWorkedMinutes,
    payableMinutes: attendance.payableMinutes,
    overtimeMinutes: attendance.overtimeMinutes,
    isLate: attendance.isLate,
    isOvertime: attendance.isOvertime,
  };

  await recordRequestAudit({
    request,
    module: 'ATTENDANCE',
    action: 'ATTENDANCE_CORRECTED',
    entityType: 'Attendance',
    entityId: attendance.attendanceId,
    metadata: {
      userId: attendance.userId,
      cafeId: attendance.cafeId,
      businessDate: attendance.businessDate,
      reason: reason.trim(),
      beforeSnapshot,
      afterSnapshot,
      operatorSessionId: request.auth.sessionId || null,
    },
  });

  return response.status(200).json({
    success: true,
    message: 'Attendance record successfully updated with full audit trail.',
    data: { attendance },
    correlationId: request.correlationId || null,
  });
});

// 13c. POST /api/v1/attendance/preview-recalculation
const previewRecalculation = asyncHandler(async (request, response) => {
  const {
    checkInAt,
    checkOutAt,
    breaks = [],
    breakMinutes = 0,
    scheduledStartAt,
    scheduledEndAt,
    scheduledDurationMinutes,
    approvedOvertimeMinutes = 0,
  } = request.body || {};

  const metrics = calculateAttendanceMetrics({
    checkInAt: checkInAt ? new Date(checkInAt) : null,
    checkOutAt: checkOutAt ? new Date(checkOutAt) : null,
    breaks,
    breakMinutes,
    scheduledStartAt: scheduledStartAt ? new Date(scheduledStartAt) : null,
    scheduledEndAt: scheduledEndAt ? new Date(scheduledEndAt) : null,
    scheduledDurationMinutes,
    approvedOvertimeMinutes,
  });

  return response.status(200).json({
    success: true,
    data: { metrics },
    correlationId: request.correlationId || null,
  });
});

// 14. GET /api/v1/attendance/history
const getStaffHistory = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const month = String(request.query.month || '').trim() || getIstBusinessDate().slice(0, 7);

  const records = await Attendance.find({
    organisationId,
    userId,
    businessDate: { $regex: `^${month}` },
  }).sort({ businessDate: -1 }).lean();

  let totalWorkedMinutes = 0;
  let totalOvertimeMinutes = 0;
  let daysPresent = 0;
  let daysLate = 0;
  let daysAbsent = 0;
  let exceptionsCount = 0;

  for (const r of records) {
    totalWorkedMinutes += r.totalWorkedMinutes || 0;
    totalOvertimeMinutes += r.approvedOvertimeMinutes || 0;
    if (WORKED_STATUSES.includes(r.status)) daysPresent++;
    if (r.isLate) {
      daysLate++;
      exceptionsCount++;
    }
    if (r.status === 'ABSENT') daysAbsent++;
    if (r.status === 'MISSED_PUNCH') exceptionsCount++;
  }

  return response.status(200).json({
    success: true,
    data: {
      month,
      summary: {
        totalHoursWorked: (totalWorkedMinutes / 60).toFixed(1),
        totalOvertimeHours: (totalOvertimeMinutes / 60).toFixed(1),
        daysPresent,
        daysLate,
        daysAbsent,
        exceptionsCount,
      },
      records,
    },
    correlationId: request.correlationId || null,
  });
});

// 15. POST /api/v1/attendance/corrections
const requestStaffCorrection = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const {
    attendanceId: rawAttId,
    businessDate: rawDate,
    issueType = 'OTHER',
    requestedCheckIn,
    requestedCheckOut,
    requestedBreakMinutes = 0,
    reason = '',
  } = request.body || {};

  if (!reason || !reason.trim()) {
    throw new ApiError(400, 'REASON_REQUIRED', 'A mandatory reason for correction is required.');
  }

  const requestedIn = requestedCheckIn ? new Date(requestedCheckIn) : null;
  const requestedOut = requestedCheckOut ? new Date(requestedCheckOut) : null;
  if ([requestedIn, requestedOut].some((time) => time && Number.isNaN(time.getTime()))) {
    throw new ApiError(400, 'INVALID_TIMES', 'Enter valid check-in and check-out times.');
  }
  if (requestedIn && requestedOut && requestedOut <= requestedIn) {
    throw new ApiError(400, 'INVALID_TIMES', 'The check-out time must be after the check-in time.');
  }
  if ([requestedIn, requestedOut].some((time) => time && time.getTime() > Date.now() + 60000)) {
    throw new ApiError(400, 'TIME_IN_FUTURE', 'The time cannot be in the future.');
  }

  let attendance = null;
  const attendanceId = rawAttId ? normalizeIdentifier(rawAttId) : null;
  if (attendanceId) {
    attendance = await Attendance.findOne({
      attendanceId,
      organisationId,
      userId,
    });
  }

  const businessDate = attendance ? attendance.businessDate : (rawDate || getIstBusinessDate());
  const cafeId = attendance ? attendance.cafeId : (request.auth.primaryCafeId || request.auth.assignedCafeIds?.[0]);
  if (!cafeId) {
    throw new ApiError(400, 'CAFE_ID_REQUIRED', 'A café assignment is required to request an attendance correction.');
  }
  await ensurePeriodNotLocked(organisationId, businessDate);

  const requestId = await SequenceCounter.generateId({
    organisationId,
    sequenceKey: 'CORRECTION_REQUEST',
    prefix: `ACR-${businessDate.replace(/-/g, '')}`,
    minimumDigits: 3,
  });

  const correctionRequest = new AttendanceCorrectionRequest({
    correctionRequestId: requestId,
    requestId,
    organisationId,
    cafeId,
    userId,
    submittedBy: userId,
    attendanceId: attendance?.attendanceId || null,
    businessDate,
    issueType,
    requestedCheckInAt: requestedIn,
    requestedCheckOutAt: requestedOut,
    requestedBreakMinutes: Number(requestedBreakMinutes) || 0,
    reason: reason.trim(),
    status: 'PENDING',
  });

  await correctionRequest.save();

  if (attendance) {
    attendance.correctionRequired = true;
    attendance.correctionReason = reason.trim();
    await attendance.save();
  }

  await recordRequestAudit({
    request,
    module: 'ATTENDANCE',
    action: 'STAFF_CORRECTION_REQUESTED',
    entityType: 'AttendanceCorrectionRequest',
    entityId: requestId,
    metadata: { userId, cafeId, businessDate, reason: reason.trim() },
  });

  return response.status(201).json({
    success: true,
    message: 'Correction request submitted for review.',
    data: { correctionRequest },
    correlationId: request.correlationId || null,
  });
});

// 15a. GET /api/v1/attendance/corrections/mine
const getMyCorrections = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const requests = await AttendanceCorrectionRequest.find({ organisationId, userId })
    .sort({ createdAt: -1 })
    .limit(50)
    .select('requestId businessDate issueType requestedCheckInAt requestedCheckOutAt reason status createdAt reviewedAt reviewRemarks')
    .lean();
  return response.status(200).json({ success: true, data: { requests }, correlationId: request.correlationId || null });
});

// 15b. GET /api/v1/attendance/corrections/pending
const getPendingCorrections = asyncHandler(async (request, response) => {
  const { organisationId } = request.auth;
  if (!['MASTER', 'OWNER', 'CAFE_ADMIN'].includes(request.auth.role)) {
    throw new ApiError(403, 'PERMISSION_DENIED', 'Insufficient permissions to view correction requests.');
  }

  const filter = { organisationId, status: 'PENDING' };
  if (request.auth.role === 'CAFE_ADMIN') {
    ensureCafeOperationsAllowed(request);
    filter.cafeId = { $in: request.auth.assignedCafeIds };
  } else if (request.auth.role === 'OWNER') {
    filter.cafeId = { $in: request.auth.assignedCafeIds || [] };
  }

  const page = Math.max(1, Number(request.query.page) || 1);
  const limit = Math.min(200, Math.max(1, Number(request.query.limit) || 50));

  const [requests, total] = await Promise.all([
    AttendanceCorrectionRequest.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    AttendanceCorrectionRequest.countDocuments(filter),
  ]);

  return response.status(200).json({
    success: true,
    data: { requests: await withEmployeeNames(organisationId, requests), total, page, limit },
    correlationId: request.correlationId || null,
  });
});

// 15c. POST /api/v1/attendance/corrections/:requestId/review
const reviewStaffCorrection = asyncHandler(async (request, response) => {
  const { requestId: rawReqId } = request.params;
  const requestId = normalizeIdentifier(rawReqId);
  const rawDecision = request.body?.decision || request.body?.action;
  const decision = String(rawDecision || '').toUpperCase().trim();
  const remarks = request.body?.remarks || request.body?.reviewerNote || request.body?.reviewRemarks || '';

  if (request.auth.role === 'OWNER') {
    throw new ApiError(403, 'PERMISSION_DENIED', 'Owner persona is read-only governance and cannot review attendance corrections.');
  }

  if (!['MASTER', 'CAFE_ADMIN'].includes(request.auth.role)) {
    throw new ApiError(403, 'PERMISSION_DENIED', 'Insufficient permissions to review correction requests.');
  }

  if (!['APPROVE', 'REJECT'].includes(decision)) {
    throw new ApiError(400, 'INVALID_DECISION', "Decision must be 'APPROVE' or 'REJECT'.");
  }

  const correctionRequest = await AttendanceCorrectionRequest.findOne({
    $or: [{ correctionRequestId: requestId }, { requestId }],
    organisationId: request.auth.organisationId,
  });

  if (!correctionRequest) {
    throw new ApiError(404, 'REQUEST_NOT_FOUND', 'Correction request not found.');
  }

  if (['APPROVED', 'REJECTED', 'CANCELLED'].includes(correctionRequest.status)) {
    throw new ApiError(409, 'ALREADY_DECIDED', `This correction was already ${correctionRequest.status.toLowerCase()}.`);
  }

  if (correctionRequest.userId === request.auth.userId) {
    throw new ApiError(403, 'SELF_APPROVAL_FORBIDDEN', 'Staff cannot approve their own attendance correction.');
  }

  if (request.auth.role === 'CAFE_ADMIN') {
    ensureCafeOperationsAllowed(request);
    ensureCafeAccess(request, correctionRequest.cafeId);
  }

  correctionRequest.status = decision === 'APPROVE' ? 'APPROVED' : 'REJECTED';
  correctionRequest.reviewedBy = request.auth.userId;
  correctionRequest.reviewedByUserId = request.auth.userId;
  correctionRequest.reviewedAt = new Date();
  correctionRequest.reviewReason = String(remarks).trim();
  correctionRequest.reviewRemarks = String(remarks).trim();

  let attendance = null;
  if (decision === 'APPROVE') {
    if (correctionRequest.attendanceId) {
      attendance = await Attendance.findOne({
        attendanceId: correctionRequest.attendanceId,
        organisationId: request.auth.organisationId,
      });
    }

    if (!attendance && correctionRequest.userId && correctionRequest.businessDate) {
      attendance = await Attendance.findOne({
        organisationId: request.auth.organisationId,
        userId: correctionRequest.userId,
        businessDate: correctionRequest.businessDate,
      });
    }

    const businessDate = correctionRequest.businessDate || attendance?.businessDate;
    await ensurePeriodNotLocked(request.auth.organisationId, businessDate);

    if (!attendance) {
      // A missed check-in has no record to correct yet, so approving it makes one
      if (!correctionRequest.requestedCheckInAt) {
        throw new ApiError(409, 'NO_CHECK_IN', 'There is no attendance for that day and the request has no check-in time. Reject it and ask for both times.');
      }
      const shift = await resolveEmployeeShiftForDate({
        organisationId: request.auth.organisationId,
        userId: correctionRequest.userId,
        cafeId: correctionRequest.cafeId,
        businessDate,
      });
      attendance = new Attendance({
        attendanceId: await SequenceCounter.generateId({
          organisationId: request.auth.organisationId,
          sequenceKey: 'ATTENDANCE',
          prefix: `AT-${businessDate.replace(/-/g, '')}`,
          minimumDigits: 3,
        }),
        organisationId: request.auth.organisationId,
        cafeId: correctionRequest.cafeId,
        userId: correctionRequest.userId,
        businessDate,
        ...scheduleFromShift(businessDate, shift),
        checkInSource: request.auth.role === 'MASTER' ? 'MASTER' : 'CAFE_ADMIN',
        checkInRecordedBy: request.auth.userId,
        createdBy: request.auth.userId,
        rawTimeEvents: [],
      });
    }

    if (attendance) {
      if (correctionRequest.requestedCheckInAt) attendance.checkInAt = correctionRequest.requestedCheckInAt;
      if (correctionRequest.requestedCheckOutAt) attendance.checkOutAt = correctionRequest.requestedCheckOutAt;
      if (correctionRequest.requestedBreakMinutes > 0) applyBreakTotal(attendance, correctionRequest.requestedBreakMinutes);
      if (attendance.checkInAt && attendance.checkOutAt && new Date(attendance.checkOutAt) <= new Date(attendance.checkInAt)) {
        throw new ApiError(400, 'INVALID_TIMES', 'The requested times do not fit the recorded ones: the check-out would be before the check-in. Reject it and ask for both times.');
      }
      attendance.status = attendance.checkOutAt ? 'CHECKED_OUT' : 'CHECKED_IN';
      attendance.isManualEntry = true;
      attendance.isCorrection = true;
      attendance.correctionRequired = false;
      attendance.correctionReason = `Approved request ${requestId}: ${correctionRequest.reason || ''}`;
      attendance.updatedBy = request.auth.userId;

      const metrics = calculateAttendanceMetrics({
        checkInAt: attendance.checkInAt,
        checkOutAt: attendance.checkOutAt,
        breaks: attendance.breaks,
        breakMinutes: attendance.breakMinutes,
        scheduledStartAt: attendance.scheduledStartAt,
        scheduledEndAt: attendance.scheduledEndAt,
        scheduledDurationMinutes: attendance.scheduledDurationMinutes,
      });
      attendance.totalWorkedMinutes = metrics.totalWorkedMinutes;
      attendance.workedMinutes = metrics.totalWorkedMinutes;
      attendance.regularMinutes = metrics.regularMinutes;
      attendance.detectedOvertimeMinutes = metrics.detectedOvertimeMinutes;
      attendance.overtimeMinutes = metrics.approvedOvertimeMinutes || 0;

      if (typeof attendance.calculateWorkedMinutes === 'function') {
        attendance.calculateWorkedMinutes();
      }
      if (typeof attendance.save === 'function') {
        await attendance.save();
      }
      await settleExceptions({
        organisationId: request.auth.organisationId, userId: attendance.userId, businessDate: attendance.businessDate,
      });
      await flagPayrollRecalculationRequired(
        request.auth.organisationId,
        attendance.cafeId,
        attendance.businessDate,
        request.auth.userId
      );
    }
  }

  if (typeof correctionRequest.save === 'function') {
    await correctionRequest.save();
  }

  await recordRequestAudit({
    request,
    module: 'ATTENDANCE',
    action: decision === 'APPROVE' ? 'CORRECTION_REQUEST_APPROVED' : 'CORRECTION_REQUEST_REJECTED',
    entityType: 'AttendanceCorrectionRequest',
    entityId: requestId,
    metadata: { requestId, decision, remarks: remarks.trim(), reviewerUserId: request.auth.userId },
  });

  await notifyStaff({
    organisationId: request.auth.organisationId,
    cafeId: correctionRequest.cafeId,
    userIds: [correctionRequest.userId],
    eventType: `ATTENDANCE_CORRECTION_${correctionRequest.status}`,
    title: `Attendance Correction ${decision === 'APPROVE' ? 'Approved' : 'Rejected'}`,
    message: `Your attendance correction for ${correctionRequest.businessDate} was ${correctionRequest.status.toLowerCase()}.`,
    deepLink: '#staff-attendance',
    sourceModule: 'ATTENDANCE',
    sourceEntityType: 'AttendanceCorrectionRequest',
    sourceEntityId: requestId,
    actorUserId: request.auth.userId,
  });

  return response.status(200).json({
    success: true,
    message: `Correction request ${decision === 'APPROVE' ? 'approved' : 'rejected'} successfully.`,
    data: { correctionRequest, attendance },
    correlationId: request.correlationId || null,
  });
});

// 16. POST /api/v1/attendance/attestation
const recordStaffAttestation = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const { decision = 'CONFIRM_REVIEWED', remarks = '' } = request.body || {};
  const month = request.body?.month || getIstBusinessDate().slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    throw new ApiError(400, 'INVALID_MONTH', 'Month must look like 2027-01.');
  }

  const mongoose = require('mongoose');
  if (mongoose.connection?.readyState === 1) {
    if (decision === 'CONFIRM_REVIEWED') {
      await Attendance.updateMany(
        { organisationId, userId, businessDate: { $gte: `${month}-01`, $lte: `${month}-31` } },
        { $set: { isEmployeeAttested: true, attestedAt: new Date() } }
      );
    } else {
      const cafeId = request.auth.primaryCafeId || request.auth.assignedCafeIds?.[0] || null;
      const [employee, managers] = await Promise.all([
        User.findOne({ organisationId, userId }).select('name').lean(),
        listCafeManagerIds({ organisationId, cafeId }),
      ]);
      await notifyStaff({
        organisationId,
        cafeId,
        userIds: managers,
        eventType: 'ATTENDANCE_DISCREPANCY_REPORTED',
        title: 'Attendance problem reported',
        message: `${employee?.name || userId} says the attendance for ${month} is not right: ${String(remarks).trim().slice(0, 300) || 'no details given'}`,
        deepLink: '#attendance',
        sourceModule: 'ATTENDANCE',
        sourceEntityType: 'AttendancePeriod',
        sourceEntityId: `PER-${month}`,
        actorUserId: userId,
      });
    }
  }

  await recordRequestAudit({
    request,
    module: 'ATTENDANCE',
    action: 'STAFF_PERIOD_ATTESTATION',
    entityType: 'AttendancePeriod',
    entityId: `PER-${month}`,
    metadata: { userId, month, decision, remarks },
  });

  return response.status(200).json({
    success: true,
    message: decision === 'CONFIRM_REVIEWED'
      ? 'Attendance review confirmed successfully.'
      : 'Discrepancy reported for administrative review.',
    data: {
      userId,
      month,
      decision,
      attestedAt: new Date().toISOString(),
    },
    correlationId: request.correlationId || null,
  });
});

// OT-1. GET /api/v1/attendance/overtime
const getOvertimeList = asyncHandler(async (request, response) => {
  ensureCafeOperationsAllowed(request);
  const { organisationId } = request.auth;

  const filter = {
    organisationId,
    $or: [
      { detectedOvertimeMinutes: { $gt: 0 } },
      { overtimeStatus: { $in: ['PENDING_REVIEW', 'VERIFIED_BY_ADMIN', 'APPROVED_BY_PRIMARY', 'REJECTED'] } },
    ],
  };

  if (request.query.cafeId) {
    const cafeId = normalizeIdentifier(request.query.cafeId);
    ensureCafeAccess(request, cafeId);
    filter.cafeId = cafeId;
  } else if (request.auth.role === 'OWNER') {
    const assigned = (request.auth.assignedCafeIds || []).map((c) => String(c).trim().toUpperCase()).filter(Boolean);
    if (!assigned.length) {
      throw new ApiError(403, 'CROSS_CAFE_RESOURCE_DENIED', 'Owner has no assigned cafés.');
    }
    filter.cafeId = { $in: assigned };
  } else if (request.auth.role !== 'MASTER') {
    filter.cafeId = { $in: request.auth.assignedCafeIds || [] };
  }

  if (request.query.status) filter.overtimeStatus = request.query.status.toUpperCase();
  if (request.query.date) filter.businessDate = request.query.date;
  else if (request.query.month) filter.businessDate = { $regex: `^${request.query.month}` };

  const page = Math.max(1, Number(request.query.page) || 1);
  const limit = Math.min(200, Math.max(1, Number(request.query.limit) || 50));

  const [records, total] = await Promise.all([
    Attendance.find(filter)
      .select('attendanceId userId cafeId businessDate shiftId shiftName totalWorkedMinutes scheduledDurationMinutes detectedOvertimeMinutes approvedOvertimeMinutes overtimeStatus overtimeDecidedByUserId overtimeDecidedAt')
      .sort({ businessDate: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    Attendance.countDocuments(filter),
  ]);

  return response.status(200).json({
    success: true,
    data: { records: await withEmployeeNames(organisationId, records), total, page, limit },
    correlationId: request.correlationId || null,
  });
});

// EXC-1. GET /api/v1/attendance/exceptions
const getExceptionList = asyncHandler(async (request, response) => {
  ensureCafeOperationsAllowed(request);
  const { organisationId } = request.auth;

  const filter = { organisationId };

  if (request.query.cafeId) {
    const cafeId = normalizeIdentifier(request.query.cafeId);
    ensureCafeAccess(request, cafeId);
    filter.cafeId = cafeId;
  } else if (request.auth.role === 'OWNER') {
    const assigned = (request.auth.assignedCafeIds || []).map((c) => String(c).trim().toUpperCase()).filter(Boolean);
    if (!assigned.length) {
      throw new ApiError(403, 'CROSS_CAFE_RESOURCE_DENIED', 'Owner has no assigned cafés.');
    }
    filter.cafeId = { $in: assigned };
  } else if (request.auth.role !== 'MASTER') {
    filter.cafeId = { $in: request.auth.assignedCafeIds || [] };
  }

  await refreshExceptions({
    organisationId,
    cafeIds: filter.cafeId ? filter.cafeId.$in || [filter.cafeId] : null,
    month: request.query.month || null,
  });

  if (request.query.status) filter.status = request.query.status.toUpperCase();
  else filter.status = { $in: ['OPEN', 'UNDER_REVIEW'] };

  if (request.query.type) filter.type = request.query.type.toUpperCase();
  if (request.query.date) filter.businessDate = request.query.date;
  else if (request.query.month) filter.businessDate = { $regex: `^${request.query.month}` };

  const page = Math.max(1, Number(request.query.page) || 1);
  const limit = Math.min(200, Math.max(1, Number(request.query.limit) || 50));

  const [exceptions, total] = await Promise.all([
    AttendanceException.find(filter)
      .sort({ businessDate: -1, severity: 1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    AttendanceException.countDocuments(filter),
  ]);

  return response.status(200).json({
    success: true,
    data: { exceptions: await withEmployeeNames(organisationId, exceptions), total, page, limit },
    correlationId: request.correlationId || null,
  });
});

// EXC-2. POST /api/v1/attendance/exceptions/:exceptionId/resolve
const resolveException = asyncHandler(async (request, response) => {
  if (!['MASTER', 'CAFE_ADMIN'].includes(request.auth.role)) {
    throw new ApiError(403, 'PERMISSION_DENIED', 'Insufficient permissions to resolve attendance exceptions.');
  }

  const exceptionId = normalizeIdentifier(request.params.exceptionId);
  const { action = 'RESOLVE', reason = '' } = request.body || {};

  if (!reason.trim()) throw new ApiError(400, 'REASON_REQUIRED', 'A reason is required to resolve or dismiss an exception.');

  const normalizedAction = String(action).toUpperCase();
  if (!['RESOLVE', 'DISMISS'].includes(normalizedAction)) {
    throw new ApiError(400, 'INVALID_ACTION', "Action must be 'RESOLVE' or 'DISMISS'.");
  }

  const exception = await AttendanceException.findOne({
    exceptionId,
    organisationId: request.auth.organisationId,
  });

  if (!exception) throw new ApiError(404, 'EXCEPTION_NOT_FOUND', 'Attendance exception not found.');

  if (request.auth.role === 'CAFE_ADMIN') {
    ensureCafeOperationsAllowed(request);
    ensureCafeAccess(request, exception.cafeId);
  }

  exception.status = normalizedAction === 'RESOLVE' ? 'RESOLVED' : 'DISMISSED';
  exception.resolvedAt = new Date();
  exception.resolvedByUserId = request.auth.userId;
  exception.resolutionReason = reason.trim();
  await exception.save();

  await recordRequestAudit({
    request,
    module: 'ATTENDANCE',
    action: 'ATTENDANCE_EXCEPTION_RESOLVED',
    entityType: 'AttendanceException',
    entityId: exceptionId,
    metadata: { exceptionId, action: normalizedAction, reason: reason.trim(), exceptionType: exception.type },
  });

  return response.status(200).json({
    success: true,
    message: `Exception ${normalizedAction.toLowerCase()}d successfully.`,
    data: { exception: exception.toObject() },
    correlationId: request.correlationId || null,
  });
});

// ── SECURE PRESENCE EVIDENCE HANDLERS ──────────────────────────────────────

/**
 * GET /api/v1/attendance/qr/active
 * Authoritative rotating QR challenge for display on authorized screens.
 */
const getActiveCafeQr = asyncHandler(async (request, response) => {
  const { organisationId, userId, role, assignedCafeIds, assignedCafeId, primaryCafeId } = request.auth;
  const cafeId = normalizeIdentifier(request.query.cafeId) || assignedCafeId || primaryCafeId || (assignedCafeIds && assignedCafeIds[0]);

  if (!cafeId) {
    throw new ApiError(400, 'CAFE_ID_REQUIRED', 'cafeId query parameter is required.');
  }

  const challengeData = await attendanceQrService.getActiveOrNewChallenge({
    organisationId,
    cafeId,
    deviceId: request.headers['x-device-id'] || 'OPS_CONSOLE',
    requestedByUserId: userId,
    requestedByRole: role,
    assignedCafeIds: [
      ...(assignedCafeIds || []),
      assignedCafeId,
      primaryCafeId,
    ].filter(Boolean),
    rotationIntervalSeconds: 45,
  });

  return response.status(200).json({
    success: true,
    data: challengeData,
    correlationId: request.correlationId || null,
  });
});

/**
 * POST /api/v1/attendance/qr/verify
 * Validates a scanned QR token and resolves authoritative café.
 */
const verifyScannedQr = asyncHandler(async (request, response) => {
  const { organisationId, role, assignedCafeIds, primaryCafeId } = request.auth;
  const { qrToken } = request.body || {};

  if (!qrToken) {
    throw new ApiError(400, 'QR_TOKEN_REQUIRED', 'Scanned QR token is required.');
  }

  const result = await attendanceQrService.validateChallengeToken(qrToken, {
    employeeOrgId: organisationId,
    employeeAssignedCafes: [
      ...(assignedCafeIds || []),
      primaryCafeId,
    ].filter(Boolean),
    employeeRole: role,
    userId: request.auth.userId,
  });

  const cafe = await Cafe.findOne({ cafeId: result.resolvedCafeId, organisationId }).lean();

  return response.status(200).json({
    success: true,
    data: {
      valid: true,
      challengeId: result.challengeId,
      cafeId: result.resolvedCafeId,
      cafeName: cafe?.name || result.resolvedCafeId,
      expiresAt: result.expiresAt,
      ...attendanceQrService.issuePunchPass({
        userId: request.auth.userId,
        organisationId,
        cafeId: result.resolvedCafeId,
        challengeId: result.challengeId,
      }),
    },
    correlationId: request.correlationId || null,
  });
});

/**
 * POST /api/v1/attendance/geofence/verify
 * Validates browser GPS coordinates against café geofence.
 */
const verifyPunchGeofence = asyncHandler(async (request, response) => {
  const { cafeId, latitude, longitude, accuracyMeters } = request.body || {};

  if (!cafeId) {
    throw new ApiError(400, 'CAFE_ID_REQUIRED', 'A cafeId is required for geofence validation.');
  }

  const geofenceResult = await attendanceQrService.verifyGeofence({
    cafeId: normalizeIdentifier(cafeId),
    latitude: Number(latitude),
    longitude: Number(longitude),
    accuracyMeters: typeof accuracyMeters === 'number' ? Number(accuracyMeters) : null,
  });

  return response.status(200).json({
    success: true,
    data: geofenceResult,
    correlationId: request.correlationId || null,
  });
});

/**
 * POST /api/v1/attendance/evidence/upload
 * Securely uploads a live selfie capture to object storage and records PrivateFile.
 */
const uploadPunchSelfie = asyncHandler(async (request, response) => {
  const { organisationId, userId } = request.auth;
  const {
    selfieDataUrl,
    selfieBase64,
    mimeType = 'image/jpeg',
    punchType = 'CHECK_IN',
  } = request.body || {};

  let buffer;
  let extractedMime = mimeType;
  let fileSize = 0;

  if (request.file) {
    extractedMime = request.file.mimetype;
    buffer = request.file.buffer;
    fileSize = request.file.size || buffer?.length || 0;
  } else {
    let rawData = selfieBase64 || selfieDataUrl;
    if (!rawData || typeof rawData !== 'string') {
      throw new ApiError(400, 'SELFIE_PAYLOAD_REQUIRED', 'A valid base64 image, data URL, or file upload is required.');
    }

    if (rawData.startsWith('data:')) {
      const parts = rawData.split(',');
      const mimeMatch = parts[0].match(/data:(.*?);base64/);
      if (mimeMatch) {
        extractedMime = mimeMatch[1];
      }
      rawData = parts[1] || '';
    }

    try {
      buffer = Buffer.from(rawData, 'base64');
      fileSize = buffer.length;
    } catch (err) {
      throw new ApiError(400, 'MALFORMED_IMAGE_PAYLOAD', 'Could not decode image base64 data.');
    }
  }

  const allowedMimes = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];
  if (!allowedMimes.includes(String(extractedMime).toLowerCase())) {
    throw new ApiError(400, 'INVALID_SELFIE_MIME', 'Only JPEG, PNG, or WebP selfie photographs are accepted.');
  }

  const maxBytes = 5 * 1024 * 1024; // 5 MB
  if (fileSize > maxBytes || (buffer && buffer.length > maxBytes)) {
    throw new ApiError(400, 'SELFIE_FILE_TOO_LARGE', 'Selfie photograph exceeds the maximum allowed size of 5 MB.');
  }

  if (!buffer || buffer.length === 0) {
    throw new ApiError(400, 'EMPTY_IMAGE_PAYLOAD', 'Decoded image payload contains 0 bytes.');
  }

  // OWASP File Content Verification & Magic Bytes Detection (Defense-in-depth against MIME-spoofing)
  if (buffer.length < 12) {
    throw new ApiError(400, 'INVALID_IMAGE_CONTENT', 'Selfie photograph payload is invalid or corrupted.');
  }

  const isJpeg = buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF;
  const isPng = buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47;
  const isWebp = buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP';

  if (!isJpeg && !isPng && !isWebp) {
    throw new ApiError(400, 'INVALID_IMAGE_CONTENT', 'Uploaded image content does not match allowed image formats (MIME spoofing detected).');
  }

  // Cross-check declared mime with magic bytes
  const normMime = String(extractedMime).toLowerCase();
  if ((normMime.includes('jpeg') || normMime.includes('jpg')) && !isJpeg) {
    throw new ApiError(400, 'INVALID_IMAGE_CONTENT', 'MIME type indicates JPEG but image header does not match JPEG magic bytes.');
  }
  if (normMime.includes('png') && !isPng) {
    throw new ApiError(400, 'INVALID_IMAGE_CONTENT', 'MIME type indicates PNG but image header does not match PNG magic bytes.');
  }
  if (normMime.includes('webp') && !isWebp) {
    throw new ApiError(400, 'INVALID_IMAGE_CONTENT', 'MIME type indicates WebP but image header does not match WebP magic bytes.');
  }

  const fileId = await SequenceCounter.generateId({
    organisationId,
    sequenceKey: 'PRIVATE_FILE',
    prefix: 'FILE',
    minimumDigits: 4,
  });

  const uploadResult = await defaultStorageService.uploadObject({
    organisationId,
    fileType: 'ATTENDANCE_SELFIE',
    fileName: `${fileId}.jpg`,
    mimeType: extractedMime,
    buffer,
  });

  const privateFile = await PrivateFile.create({
    fileId,
    organisationId,
    originalName: `selfie_${punchType.toLowerCase()}_${Date.now()}.jpg`,
    mimeType: extractedMime,
    sizeBytes: buffer.length,
    storagePath: uploadResult.fileKey || uploadResult.url,
    uploadedByUserId: userId,
  });

  return response.status(201).json({
    success: true,
    message: 'Selfie uploaded successfully.',
    data: {
      mediaId: privateFile.fileId,
      fileId: privateFile.fileId,
      sizeBytes: privateFile.sizeBytes,
      mimeType: privateFile.mimeType,
    },
    correlationId: request.correlationId || null,
  });
});

/**
 * GET /api/v1/attendance/evidence/media/:mediaId
 * Authenticated streaming endpoint for selfie photographs with strict RBAC & IDOR protection.
 */
const getEvidenceMedia = asyncHandler(async (request, response) => {
  const { mediaId } = request.params;
  const { organisationId, userId, role, assignedCafeIds, assignedCafeId, primaryCafeId } = request.auth;

  if (!mediaId) {
    throw new ApiError(400, 'MEDIA_ID_REQUIRED', 'mediaId parameter is required.');
  }

  const privateFile = await PrivateFile.findOne({ fileId: mediaId.trim().toUpperCase() });
  if (!privateFile) {
    throw new ApiError(404, 'MEDIA_NOT_FOUND', 'Attendance photograph not found.');
  }

  // Cross-organisation isolation
  if (privateFile.organisationId !== organisationId) {
    throw new ApiError(404, 'MEDIA_NOT_FOUND', 'Attendance photograph not found.');
  }

  // Find attendance record referencing this selfie
  const attendanceQuery = Attendance.findOne({
    organisationId,
    $or: [
      { 'attendanceEvidence.checkIn.selfieMediaId': privateFile.fileId },
      { 'attendanceEvidence.checkIn.photoFileId': privateFile.fileId },
      { 'attendanceEvidence.checkOut.selfieMediaId': privateFile.fileId },
      { 'attendanceEvidence.checkOut.photoFileId': privateFile.fileId },
      { selfieFileId: privateFile.fileId },
    ],
  });
  const attendance = (attendanceQuery && typeof attendanceQuery.lean === 'function')
    ? await attendanceQuery.lean()
    : await attendanceQuery;

  // Strict Media Authorization Matrix (Section 31-35, 56)
  if (role === 'STAFF') {
    // Staff can only view own photograph
    const isOwnerOfPhoto = privateFile.uploadedByUserId === userId || (attendance && attendance.userId === userId);
    if (!isOwnerOfPhoto) {
      throw new ApiError(403, 'FORBIDDEN_EVIDENCE_ACCESS', 'You are only authorised to view your own attendance photographs.');
    }
  } else if (role === 'CAFE_ADMIN') {
    // Cafe Admin can only view for employees belonging to assigned café
    const allowedCafes = new Set([
      ...(assignedCafeIds || []),
      assignedCafeId,
      primaryCafeId,
    ].filter(Boolean).map((c) => String(c).toUpperCase()));

    if (!attendance || !allowedCafes.has(attendance.cafeId.toUpperCase())) {
      throw new ApiError(403, 'FORBIDDEN_CAFE_EVIDENCE', 'Access denied to attendance photographs outside your assigned café.');
    }
  } else if (role === 'CAFE_OPS') {
    // Cafe Operations can only view for employees belonging to its bound café
    const boundCafe = String(request.auth.boundCafeId || assignedCafeId || primaryCafeId || (assignedCafeIds && assignedCafeIds[0]) || '').toUpperCase();
    if (!attendance || attendance.cafeId.toUpperCase() !== boundCafe) {
      throw new ApiError(403, 'FORBIDDEN_CAFE_EVIDENCE', 'Access denied to attendance photographs outside your bound café.');
    }
  } else if (role === 'OWNER') {
    const ownerCafes = new Set((assignedCafeIds || []).map((c) => String(c).trim().toUpperCase()));
    if (!ownerCafes.size) {
      throw new ApiError(403, 'CROSS_CAFE_RESOURCE_DENIED', 'Owner has no assigned cafés.');
    }
    if (!attendance || !ownerCafes.has(attendance.cafeId.toUpperCase())) {
      throw new ApiError(403, 'CROSS_CAFE_RESOURCE_DENIED', 'Access denied to attendance photographs outside your assigned café.');
    }
  } else if (role !== 'MASTER') {
    throw new ApiError(403, 'FORBIDDEN_EVIDENCE_ACCESS', 'Unauthorised to view attendance evidence.');
  }

  // Determine punch type for audit
  const isCheckIn = attendance?.attendanceEvidence?.checkIn?.selfieMediaId === privateFile.fileId || attendance?.selfieFileId === privateFile.fileId;
  const evidenceType = isCheckIn ? 'CHECK_IN' : 'CHECK_OUT';

  if (!request.auth.userId) {
    request.auth.userId = role === 'CAFE_OPS' ? 'DEVICE-OPS-TERMINAL' : 'SYSTEM_ACTOR';
  }

  // Audit event (NEVER log image bytes)
  await recordRequestAudit({
    request,
    module: 'ATTENDANCE',
    action: 'ATTENDANCE_EVIDENCE_VIEWED',
    entityType: 'AttendanceEvidence',
    entityId: privateFile.fileId,
    metadata: {
      mediaId: privateFile.fileId,
      fileKey: privateFile.fileKey || privateFile.storagePath || null,
      actorUserId: request.auth.userId,
      actorRole: role,
      employeeUserId: attendance?.userId || privateFile.uploadedByUserId,
      attendanceId: attendance?.attendanceId || null,
      cafeId: attendance?.cafeId || null,
      evidenceType,
    },
  });

  // Fetch image bytes
  const buffer = await defaultStorageService.readObjectBuffer({ fileKey: privateFile.fileKey || privateFile.storagePath });
  if (!buffer) {
    throw new ApiError(404, 'PHOTO_NOT_STORED', 'This photo is no longer in storage.');
  }

  response.setHeader('Content-Type', privateFile.mimeType || 'image/jpeg');
  response.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate');
  return response.status(200).send(buffer);
});

/**
 * GET /api/v1/attendance/evidence/record/:attendanceId
 * Returns structured attendance evidence metadata for the Evidence Viewer Modal.
 */
const getAttendanceEvidenceRecord = asyncHandler(async (request, response) => {
  const { attendanceId } = request.params;
  const { organisationId, userId, role, assignedCafeIds, assignedCafeId, primaryCafeId } = request.auth;

  const attendance = await Attendance.findOne({
    attendanceId: attendanceId.trim().toUpperCase(),
    organisationId,
  }).lean();

  if (!attendance) {
    throw new ApiError(404, 'ATTENDANCE_NOT_FOUND', 'Attendance record not found.');
  }

  // Authorization checks
  if (role === 'STAFF' && attendance.userId !== userId) {
    throw new ApiError(403, 'FORBIDDEN', 'Access denied to other employees attendance records.');
  }

  if (['CAFE_ADMIN', 'OWNER'].includes(role)) {
    const allowedCafes = new Set([
      ...(assignedCafeIds || []),
      assignedCafeId,
      primaryCafeId,
    ].filter(Boolean).map((c) => String(c).toUpperCase()));

    if (!allowedCafes.has(attendance.cafeId.toUpperCase())) {
      throw new ApiError(403, 'FORBIDDEN', 'Access denied to records outside your assigned café.');
    }
  }

  if (role === 'CAFE_OPS') {
    const boundCafe = String(assignedCafeId || primaryCafeId || (assignedCafeIds && assignedCafeIds[0]) || '').toUpperCase();
    if (attendance.cafeId.toUpperCase() !== boundCafe) {
      throw new ApiError(403, 'FORBIDDEN', 'Access denied to records outside your bound café.');
    }
  }

  const [userDoc, cafeDoc] = await Promise.all([
    User.findOne({ userId: attendance.userId, organisationId }).lean(),
    Cafe.findOne({ cafeId: attendance.cafeId, organisationId }).lean(),
  ]);

  const checkInEvidence = attendance.attendanceEvidence?.checkIn;
  const checkOutEvidence = attendance.attendanceEvidence?.checkOut;

  // Management roles see detailed distance & accuracy
  const isManagement = ['MASTER', 'OWNER', 'CAFE_ADMIN'].includes(role);

  return response.status(200).json({
    success: true,
    data: {
      attendanceId: attendance.attendanceId,
      userId: attendance.userId,
      employeeName: userDoc?.fullName || userDoc?.name || attendance.userId,
      permanentEmployeeId: userDoc?.permanentEmployeeId || userDoc?.employeeId || attendance.userId,
      cafeId: attendance.cafeId,
      cafeName: cafeDoc?.name || attendance.cafeId,
      businessDate: attendance.businessDate,
      shiftName: attendance.shiftName || 'Standard Shift',
      status: attendance.status,
      checkIn: {
        time: attendance.checkInAt,
        selfieMediaId: checkInEvidence?.selfieMediaId || attendance.selfieFileId,
        qrVerified: checkInEvidence?.qrVerified ?? false,
        geofenceVerified: checkInEvidence?.geofenceVerified ?? false,
        distanceMeters: isManagement ? checkInEvidence?.distanceMeters ?? null : null,
        accuracyMeters: isManagement ? checkInEvidence?.accuracyMeters ?? null : null,
        serverTimestamp: checkInEvidence?.serverTimestamp || attendance.checkInAt,
      },
      checkOut: attendance.checkOutAt ? {
        time: attendance.checkOutAt,
        selfieMediaId: checkOutEvidence?.selfieMediaId || null,
        qrVerified: checkOutEvidence?.qrVerified ?? false,
        geofenceVerified: checkOutEvidence?.geofenceVerified ?? false,
        distanceMeters: isManagement ? checkOutEvidence?.distanceMeters ?? null : null,
        accuracyMeters: isManagement ? checkOutEvidence?.accuracyMeters ?? null : null,
        serverTimestamp: checkOutEvidence?.serverTimestamp || attendance.checkOutAt,
      } : null,
      isCorrection: attendance.isCorrection || false,
      correctionReason: attendance.correctionReason || null,
    },
    correlationId: request.correlationId || null,
  });
});

module.exports = {
  isForgottenSession,
  getAttendanceOverview,
  getLiveAttendance,
  recordMasterManualAttendance,
  getEmployeeMonthlyCalendar,
  getAttendanceSummary,
  getRoster,
  saveRoster,
  publishRoster,
  listShiftsForRoster,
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
};