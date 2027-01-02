'use strict';

/**
 * MONTHLY ATTENDANCE SUMMARY
 * Real totals for the closing and analytics screens.
 */

const mongoose = require('mongoose');
const { Attendance } = require('../modules/attendance/Attendance');
const { AttendanceException } = require('../models/AttendanceException');
const { AttendanceCorrectionRequest } = require('../models/AttendanceCorrectionRequest');
const { AttendancePeriod } = require('../models/AttendancePeriod');
const { User } = require('../models/User');

const SELFIE_RETENTION_DAYS = 90;
const WORKED = ['CHECKED_IN', 'CHECKED_OUT', 'ON_BREAK', 'MANUALLY_CORRECTED', 'HALF_DAY'];

const isDbReady = () => mongoose.connection?.readyState === 1;
const count = (condition) => ({ $sum: { $cond: [condition, 1, 0] } });

function istDate(daysAgo = 0) {
  return new Date(Date.now() + 330 * 60000 - daysAgo * 86400000).toISOString().slice(0, 10);
}

/** Selfies older than the retention limit that are not kept for a dispute. */
function purgeableSelfieFilter(organisationId) {
  return {
    organisationId,
    isEvidenceHold: false,
    isSelfiePurged: false,
    $or: [
      { selfieFileId: { $ne: null } },
      { 'attendanceEvidence.checkIn.photoFileId': { $ne: null } },
      { 'attendanceEvidence.checkOut.photoFileId': { $ne: null } },
    ],
    businessDate: { $lt: istDate(SELFIE_RETENTION_DAYS) },
  };
}

function monthRange(month) {
  return { $gte: `${month}-01`, $lte: `${month}-31` };
}

async function employeeRows({ organisationId, month, cafeIds }) {
  const match = { organisationId, businessDate: monthRange(month) };
  if (cafeIds) match.cafeId = { $in: cafeIds };
  return Attendance.aggregate([
    { $match: match },
    {
      $group: {
        _id: { userId: '$userId', cafeId: '$cafeId' },
        daysWorked: count({ $in: ['$status', WORKED] }),
        daysLate: count('$isLate'),
        daysAbsent: count({ $eq: ['$status', 'ABSENT'] }),
        daysOnLeave: count({ $eq: ['$status', 'ON_LEAVE'] }),
        missingCheckouts: count({
          $and: [
            { $ne: [{ $ifNull: ['$checkInAt', null] }, null] },
            { $eq: [{ $ifNull: ['$checkOutAt', null] }, null] },
            { $lt: ['$businessDate', istDate()] },
          ],
        }),
        workedMinutes: { $sum: { $ifNull: ['$totalWorkedMinutes', 0] } },
        approvedOvertimeMinutes: { $sum: { $ifNull: ['$approvedOvertimeMinutes', 0] } },
        pendingOvertime: count({
          $and: [
            { $gt: ['$detectedOvertimeMinutes', 0] },
            { $not: [{ $in: ['$overtimeStatus', ['APPROVED_BY_PRIMARY', 'REJECTED']] }] },
          ],
        }),
      },
    },
    { $sort: { '_id.cafeId': 1, '_id.userId': 1 } },
    { $limit: 2000 },
  ]);
}

const SUM_KEYS = [
  'daysWorked', 'daysLate', 'daysAbsent', 'daysOnLeave', 'missingCheckouts',
  'workedMinutes', 'approvedOvertimeMinutes', 'pendingOvertime',
];

function addUp(rows) {
  const total = Object.fromEntries(SUM_KEYS.map((key) => [key, 0]));
  for (const row of rows) for (const key of SUM_KEYS) total[key] += row[key] || 0;
  return { ...total, employees: new Set(rows.map((row) => row.userId)).size };
}

async function monthlySummary({ organisationId, month, cafeIds = null }) {
  const [year, monthNumber] = month.split('-').map(Number);
  const scope = { organisationId, businessDate: monthRange(month) };
  if (cafeIds) scope.cafeId = { $in: cafeIds };
  const selfieScope = { organisationId, ...(cafeIds ? { cafeId: { $in: cafeIds } } : {}) };

  const [rawRows, openExceptions, pendingCorrections, period, purgeableSelfies, storedSelfies, heldSelfies] =
    await Promise.all([
      employeeRows({ organisationId, month, cafeIds }),
      AttendanceException.countDocuments({ ...scope, status: { $in: ['OPEN', 'UNDER_REVIEW'] } }),
      AttendanceCorrectionRequest.countDocuments({ ...scope, status: 'PENDING' }),
      AttendancePeriod.findOne({ organisationId, year, month: monthNumber }).lean(),
      Attendance.countDocuments({ ...purgeableSelfieFilter(organisationId), ...selfieScope }),
      Attendance.countDocuments({ ...selfieScope, selfieFileId: { $ne: null } }),
      Attendance.countDocuments({ ...selfieScope, selfieFileId: { $ne: null }, isEvidenceHold: true }),
    ]);

  const users = await User.find({ organisationId, userId: { $in: rawRows.map((row) => row._id.userId) } })
    .select('userId name designation')
    .lean();
  const byId = new Map(users.map((user) => [user.userId, user]));
  const employees = rawRows.map(({ _id, ...row }) => ({
    userId: _id.userId,
    cafeId: _id.cafeId,
    name: byId.get(_id.userId)?.name || _id.userId,
    designation: byId.get(_id.userId)?.designation || '',
    ...row,
  }));

  const cafes = [...new Set(employees.map((row) => row.cafeId))].map((cafeId) => ({
    cafeId,
    ...addUp(employees.filter((row) => row.cafeId === cafeId)),
  }));

  return {
    month,
    monthEnded: month < istDate().slice(0, 7),
    period: period
      ? {
          periodId: period.periodId,
          status: period.status,
          lockedAt: period.lockedAt,
          lockedByUserId: period.lockedByUserId,
          reopenedAt: period.reopenedAt,
          reopenReason: period.reopenReason,
        }
      : { periodId: `PER-${month}`, status: 'OPEN' },
    totals: { ...addUp(employees), openExceptions, pendingCorrections },
    cafes,
    employees,
    evidence: { retentionDays: SELFIE_RETENTION_DAYS, storedSelfies, purgeableSelfies, heldSelfies },
  };
}

async function periodTotals({ organisationId, month }) {
  if (!isDbReady()) {
    return { employees: 0, workedMinutes: 0, approvedOvertimeMinutes: 0, openExceptions: 0 };
  }
  const summary = await monthlySummary({ organisationId, month });
  return summary.totals;
}

module.exports = { monthlySummary, periodTotals, purgeableSelfieFilter, SELFIE_RETENTION_DAYS };
