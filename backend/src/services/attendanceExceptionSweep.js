'use strict';

/**
 * Keeps the attendance exception list in step with the real records.
 * Past days are checked for late arrivals, early exits, forgotten check-outs and
 * rostered people who never came; settled problems are closed again.
 */

const mongoose = require('mongoose');
const { Attendance } = require('../modules/attendance/Attendance');
const { AttendanceException } = require('../models/AttendanceException');
const { AttendancePeriod } = require('../models/AttendancePeriod');
const { ShiftRoster } = require('../models/ShiftRoster');
const { reconcileAttendanceForDate } = require('./attendanceReconciliationService');
const { buildShiftDateTime, getWeekStartDate } = require('./shiftResolverService');

const LOOK_BACK_DAYS = 35;
const REPEAT_AFTER_MS = 60 * 1000;
const lastRun = new Map();

const istDate = (daysAgo = 0) => new Date(Date.now() + 330 * 60000 - daysAgo * 86400000).toISOString().slice(0, 10);

function shiftHasEnded(date, { startTime, endTime }) {
  if (!startTime || !endTime) return true;
  const end = buildShiftDateTime(date, endTime);
  if (endTime <= startTime) end.setDate(end.getDate() + 1);
  return end.getTime() < Date.now();
}

function problemsOf(record) {
  return [
    record.isLate && record.lateMinutes > 0 && 'LATE',
    record.isEarlyExit && record.earlyDepartureMinutes > 0 && 'EARLY_EXIT',
    record.checkInAt && !record.checkOutAt && 'MISSED_PUNCH',
  ].filter(Boolean);
}

/** Closes open exceptions whose cause has since been corrected on the attendance record. */
async function settleExceptions({ organisationId, userId, businessDate }) {
  if (mongoose.connection?.readyState !== 1) return;
  const record = await Attendance.findOne({ organisationId, userId, businessDate }).lean();
  if (!record) return;
  const remaining = problemsOf(record);
  if (record.status === 'ABSENT') remaining.push('UNEXPECTED_ABSENCE');
  await AttendanceException.updateMany(
    {
      organisationId,
      userId,
      businessDate,
      status: { $in: ['OPEN', 'UNDER_REVIEW'] },
      type: { $in: ['LATE', 'EARLY_EXIT', 'MISSED_PUNCH', 'UNEXPECTED_ABSENCE'].filter((type) => !remaining.includes(type)) },
    },
    { $set: { status: 'RESOLVED', resolvedAt: new Date(), resolutionReason: 'Settled by a corrected attendance record.' } }
  );
}

async function refreshExceptions({ organisationId, cafeIds = null, month = null }) {
  if (mongoose.connection?.readyState !== 1) return;
  const from = month ? `${month}-01` : istDate(LOOK_BACK_DAYS);
  const yesterday = istDate(1);
  const to = month && `${month}-31` < yesterday ? `${month}-31` : yesterday;
  if (from > to) return;

  const key = JSON.stringify([organisationId, cafeIds, from, to]);
  if (Date.now() - (lastRun.get(key) || 0) < REPEAT_AFTER_MS) return;
  if (lastRun.size > 500) lastRun.clear();
  lastRun.set(key, Date.now());

  const scope = { organisationId, ...(cafeIds ? { cafeId: { $in: cafeIds } } : {}) };
  const [records, rosters, known, locked] = await Promise.all([
    Attendance.find({ ...scope, businessDate: { $gte: from, $lte: to } })
      .select('userId cafeId businessDate status checkInAt checkOutAt isLate lateMinutes isEarlyExit earlyDepartureMinutes')
      .lean(),
    ShiftRoster.find({
      ...scope,
      status: { $in: ['PUBLISHED', 'LOCKED'] },
      weekStartDate: { $gte: getWeekStartDate(from), $lte: to },
    }).lean(),
    AttendanceException.find({ organisationId, businessDate: { $gte: from, $lte: to } }).select('userId businessDate type').lean(),
    AttendancePeriod.find({ organisationId, status: 'LOCKED' }).select('periodId').lean(),
  ]);

  const closedMonths = new Set(locked.map((period) => String(period.periodId).slice(4)));
  const seen = new Set(known.map((row) => `${row.userId}|${row.businessDate}|${row.type}`));
  const present = new Set(records.map((row) => `${row.userId}|${row.businessDate}`));
  const work = new Map();

  for (const row of records) {
    if (problemsOf(row).some((type) => !seen.has(`${row.userId}|${row.businessDate}|${type}`))) {
      work.set(`${row.userId}|${row.businessDate}`, { userId: row.userId, cafeId: row.cafeId, businessDate: row.businessDate });
    }
  }
  for (const roster of rosters) {
    for (const entry of roster.assignments || []) {
      const id = `${entry.userId}|${entry.date}`;
      if (entry.date < from || entry.date > to || present.has(id) || !shiftHasEnded(entry.date, entry)) continue;
      work.set(id, { userId: entry.userId, cafeId: roster.cafeId, businessDate: entry.date });
    }
  }

  for (const item of work.values()) {
    if (closedMonths.has(item.businessDate.slice(0, 7))) continue;
    await reconcileAttendanceForDate({ organisationId, ...item, actorUserId: 'SYSTEM' });
  }
}

module.exports = { refreshExceptions, settleExceptions };
