'use strict';

const mongoose = require('mongoose');

/** An inspection done by the company, an outside auditor or a food safety officer. */
const QUALITY_AUDIT_TYPES = ['INTERNAL', 'THIRD_PARTY', 'FSSAI_INSPECTION', 'CUSTOMER', 'OTHER'];

const qualityAuditSchema = new mongoose.Schema(
  {
    auditId: { type: String, required: true, uppercase: true, trim: true },
    organisationId: { type: String, required: true, immutable: true, uppercase: true, trim: true },
    cafeId: { type: String, required: true, immutable: true, uppercase: true, trim: true },
    title: { type: String, required: true, trim: true, maxlength: 200 },
    auditType: { type: String, enum: QUALITY_AUDIT_TYPES, default: 'INTERNAL' },
    leadAuditor: { type: String, required: true, trim: true, maxlength: 120 },
    auditDate: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
    scorePercentage: { type: Number, min: 0, max: 100, default: null },
    findings: { type: String, trim: true, maxlength: 4000, default: '' },
    findingsCount: { type: Number, min: 0, default: 0 },
    recordedByUserId: { type: String, required: true, uppercase: true, trim: true },
  },
  { timestamps: true }
);

qualityAuditSchema.index({ organisationId: 1, auditId: 1 }, { unique: true });
qualityAuditSchema.index({ organisationId: 1, cafeId: 1, auditDate: -1 });

const QualityAudit = mongoose.models.QualityAudit || mongoose.model('QualityAudit', qualityAuditSchema);

module.exports = { QualityAudit, QUALITY_AUDIT_TYPES };
