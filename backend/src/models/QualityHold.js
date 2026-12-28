'use strict';

/**
 * ============================================================================
 * ZAMORIN CAFÉ ERP — QUALITY HOLD / QUARANTINE MODEL
 * ============================================================================
 * Tracks inventory lots or items placed on quality quarantine due to
 * temperature deviation, failed inspection, contamination risk, etc.
 * Enforces audit trail for hold placement, release, and disposal.
 */

const mongoose = require('mongoose');

const QUALITY_HOLD_STATUSES = ['ON_HOLD', 'RELEASED', 'DISPOSED'];

const QUALITY_HOLD_REASONS = [
  'TEMPERATURE_DEVIATION',
  'FAILED_INSPECTION',
  'CONTAMINATION_RISK',
  'EXPIRED_OR_EXPIRY_NEAR',
  'SUPPLIER_NONCONFORMANCE',
  'ALLERGEN_CROSS_CONTACT',
  'FOREIGN_MATERIAL',
  'INSPECTION_PENDING',
  'OTHER',
];

const qualityHoldSchema = new mongoose.Schema(
  {
    holdId: {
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
    lotNumber: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
    },
    itemSku: {
      type: String,
      trim: true,
      uppercase: true,
      default: 'SKU-GEN',
    },
    itemName: {
      type: String,
      required: true,
      trim: true,
    },
    quantityHeld: {
      type: Number,
      required: true,
      min: 0,
      default: 1,
    },
    unit: {
      type: String,
      trim: true,
      default: 'kg',
      uppercase: true,
    },
    reason: {
      type: String,
      enum: QUALITY_HOLD_REASONS,
      default: 'INSPECTION_PENDING',
    },
    description: {
      type: String,
      trim: true,
      default: '',
    },
    status: {
      type: String,
      enum: QUALITY_HOLD_STATUSES,
      default: 'ON_HOLD',
      index: true,
    },
    placedBy: {
      type: String,
      trim: true,
      uppercase: true,
    },
    placedAt: {
      type: Date,
      default: Date.now,
    },
    disposition: {
      type: String,
      enum: ['RELEASE', 'DISPOSE', 'REWORK', 'RETURN_TO_SUPPLIER'],
      trim: true,
      uppercase: true,
      default: null,
    },
    dispositionNotes: {
      type: String,
      trim: true,
      default: '',
    },
    releasedBy: {
      type: String,
      trim: true,
      uppercase: true,
      default: null,
    },
    releasedAt: {
      type: Date,
      default: null,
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

qualityHoldSchema.index({ organisationId: 1, holdId: 1 }, { unique: true });
qualityHoldSchema.index({ organisationId: 1, cafeId: 1, status: 1 });
qualityHoldSchema.index({ organisationId: 1, lotNumber: 1 });

const QualityHold =
  mongoose.models.QualityHold ||
  mongoose.model('QualityHold', qualityHoldSchema);

module.exports = {
  QualityHold,
  QUALITY_HOLD_STATUSES,
  QUALITY_HOLD_REASONS,
};
