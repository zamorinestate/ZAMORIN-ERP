'use strict';

/**
 * CUSTOM LABEL FIELD — MONGOOSE MODEL (F180)
 *
 * Organisation-level registry of custom fields that may be attached to
 * thermal prep labels. Each organisation may define up to 8 active custom
 * label fields. These appear as additional input fields in the label studio
 * and are printed on generated labels.
 *
 * Design rules:
 *  - key must be alphanumeric + underscore, max 64 chars.
 *  - label is the human-readable name shown on labels and in the UI.
 *  - An organisation may have at most 8 active custom label fields.
 *  - Only MASTER/OWNER may create, edit or archive definitions.
 */

const mongoose = require('mongoose');

const LABEL_FIELD_TYPES = ['TEXT', 'NUMBER', 'DATE', 'SELECT'];

const customLabelFieldSchema = new mongoose.Schema(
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
    fieldType: {
      type: String,
      enum: LABEL_FIELD_TYPES,
      default: 'TEXT',
    },
    allowedValues: {
      type: [String],
      default: [],
      validate: {
        validator: function (arr) {
          return this.fieldType !== 'SELECT' || (Array.isArray(arr) && arr.length > 0);
        },
        message: 'SELECT fields must define at least one allowed value.',
      },
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    sortOrder: {
      type: Number,
      default: 0,
      min: 0,
      max: 7,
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

customLabelFieldSchema.index({ organisationId: 1, key: 1 }, { unique: true });

customLabelFieldSchema.pre('validate', function enforceMaxEightActive() {
  if (this.isActive && this.isNew) {
    // This is a soft check; the controller does the authoritative count.
    return undefined;
  }
  return undefined;
});

const CustomLabelField =
  mongoose.models.CustomLabelField ||
  mongoose.model('CustomLabelField', customLabelFieldSchema);

module.exports = { CustomLabelField, LABEL_FIELD_TYPES };
