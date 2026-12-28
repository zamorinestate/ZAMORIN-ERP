'use strict';

/**
 * CUSTOM PAYMENT TYPE — MONGOOSE MODEL (F144)
 *
 * Organisation-level registry of custom supplier payment types/modes beyond
 * the standard set (Cash, Bank transfer, Cheque, UPI). Allows cafés to
 * record supplier payments using their own agreed-upon methods.
 */

const mongoose = require('mongoose');

const customPaymentTypeSchema = new mongoose.Schema(
  {
    organisationId: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
      index: true,
    },
    key: {
      type: String,
      required: true,
      trim: true,
      maxlength: 64,
      set: (v) => String(v).trim().toUpperCase().replace(/[^A-Z0-9_]/g, '_'),
    },
    label: {
      type: String,
      required: true,
      trim: true,
      maxlength: 80,
    },
    description: {
      type: String,
      trim: true,
      maxlength: 200,
      default: '',
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    sortOrder: {
      type: Number,
      default: 0,
    },
    createdBy: {
      type: String,
      trim: true,
      uppercase: true,
    },
    updatedBy: {
      type: String,
      trim: true,
      uppercase: true,
    },
  },
  { timestamps: true }
);

customPaymentTypeSchema.index({ organisationId: 1, key: 1 }, { unique: true });

const CustomPaymentType =
  mongoose.models.CustomPaymentType ||
  mongoose.model('CustomPaymentType', customPaymentTypeSchema);

module.exports = { CustomPaymentType };
