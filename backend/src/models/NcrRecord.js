'use strict';

/**
 * ============================================================================
 * ZAMORIN CAFÉ ERP — NON-CONFORMANCE REPORT (NCR) MODEL
 * ============================================================================
 * Tracks non-conformance events originating from quality checklists,
 * temperature excursions, hygiene failures, or manual observations.
 * Links to CAPA records for corrective action tracking.
 */

const mongoose = require('mongoose');

const NCR_SOURCES = [
  'CHECKLIST_CRITICAL_FAIL',
  'TEMPERATURE_MONITORING',
  'TEMPERATURE_EXCURSION',
  'HYGIENE_FAILURE',
  'FOOD_SAFETY_INCIDENT',
  'SUPPLIER_QUALITY',
  'CUSTOMER_COMPLAINT',
  'INTERNAL_AUDIT',
  'MANUAL_OBSERVATION',
];

const NCR_SEVERITIES = ['LOW', 'MEDIUM', 'HIGH', 'MAJOR', 'CRITICAL'];

const NCR_STATUSES = ['OPEN', 'CONTAINED', 'INVESTIGATING', 'CLOSED', 'REJECTED'];

const ncrRecordSchema = new mongoose.Schema(
  {
    ncrId: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
      index: true,
    },
    organisationId: {
      type: String,
      required: true,
      immutable: true,
      trim: true,
      uppercase: true,
      index: true,
    },
    cafeId: {
      type: String,
      required: true,
      immutable: true,
      trim: true,
      uppercase: true,
      index: true,
    },
    source: {
      type: String,
      enum: NCR_SOURCES,
      required: true,
      default: 'MANUAL_OBSERVATION',
      index: true,
    },
    severity: {
      type: String,
      enum: NCR_SEVERITIES,
      required: true,
      default: 'MAJOR',
      index: true,
    },
    title: {
      type: String,
      required: true,
      trim: true,
    },
    description: {
      type: String,
      trim: true,
      default: '',
    },
    immediateAction: {
      type: String,
      trim: true,
      default: '',
    },
    status: {
      type: String,
      enum: NCR_STATUSES,
      default: 'OPEN',
      index: true,
    },
    reportedBy: {
      type: String,
      trim: true,
      uppercase: true,
    },
    reportedAt: {
      type: Date,
      default: Date.now,
    },
    capaId: {
      type: String,
      trim: true,
      uppercase: true,
      default: null,
    },
    checklistId: {
      type: String,
      trim: true,
      uppercase: true,
      default: null,
    },
    resolvedAt: {
      type: Date,
      default: null,
    },
    resolvedBy: {
      type: String,
      trim: true,
      uppercase: true,
      default: null,
    },
    resolutionNotes: {
      type: String,
      trim: true,
      default: '',
    },
    auditHistory: [
      {
        action: { type: String, required: true },
        performedBy: { type: String, required: true },
        performedAt: { type: Date, default: Date.now },
        previousStatus: { type: String },
        newStatus: { type: String },
        notes: { type: String, default: '' },
      },
    ],
  },
  { timestamps: true }
);

ncrRecordSchema.index({ organisationId: 1, ncrId: 1 }, { unique: true });
ncrRecordSchema.index({ organisationId: 1, cafeId: 1, status: 1 });
ncrRecordSchema.index({ organisationId: 1, severity: 1 });

const NcrRecord =
  mongoose.models.NcrRecord ||
  mongoose.model('NcrRecord', ncrRecordSchema);

module.exports = {
  NcrRecord,
  NCR_SOURCES,
  NCR_SEVERITIES,
  NCR_STATUSES,
};
