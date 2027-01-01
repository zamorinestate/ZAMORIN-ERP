'use strict';

/** Price requests to suppliers, standing supply agreements, and goods sent back to a supplier. */
const mongoose = require('mongoose');

const code = { type: String, required: true, uppercase: true, trim: true };
const day = { type: String, match: /^\d{4}-\d{2}-\d{2}$/ };
const paisa = { type: Number, min: 0, default: 0 };
const isWhole = { validator: Number.isInteger, message: 'Money is stored in whole paisa.' };

const rfqSchema = new mongoose.Schema(
  {
    organisationId: { ...code, immutable: true },
    rfqId: { ...code, immutable: true },
    cafeId: { ...code, immutable: true },
    title: { type: String, required: true, trim: true, maxlength: 200 },
    deadline: { ...day, required: true },
    items: [{
      _id: false,
      itemId: code,
      itemName: { type: String, trim: true },
      unit: { type: String, trim: true },
      quantity: { type: Number, required: true, min: 0.001 },
    }],
    vendors: [{ _id: false, vendorId: code, vendorName: { type: String, trim: true } }],
    quotes: [{
      _id: false,
      vendorId: code,
      prices: [{ _id: false, itemId: code, unitPricePaisa: { ...paisa, validate: isWhole } }],
      totalPaisa: paisa,
      notes: { type: String, trim: true, maxlength: 1000, default: '' },
      recordedByUserId: code,
      recordedAt: { type: Date, default: Date.now },
    }],
    status: { type: String, enum: ['OPEN', 'AWARDED', 'CANCELLED'], default: 'OPEN' },
    awardedVendorId: { type: String, uppercase: true, trim: true, default: null },
    createdByUserId: code,
  },
  { timestamps: true }
);
rfqSchema.index({ organisationId: 1, rfqId: 1 }, { unique: true });
rfqSchema.index({ organisationId: 1, cafeId: 1, createdAt: -1 });

const agreementSchema = new mongoose.Schema(
  {
    organisationId: { ...code, immutable: true },
    agreementId: { ...code, immutable: true },
    vendorId: { ...code, immutable: true },
    vendorName: { type: String, trim: true },
    title: { type: String, required: true, trim: true, maxlength: 200 },
    validFrom: { ...day, required: true },
    validTo: { ...day, required: true },
    limitPaisa: { ...paisa, required: true, min: 1, validate: isWhole },
    notes: { type: String, trim: true, maxlength: 2000, default: '' },
    status: { type: String, enum: ['ACTIVE', 'ENDED'], default: 'ACTIVE' },
    createdByUserId: code,
  },
  { timestamps: true }
);
agreementSchema.index({ organisationId: 1, agreementId: 1 }, { unique: true });
agreementSchema.index({ organisationId: 1, createdAt: -1 });

const vendorReturnSchema = new mongoose.Schema(
  {
    organisationId: { ...code, immutable: true },
    returnId: { ...code, immutable: true },
    cafeId: { ...code, immutable: true },
    vendorId: code,
    vendorName: { type: String, trim: true },
    lotId: code,
    itemId: code,
    itemName: { type: String, trim: true },
    quantity: { type: Number, required: true, min: 0 },
    unit: { type: String, trim: true },
    purchaseOrderId: { type: String, uppercase: true, trim: true, default: '' },
    reason: { type: String, required: true, trim: true, maxlength: 500 },
    valuePaisa: { ...paisa, validate: isWhole },
    creditPaisa: { type: Number, min: 0, default: null },
    status: { type: String, enum: ['CREDIT_EXPECTED', 'CREDIT_RECEIVED', 'NO_CREDIT'], default: 'CREDIT_EXPECTED' },
    creditNoteNumber: { type: String, trim: true, default: '' },
    settledAt: { type: Date, default: null },
    settledByUserId: { type: String, uppercase: true, trim: true, default: null },
    createdByUserId: code,
  },
  { timestamps: true }
);
vendorReturnSchema.index({ organisationId: 1, returnId: 1 }, { unique: true });
vendorReturnSchema.index({ organisationId: 1, cafeId: 1, createdAt: -1 });

const model = (name, schema) => mongoose.models[name] || mongoose.model(name, schema);

module.exports = {
  SupplierRfq: model('SupplierRfq', rfqSchema),
  SupplierAgreement: model('SupplierAgreement', agreementSchema),
  VendorReturn: model('VendorReturn', vendorReturnSchema),
};
