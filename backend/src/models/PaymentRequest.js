'use strict';

const mongoose = require('mongoose');

/**
 * One request for a customer to pay online. The id is the document's _id, so it
 * is unique without a separate index. billId is set once, when a bill uses the payment.
 */
const paymentRequestSchema = new mongoose.Schema(
  {
    _id: { type: String },
    organisationId: { type: String, required: true, uppercase: true, trim: true },
    cafeId: { type: String, required: true, uppercase: true, trim: true },
    amountPaisa: { type: Number, required: true, min: 100 },
    kind: { type: String, enum: ['UPI_QR', 'LINK'], required: true },
    gatewayId: { type: String, required: true },
    payUrl: { type: String, default: null },
    imageUrl: { type: String, default: null },
    status: { type: String, enum: ['WAITING', 'PAID', 'CLOSED'], default: 'WAITING' },
    paymentId: { type: String, default: null },
    paymentMethod: { type: String, default: null },
    paidAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true },
    createdBy: { type: String, default: null },
    billId: { type: String, default: null },
    claimKey: { type: String, default: null },
  },
  { timestamps: true, collection: 'payment_requests' }
);

paymentRequestSchema.index({ organisationId: 1, cafeId: 1, billId: 1, createdAt: -1 });

const PaymentRequest =
  mongoose.models.PaymentRequest || mongoose.model('PaymentRequest', paymentRequestSchema);

module.exports = { PaymentRequest };
