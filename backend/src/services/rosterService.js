'use strict';

/**
 * SHIFT ROSTER SERVICE
 * Checks roster entries, lists who can be rostered and tells staff about changes.
 */

const mongoose = require('mongoose');
const { User } = require('../models/User');
const { LeaveRequest } = require('../models/LeaveRequest');
const { notifyStaff } = require('./staffNotificationService');
const { ApiError } = require('../utils/ApiError');
const { getWeekStartDate } = require('./shiftResolverService');

const MAX_ASSIGNMENTS = 700;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

const isDbReady = () => mongoose.connection?.readyState === 1;

function requireDate(value, label) {
  const text = String(value || '');
  const parsed = new Date(`${text}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text) {
    throw new ApiError(400, 'INVALID_DATE', `${label} must be a real date such as 2027-01-04.`);
  }
  return text;
}

function addDays(dateText, days) {
  const date = new Date(`${dateText}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function normaliseAssignments({ weekStartDate, assignments }) {
  requireDate(weekStartDate, 'Week start date');
  if (getWeekStartDate(weekStartDate) !== weekStartDate) {
    throw new ApiError(400, 'INVALID_WEEK_START', 'A roster week must start on a Monday.');
  }
  if (!Array.isArray(assignments) || assignments.length > MAX_ASSIGNMENTS) {
    throw new ApiError(400, 'INVALID_ASSIGNMENTS', 'The roster entries are not valid.');
  }

  const weekEnd = addDays(weekStartDate, 6);
  return assignments.map((entry) => {
    const userId = String(entry?.userId || '').trim().toUpperCase();
    const date = requireDate(entry?.date, 'Shift date');
    if (!userId) throw new ApiError(400, 'INVALID_ASSIGNMENTS', 'Every shift needs an employee.');
    if (date < weekStartDate || date > weekEnd) {
      throw new ApiError(400, 'DATE_OUTSIDE_WEEK', `${date} is not in the week starting ${weekStartDate}.`);
    }
    if (!TIME.test(entry.startTime || '') || !TIME.test(entry.endTime || '') || entry.startTime === entry.endTime) {
      throw new ApiError(400, 'INVALID_SHIFT_TIME', `Enter a start and end time for ${userId} on ${date}.`);
    }
    const breakMinutes = Number(entry.breakMinutes) || 0;
    return {
      userId,
      date,
      startTime: entry.startTime,
      endTime: entry.endTime,
      shiftTemplateId: entry.shiftTemplateId || null,
      shiftName: entry.shiftName ? String(entry.shiftName).slice(0, 80) : null,
      breakMinutes: Math.min(240, Math.max(0, breakMinutes)),
      assignedRole: entry.assignedRole ? String(entry.assignedRole).slice(0, 80) : null,
    };
  });
}

async function listRosterStaff({ organisationId, cafeId }) {
  if (!isDbReady()) return [];
  const users = await User.find({
    organisationId,
    assignedCafeIds: cafeId,
    role: { $in: ['STAFF', 'CAFE_ADMIN'] },
    accountStatus: 'ACTIVE',
  })
    .select('userId employeeId name preferredName designation role')
    .sort({ name: 1 })
    .limit(200)
    .lean();
  return users.map((user) => ({
    userId: user.userId,
    employeeId: user.employeeId || null,
    name: user.preferredName || user.name || user.userId,
    designation: user.designation || (user.role === 'CAFE_ADMIN' ? 'Café Admin' : 'Staff'),
  }));
}

async function listApprovedLeave({ organisationId, cafeId, weekStartDate }) {
  if (!isDbReady()) return [];
  return LeaveRequest.find({
    organisationId,
    cafeId,
    status: 'APPROVED',
    startDate: { $lte: addDays(weekStartDate, 6) },
    endDate: { $gte: weekStartDate },
  })
    .select('userId startDate endDate leaveType durationUnit')
    .limit(500)
    .lean();
}

async function ensureRosterStaff({ organisationId, cafeId, assignments }) {
  const userIds = [...new Set(assignments.map((entry) => entry.userId))];
  if (!userIds.length || !isDbReady()) return;
  const known = await User.find({ organisationId, userId: { $in: userIds } })
    .select('userId assignedCafeIds primaryCafeId')
    .lean();
  const allowed = new Set(
    known
      .filter((user) => user.primaryCafeId === cafeId || (user.assignedCafeIds || []).includes(cafeId))
      .map((user) => user.userId)
  );
  const missing = userIds.filter((userId) => !allowed.has(userId));
  if (missing.length) {
    throw new ApiError(400, 'EMPLOYEE_NOT_AT_CAFE', `These people do not work at this café: ${missing.join(', ')}.`);
  }
}

function changedStaff(before = [], after = []) {
  const byUser = (entries) => {
    const map = new Map();
    for (const entry of entries) {
      const text = `${entry.date} ${entry.startTime}-${entry.endTime}`;
      map.set(entry.userId, [...(map.get(entry.userId) || []), text].sort());
    }
    return map;
  };
  const old = byUser(before);
  const next = byUser(after);
  return [...new Set([...old.keys(), ...next.keys()])].filter(
    (userId) => (old.get(userId) || []).join('|') !== (next.get(userId) || []).join('|')
  );
}

const notifyRosterStaff = ({ roster, userIds, title, message, actorUserId }) =>
  notifyStaff({
    organisationId: roster.organisationId,
    cafeId: roster.cafeId,
    userIds,
    eventType: 'ROSTER_PUBLISHED',
    title,
    message,
    deepLink: '#staff-attendance?tab=weekly-roster',
    sourceModule: 'ATTENDANCE',
    sourceEntityType: 'ShiftRoster',
    sourceEntityId: roster.rosterId,
    actorUserId,
  });

module.exports = {
  requireDate,
  addDays,
  normaliseAssignments,
  listRosterStaff,
  listApprovedLeave,
  ensureRosterStaff,
  changedStaff,
  notifyRosterStaff,
};
