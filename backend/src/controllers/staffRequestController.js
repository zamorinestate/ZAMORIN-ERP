'use strict';

/**
 * STAFF REQUESTS
 * One list of everything staff are waiting for: leave, attendance corrections,
 * shift changes, loans, salary advances and loan repayments.
 */

const { User } = require('../models/User');
const { Approval } = require('../models/Approval');
const { LeaveRequest } = require('../models/LeaveRequest');
const { AttendanceCorrectionRequest } = require('../models/AttendanceCorrectionRequest');
const { ShiftChangeRequest } = require('../models/ShiftChangeRequest');
const { StaffLoanAdvance } = require('../models/StaffLoanAdvance');
const { LoanTransaction } = require('../models/LoanTransaction');
const { asyncHandler } = require('../utils/asyncHandler');
const { ApiError } = require('../utils/ApiError');
const { recordRequestAudit } = require('../services/auditService');
const { checkLeaveDecision, applyLeaveDecision, OPEN_STATUSES } = require('../services/leaveDecisionService');

const LIMIT = 200;
const upper = (value) => String(value || '').trim().toUpperCase();

function cafeScope(auth) {
  return auth.role === 'MASTER' ? {} : { cafeId: { $in: (auth.assignedCafeIds || []).map(upper) } };
}

// GET /api/v1/approvals/staff-requests
const listStaffRequests = asyncHandler(async (request, response) => {
  const { organisationId, role, isPrimaryMaster } = request.auth;
  const scope = { organisationId, ...cafeScope(request.auth) };
  const seesLoans = role === 'MASTER' && isPrimaryMaster;
  const none = Promise.resolve([]);

  const [leave, corrections, shifts, loans, pauses, repayments, settlements] = await Promise.all([
    LeaveRequest.find({ ...scope, status: { $in: [...OPEN_STATUSES, 'CANCELLATION_REQUESTED'] } })
      .sort({ startDate: 1 }).limit(LIMIT).lean(),
    AttendanceCorrectionRequest.find({ ...scope, status: 'PENDING' }).sort({ createdAt: 1 }).limit(LIMIT).lean(),
    ShiftChangeRequest.find({ ...scope, status: { $in: ['SUBMITTED', 'UNDER_REVIEW'] } })
      .sort({ requestedDate: 1 }).limit(LIMIT).lean(),
    seesLoans
      ? StaffLoanAdvance.find({
          organisationId,
          status: { $in: ['SUBMITTED', 'UNDER_REVIEW', 'MORE_INFO_REQUIRED', 'APPROVED', 'DISBURSEMENT_PENDING'] },
        }).sort({ createdAt: 1 }).limit(LIMIT).lean()
      : none,
    seesLoans
      ? StaffLoanAdvance.find({
          organisationId,
          'pauseDetails.pauseFromPeriod': { $nin: [null, ''] },
          'pauseDetails.approvedAt': null,
          'pauseDetails.rejectedAt': null,
        }).sort({ updatedAt: 1 }).limit(LIMIT).lean()
      : none,
    seesLoans
      ? LoanTransaction.find({ organisationId, transactionType: { $in: ['MANUAL_REPAYMENT', 'SETTLEMENT'] }, status: 'AWAITING_VERIFICATION' })
          .sort({ createdAt: 1 }).limit(LIMIT).lean()
      : none,
    seesLoans
      ? StaffLoanAdvance.find({
          organisationId,
          'settlementDetails.settlementRequested': true,
          'settlementDetails.isSettled': { $ne: true },
          'settlementDetails.paymentRef': { $in: [null, ''] },
          status: { $nin: ['CLOSED', 'REPAID'] },
        }).sort({ updatedAt: 1 }).limit(LIMIT).lean()
      : none,
  ]);

  const items = [
    ...leave.map((row) => ({
      kind: 'LEAVE', id: row.leaveId, userId: row.userId, cafeId: row.cafeId, createdAt: row.createdAt,
      isCancellation: row.status === 'CANCELLATION_REQUESTED',
      leaveType: row.leaveType, startDate: row.startDate, endDate: row.endDate, durationUnit: row.durationUnit,
      days: row.requestedDays,
      reason: row.status === 'CANCELLATION_REQUESTED' ? row.cancellationReason : row.reason,
    })),
    ...corrections.map((row) => ({
      kind: 'CORRECTION', id: row.correctionRequestId || row.requestId, userId: row.userId, cafeId: row.cafeId,
      createdAt: row.createdAt, date: row.businessDate, issueType: row.issueType,
      checkInAt: row.requestedCheckInAt, checkOutAt: row.requestedCheckOutAt, reason: row.reason,
    })),
    ...shifts.map((row) => ({
      kind: 'SHIFT_CHANGE', id: row.requestId, userId: row.employeeUserId, cafeId: row.cafeId, createdAt: row.createdAt,
      startDate: row.requestedDate, endDate: row.endDate, currentShift: row.currentShift,
      requestedShift: row.requestedShift, reason: row.reason,
    })),
    ...loans.map((row) => ({
      kind: 'LOAN', id: row.loanAdvanceId, userId: row.employeeUserId, cafeId: row.cafeId, createdAt: row.createdAt,
      requestType: row.requestType, status: row.status,
      amountPaise: row.approvedAmountPaise || row.requestedAmountPaise, outstandingPaise: row.outstandingPrincipalPaise,
      tenureMonths: row.tenureMonths, reason: row.requestReason,
    })),
    ...pauses.map((row) => ({
      kind: 'LOAN_PAUSE', id: row.loanAdvanceId, userId: row.employeeUserId, cafeId: row.cafeId, createdAt: row.updatedAt,
      startDate: row.pauseDetails.pauseFromPeriod, endDate: row.pauseDetails.resumePeriod, reason: row.pauseDetails.pauseReason,
    })),
    ...repayments.map((row) => ({
      kind: 'LOAN_REPAYMENT', id: row.transactionId, loanAdvanceId: row.loanAdvanceId, userId: row.employeeUserId,
      cafeId: null, createdAt: row.createdAt, amountPaise: row.amountPaise, reference: row.paymentReference, reason: row.notes,
    })),
    ...settlements.map((row) => ({
      kind: 'LOAN_SETTLEMENT', id: row.loanAdvanceId, userId: row.employeeUserId, cafeId: row.cafeId,
      createdAt: row.settlementDetails.settlementRequestedAt,
      amountPaise: (row.outstandingPrincipalPaise || 0) + (row.arrearsPaise || 0), reason: row.settlementDetails.notes,
    })),
  ];

  const users = await User.find({ organisationId, userId: { $in: [...new Set(items.map((item) => item.userId))] } })
    .select('userId name')
    .lean();
  const names = new Map(users.map((user) => [user.userId, user.name]));

  return response.status(200).json({
    success: true,
    data: {
      items: items.map((item) => ({
        ...item,
        employeeName: names.get(item.userId) || item.userId,
        isOwn: item.userId === request.auth.userId,
      })),
      canDecide: role !== 'OWNER',
    },
    correlationId: request.correlationId || null,
  });
});

// POST /api/v1/approvals/staff-requests/leave/:leaveId/decide
const decideLeaveRequest = asyncHandler(async (request, response) => {
  const { organisationId, role, userId, assignedCafeIds } = request.auth;
  const leaveId = upper(request.params.leaveId);
  const decision = upper(request.body?.decision);
  const reason = String(request.body?.reason || '').trim().slice(0, 500);

  if (!['MASTER', 'CAFE_ADMIN'].includes(role)) {
    throw new ApiError(403, 'PERMISSION_DENIED', 'You cannot decide leave requests.');
  }
  if (!['APPROVED', 'REJECTED'].includes(decision)) {
    throw new ApiError(400, 'INVALID_DECISION', 'Decision must be APPROVED or REJECTED.');
  }
  if (decision === 'REJECTED' && !reason) {
    throw new ApiError(400, 'REASON_REQUIRED', 'Give a reason so the employee knows why.');
  }

  const leave = await LeaveRequest.findOne({ organisationId, leaveId });
  if (!leave) throw new ApiError(404, 'LEAVE_NOT_FOUND', 'Leave request not found.');
  if (role === 'CAFE_ADMIN' && !(assignedCafeIds || []).map(upper).includes(leave.cafeId)) {
    throw new ApiError(403, 'CAFE_ACCESS_DENIED', 'You do not have access to this café.');
  }

  await checkLeaveDecision({ leave, decision, actorUserId: userId });
  await applyLeaveDecision({ leave, decision, reason, actorUserId: userId });
  await Approval.updateMany(
    { organisationId, entityId: leaveId, status: 'PENDING' },
    { $set: { status: decision, decidedByUserId: userId, decisionReason: reason, decidedAt: new Date() } }
  );
  await recordRequestAudit({
    request,
    module: 'LEAVE',
    action: `LEAVE_${decision}`,
    entityType: 'LeaveRequest',
    entityId: leaveId,
    metadata: { employeeUserId: leave.userId, status: leave.status, reason },
  });

  return response.status(200).json({
    success: true,
    message: `Request ${decision.toLowerCase()}.`,
    data: { leave },
    correlationId: request.correlationId || null,
  });
});

module.exports = { listStaffRequests, decideLeaveRequest };
