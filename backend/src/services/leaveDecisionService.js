'use strict';

/**
 * LEAVE DECISIONS
 * One place that approves or rejects leave and leave cancellations, keeps the
 * attendance records in step and tells the employee.
 */

const { LeaveRequest, LEAVE_ENTITLEMENTS } = require('../models/LeaveRequest');
const { ApiError } = require('../utils/ApiError');
const { reconcileLeaveToAttendance } = require('./leaveReconciliationService');
const { notifyStaff } = require('./staffNotificationService');

const OPEN_STATUSES = ['PENDING', 'UNDER_REVIEW', 'RECOMMENDED', 'INFORMATION_REQUIRED'];

/** Throws when this decision is not allowed. Changes nothing. */
async function checkLeaveDecision({ leave, decision, actorUserId }) {
  if (leave.userId === actorUserId) {
    throw new ApiError(403, 'SELF_APPROVAL_FORBIDDEN', 'You cannot decide your own leave request.');
  }
  const isCancellation = leave.status === 'CANCELLATION_REQUESTED';
  if (!isCancellation && !OPEN_STATUSES.includes(leave.status)) {
    throw new ApiError(409, 'ALREADY_DECIDED', `This leave request is already ${leave.status.toLowerCase()}.`);
  }
  if (decision !== 'APPROVED' || isCancellation) return;

  const policy = LEAVE_ENTITLEMENTS[leave.leaveType];
  if (!policy || !policy.isPaid) return;
  const year = String(leave.startDate).slice(0, 4);
  const approved = await LeaveRequest.find({
    organisationId: leave.organisationId,
    userId: leave.userId,
    leaveType: leave.leaveType,
    status: 'APPROVED',
    startDate: { $gte: `${year}-01-01`, $lte: `${year}-12-31` },
  });
  const used = approved.reduce((sum, row) => sum + (row.requestedDays || 0), 0);
  if (used + (leave.requestedDays || 0) > policy.totalEntitled) {
    throw new ApiError(
      409,
      'INSUFFICIENT_LEAVE_BALANCE',
      `This would go over the yearly limit of ${policy.totalEntitled} days. ${used} days are already approved.`
    );
  }
}

async function applyLeaveDecision({ leave, decision, reason = '', actorUserId }) {
  const isCancellation = leave.status === 'CANCELLATION_REQUESTED';
  if (isCancellation) leave.status = decision === 'APPROVED' ? 'CANCELLED' : 'APPROVED';
  else leave.status = decision;
  leave.decisionByUserId = actorUserId;
  leave.decisionAt = new Date();
  leave.decisionReason = reason;
  await leave.save();

  if (!isCancellation || decision === 'APPROVED') {
    await reconcileLeaveToAttendance({
      organisationId: leave.organisationId,
      leaveRequest: leave,
      action: isCancellation ? 'CANCEL' : decision === 'APPROVED' ? 'APPROVE' : 'REJECT',
      actorUserId,
    });
  }

  const what = isCancellation ? 'Leave Cancellation' : 'Leave';
  await notifyStaff({
    organisationId: leave.organisationId,
    cafeId: leave.cafeId,
    userIds: [leave.userId],
    eventType: `${isCancellation ? 'LEAVE_CANCELLATION' : 'LEAVE'}_${decision}`,
    title: `${what} ${decision}`,
    message:
      `Your ${what.toLowerCase()} request for ${leave.startDate} to ${leave.endDate} was ${decision.toLowerCase()}.` +
      (reason ? ` Reason: ${reason}` : ''),
    deepLink: `#staff-leave?requestId=${leave.leaveId}`,
    sourceModule: 'LEAVE',
    sourceEntityType: isCancellation ? 'LEAVE_CANCELLATION' : 'LEAVE_REQUEST',
    sourceEntityId: leave.leaveId,
    actorUserId,
  });
  return leave;
}

module.exports = { checkLeaveDecision, applyLeaveDecision, OPEN_STATUSES };
