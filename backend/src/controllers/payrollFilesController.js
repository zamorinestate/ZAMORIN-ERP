'use strict';

const { Payslip } = require('../models/Payslip');
const { PayrollRun } = require('../models/PayrollRun');
const { User } = require('../models/User');
const { ApiError } = require('../utils/ApiError');
const { asyncHandler } = require('../utils/asyncHandler');
const { recordRequestAudit } = require('../services/auditService');
const files = require('../services/payrollFilesService');

// Full account numbers and government ids: Primary Master only.
function requirePrimaryMaster(request) {
  if (request.auth.role !== 'MASTER' || request.auth.isPrimaryMaster !== true) {
    throw new ApiError(403, 'PRIMARY_MASTER_AUTHORITY_REQUIRED', 'Only the Primary Master can open employee pay details and payroll files.');
  }
}

const id = (value) => String(value || '').trim().toUpperCase();

const listPayDetailEmployees = asyncHandler(async (request, response) => {
  requirePrimaryMaster(request);
  const { organisationId } = request.auth;
  const users = await User.find({ organisationId, role: { $ne: 'VENDOR' } })
    .select('userId name').sort({ name: 1 }).limit(2000).lean();
  const details = await files.loadPayDetails(organisationId, users.map((u) => u.userId));
  response.json({
    success: true,
    data: {
      employees: users.map((u) => {
        const own = details.get(u.userId);
        return { employeeUserId: u.userId, name: u.name, bankReady: own.paymentMethod !== 'BANK' || files.missingBankFields(own).length === 0 };
      }),
    },
  });
});

const readPayDetails = asyncHandler(async (request, response) => {
  requirePrimaryMaster(request);
  const details = await files.getPayDetails({ organisationId: request.auth.organisationId, employeeUserId: id(request.params.employeeUserId) });
  response.json({ success: true, data: { details } });
});

const savePayDetails = asyncHandler(async (request, response) => {
  requirePrimaryMaster(request);
  const employeeUserId = id(request.params.employeeUserId);
  const { details, changed } = await files.updatePayDetails({
    organisationId: request.auth.organisationId, employeeUserId, input: request.body || {},
  });
  // The field names only: the numbers never go into the history.
  await recordRequestAudit({
    request, module: 'PAYROLL', action: 'UPDATE_PAY_DETAILS', entityType: 'USER', entityId: employeeUserId,
    riskClassification: 'CRITICAL', metadata: { changed },
  });
  response.json({ success: true, message: 'Pay details saved.', data: { details } });
});

const exportPayrollFile = asyncHandler(async (request, response) => {
  requirePrimaryMaster(request);
  const { organisationId } = request.auth;
  const payrollRunId = id(request.params.payrollRunId);
  const kind = String(request.params.kind || '').toLowerCase();
  const build = {
    epf: files.buildEpfFile, esi: files.buildEsiFile, journal: files.buildJournalFile, history: files.buildHistoryFile,
  }[kind];
  if (!build) throw new ApiError(404, 'PAYROLL_FILE_UNKNOWN', 'This payroll file does not exist.');
  const run = await PayrollRun.findOne({ organisationId, payrollRunId }).lean();
  if (!run) throw new ApiError(404, 'PAYROLL_RUN_NOT_FOUND', 'Payroll run not found.');
  if (kind !== 'history' && !['APPROVED', 'ISSUED', 'PAID'].includes(run.status)) {
    throw new ApiError(409, 'PAYROLL_RUN_NOT_APPROVED', 'Approve this payroll run before you make files from it.');
  }
  const payslips = await Payslip.find({ organisationId, payrollRunId }).sort({ employeeUserId: 1 }).lean();
  const details = await files.loadPayDetails(organisationId, payslips.map((p) => p.employeeUserId));
  const file = await build({ organisationId, run, payslips, details });
  await recordRequestAudit({
    request, module: 'PAYROLL', action: `EXPORT_PAYROLL_${kind.toUpperCase()}`, entityType: 'PAYROLL_RUN', entityId: payrollRunId,
    cafeId: run.cafeId, riskClassification: 'HIGH', metadata: { count: file.count, problems: file.problems.length },
  });
  response.json({ success: true, data: file });
});

module.exports = { listPayDetailEmployees, readPayDetails, savePayDetails, exportPayrollFile };
