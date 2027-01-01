'use strict';

/**
 * PROCUREMENT ROUTES
 * Mounted at: /api/v1/procurement (registered in routes/index.js)
 */

const express = require('express');
const multer = require('multer');
const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
const { authenticate, requireStepUpAuthentication } = require('../middleware/authenticate');
const { authorize } = require('../middleware/authorize');
const { attachDeviceContext } = require('../middleware/deviceContext');
const { DEFAULT_DOCUMENT_MAX_BYTES } = require('../services/documentAttachmentService');
const {
  listOrders,
  getOrder,
  createOrder,
  editOrder,
  verifyDeliveryAndSubmitBill,
  masterApproveOrderAndBill,
  downloadOrderReceiptBill,
  submitOrder,
  approveOrder,
  orderSent,
  receiveOrder,
  cancelOrder,
  getProcurementOverview,
  getCatalogue,
  listPurchaseRequisitions,
  createPurchaseRequisition,
  convertRequisitionToPo,
  listAsns,
  getAsn,
  createAsn,
  updateAsnStatus,
  cancelAsn,
  listGoodsReceipts,
  createGoodsReceipt,
  getMatchingSummary,
  getProcurementIntegrity,
  getOrderDocuments,
  attachOrderDocument,
  previewOrderDocument,
  downloadOrderDocument,
  replaceOrderDocumentVersion,
  archiveOrderDocument,
  getPoDocumentMatchingStatus,
  getSupplierContextualIntelligence,
  vendorConfirmOrder,
  backorderLine,
  vendorUnavailableLine,
  closeShortLine,
  cancelLine,
  proposeSubstitution,
  decideSubstitution,
  sourceElsewhere,
  getVendorFulfillmentAnalytics,
  sendToAccounts,
  createOrdersFromRecommendations,
  approveAndSendOrder,
  editOrderRevision,
  recordVendorAcknowledgement,
  deferRecommendation,
  rejectRecommendation,
  requestSupplierAlternative,
  escalateOrder,
  distributeLandedCharges,
  evaluateOrderApprovalTier,
  checkItemPriceVariance,
  performOrderThreeWayMatch,
  runProcurementDispatchWorker,
  reconcileDispatchJob,
  exportSupplierMatrixHandler,
  importSupplierMatrixHandler,
  // Custom Payment Types (F144)
  listCustomPaymentTypes,
  createCustomPaymentType,
  updateCustomPaymentType,
  deleteCustomPaymentType,
  // Cross-Outlet Fallback Supplier (F145)
  listFallbackSuppliers,
  createFallbackSupplier,
  updateFallbackSupplier,
  deleteFallbackSupplier,
} = require('../controllers/procurementController');

const sourcing = require('../controllers/procurementSourcingController');

const UPLOAD_STAGING_DIR = path.join(os.tmpdir(), 'zamorin_procurement_staging');

const diskStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    try {
      fs.mkdirSync(UPLOAD_STAGING_DIR, { recursive: true });
      cb(null, UPLOAD_STAGING_DIR);
    } catch (err) {
      cb(err);
    }
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = `stg-${Date.now()}-${crypto.randomBytes(8).toString('hex')}.tmp`;
    cb(null, uniqueSuffix);
  },
});

const upload = multer({
  storage: diskStorage,
  limits: {
    fileSize: DEFAULT_DOCUMENT_MAX_BYTES,
    files: 1,
  },
});

const router = express.Router();

router.use(authenticate);
router.use(attachDeviceContext);

// Overview & Integrity
router.get(
  '/overview',
  authorize('PROCUREMENT_READ', { allowedRoles: ['MASTER', 'OWNER', 'CAFE_ADMIN'] }),
  getProcurementOverview
);

router.get(
  '/integrity',
  authorize('PROCUREMENT_READ', { allowedRoles: ['MASTER', 'OWNER'] }),
  getProcurementIntegrity
);

// Stage 05 Contextual: Supplier Intelligence in Procurement Workspace
router.get(
  '/suppliers/:vendorId/intelligence',
  authorize('PROCUREMENT_READ', { allowedRoles: ['MASTER', 'OWNER', 'CAFE_ADMIN'] }),
  getSupplierContextualIntelligence
);

// Catalogue / Guided Buying
router.get(
  '/catalogue',
  authorize('PROCUREMENT_READ', { allowedRoles: ['MASTER', 'OWNER', 'CAFE_ADMIN'] }),
  getCatalogue
);

// Requisitions / PRQs
router.get(
  '/requisitions',
  authorize('PROCUREMENT_READ', { allowedRoles: ['MASTER', 'OWNER', 'CAFE_ADMIN'] }),
  listPurchaseRequisitions
);

router.post(
  '/requisitions',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  createPurchaseRequisition
);

router.post(
  '/requisitions/:requisitionId/convert-to-po',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  convertRequisitionToPo
);

// Advance Shipping Notices (ASN)
router.get(
  '/asns',
  authorize('PROCUREMENT_READ', { allowedRoles: ['MASTER', 'OWNER', 'CAFE_ADMIN'] }),
  listAsns
);

router.get(
  '/asns/:asnNumber',
  authorize('PROCUREMENT_READ', { allowedRoles: ['MASTER', 'OWNER', 'CAFE_ADMIN'] }),
  getAsn
);

router.post(
  '/asns',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  createAsn
);

router.post(
  '/asns/:asnNumber/status',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  updateAsnStatus
);

router.post(
  '/asns/:asnNumber/cancel',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'OWNER', 'CAFE_ADMIN'] }),
  cancelAsn
);

// Purchase request decisions, price requests, standing agreements and returns to suppliers
const READ = authorize('PROCUREMENT_READ', { allowedRoles: ['MASTER', 'OWNER', 'CAFE_ADMIN'] });
const WRITE = authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] });
const MASTER_ONLY = authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER'] });

router.post('/requisitions/:requisitionId/decision', MASTER_ONLY, sourcing.decideRequisition);
router.get('/rfqs', READ, sourcing.listRfqs);
router.post('/rfqs', WRITE, sourcing.createRfq);
router.post('/rfqs/:rfqId/quotes', WRITE, sourcing.recordRfqQuote);
router.post('/rfqs/:rfqId/close', WRITE, sourcing.closeRfq);
router.get('/agreements', READ, sourcing.listAgreements);
router.post('/agreements', MASTER_ONLY, sourcing.createAgreement);
router.post('/agreements/:agreementId/end', MASTER_ONLY, sourcing.endAgreement);
router.get('/returns', READ, sourcing.listReturns);
router.post('/returns', WRITE, sourcing.createReturn);
router.get('/returns/:returnId/bills', MASTER_ONLY, sourcing.listReturnBills);
router.post('/returns/:returnId/settle', MASTER_ONLY, sourcing.settleReturn);

// Goods Receipts & GRNs
router.get(
  '/grns',
  authorize('PROCUREMENT_READ', { allowedRoles: ['MASTER', 'OWNER', 'CAFE_ADMIN'] }),
  listGoodsReceipts
);

router.post(
  '/grns',
  authorize('PROCUREMENT_RECEIVE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  createGoodsReceipt
);

// Invoices & 3-Way Matching
router.get(
  '/matching',
  authorize('PROCUREMENT_READ', { allowedRoles: ['MASTER', 'OWNER', 'CAFE_ADMIN'] }),
  getMatchingSummary
);

// Orders Reads: MASTER, OWNER, CAFE_ADMIN
router.get(
  '/orders',
  authorize('PROCUREMENT_READ', { allowedRoles: ['MASTER', 'OWNER', 'CAFE_ADMIN'] }),
  listOrders
);

router.get(
  '/orders/:purchaseOrderId',
  authorize('PROCUREMENT_READ', { allowedRoles: ['MASTER', 'OWNER', 'CAFE_ADMIN'] }),
  getOrder
);

// PO Document Attachments Pipeline
router.get(
  '/orders/:purchaseOrderId/documents',
  authorize('PROCUREMENT_READ', { allowedRoles: ['MASTER', 'OWNER', 'CAFE_ADMIN'] }),
  getOrderDocuments
);

router.post(
  '/orders/:purchaseOrderId/documents',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  upload.single('file'),
  attachOrderDocument
);

router.get(
  '/orders/:purchaseOrderId/documents/:documentId/preview',
  authorize('PROCUREMENT_READ', { allowedRoles: ['MASTER', 'OWNER', 'CAFE_ADMIN'] }),
  previewOrderDocument
);

router.get(
  '/orders/:purchaseOrderId/documents/:documentId/download',
  authorize('PROCUREMENT_READ', { allowedRoles: ['MASTER', 'OWNER', 'CAFE_ADMIN'] }),
  downloadOrderDocument
);

router.post(
  '/orders/:purchaseOrderId/documents/:documentId/replace-version',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  upload.single('file'),
  replaceOrderDocumentVersion
);

router.delete(
  '/orders/:purchaseOrderId/documents/:documentId',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  archiveOrderDocument
);

router.get(
  '/orders/:purchaseOrderId/matching-status',
  authorize('PROCUREMENT_READ', { allowedRoles: ['MASTER', 'OWNER', 'CAFE_ADMIN'] }),
  getPoDocumentMatchingStatus
);

// P26 Landed Cost Distribution (F147-F149)
router.post(
  '/orders/:purchaseOrderId/landed-cost/distribute',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  distributeLandedCharges
);

// P26 Multi-Tier Approval Level Evaluation (F046-F055)
router.get(
  '/orders/:purchaseOrderId/approval-tier',
  authorize('PROCUREMENT_READ', { allowedRoles: ['MASTER', 'OWNER', 'CAFE_ADMIN'] }),
  evaluateOrderApprovalTier
);

// P26 Real-Time Supplier Price Variance Pre-Check (F154-F155)
router.post(
  '/price-variance/check',
  authorize('PROCUREMENT_READ', { allowedRoles: ['MASTER', 'OWNER', 'CAFE_ADMIN'] }),
  checkItemPriceVariance
);

// P26 Three-Way Match Tolerance Evaluation (A047-A052)
router.post(
  '/orders/:purchaseOrderId/three-way-match',
  authorize('PROCUREMENT_READ', { allowedRoles: ['MASTER', 'OWNER', 'CAFE_ADMIN'] }),
  performOrderThreeWayMatch
);

// P07 Recommendations Conversion
router.post(
  '/orders/from-recommendations',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  createOrdersFromRecommendations
);

// P07 Approve and Send (Atomic Approval & Dispatch Queueing)
router.post(
  '/orders/:purchaseOrderId/approve-and-send',
  authorize('PROCUREMENT_APPROVE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  requireStepUpAuthentication,
  approveAndSendOrder
);

// P07 Immutable PO Revision Editing
router.post(
  '/orders/:purchaseOrderId/revisions',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  editOrderRevision
);

// P07 Vendor Commercial Acknowledgement (Isolated from Physical GRN & AP)
router.post(
  '/orders/:purchaseOrderId/vendor-acknowledgement',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  recordVendorAcknowledgement
);

// P07 Escalation to Primary Master
router.post(
  '/orders/:purchaseOrderId/escalate',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  escalateOrder
);

// P07 Recommendation Actions: Defer, Reject, Request Alternative
router.post(
  '/recommendations/:recommendationId/defer',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  deferRecommendation
);

router.post(
  '/recommendations/:recommendationId/reject',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  rejectRecommendation
);

router.post(
  '/recommendations/:recommendationId/request-alternative',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  requestSupplierAlternative
);

// P07 Dispatch Worker & Reconciliation
router.post(
  '/dispatch-worker/run',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER'] }),
  requireStepUpAuthentication,
  runProcurementDispatchWorker
);

router.post(
  '/dispatch-jobs/:dispatchJobId/reconcile',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  requireStepUpAuthentication,
  reconcileDispatchJob
);

// Writes: MASTER, CAFE_ADMIN
router.post(
  '/orders',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  createOrder
);

router.put(
  '/orders/:purchaseOrderId/edit',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  editOrder
);

router.post(
  '/orders/:purchaseOrderId/edit',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  editOrder
);

router.post(
  '/orders/:purchaseOrderId/submit',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  submitOrder
);

router.post(
  '/orders/:purchaseOrderId/approve',
  authorize('PROCUREMENT_APPROVE', { allowedRoles: ['MASTER'] }),
  requireStepUpAuthentication,
  approveOrder
);

router.post(
  '/orders/:purchaseOrderId/master-approve',
  authorize('PROCUREMENT_APPROVE', { allowedRoles: ['MASTER', 'OWNER'] }),
  requireStepUpAuthentication,
  masterApproveOrderAndBill
);

router.post(
  '/orders/:purchaseOrderId/order',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  orderSent
);

router.post(
  '/orders/:purchaseOrderId/receive',
  authorize('PROCUREMENT_RECEIVE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  receiveOrder
);

router.post(
  '/orders/:purchaseOrderId/verify-delivery',
  authorize('PROCUREMENT_RECEIVE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  requireStepUpAuthentication,
  upload.single('file'),
  verifyDeliveryAndSubmitBill
);

router.get(
  '/orders/:purchaseOrderId/receipt-bill',
  authorize('PROCUREMENT_READ', { allowedRoles: ['MASTER', 'OWNER', 'CAFE_ADMIN'] }),
  downloadOrderReceiptBill
);

router.get(
  '/orders/:purchaseOrderId/receipt-bill/:attachmentId',
  authorize('PROCUREMENT_READ', { allowedRoles: ['MASTER', 'OWNER', 'CAFE_ADMIN'] }),
  downloadOrderReceiptBill
);

router.post(
  '/orders/:purchaseOrderId/cancel',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'OWNER', 'CAFE_ADMIN'] }),
  cancelOrder
);

// ── REC-17 Vendor Shortage, Backorder, Substitution & Sourcing Endpoints ──
router.post(
  '/orders/:purchaseOrderId/vendor-confirm',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  vendorConfirmOrder
);

router.post(
  '/orders/:purchaseOrderId/lines/:lineId/backorder',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  backorderLine
);

router.post(
  '/orders/:purchaseOrderId/lines/:lineId/vendor-unavailable',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  vendorUnavailableLine
);

router.post(
  '/orders/:purchaseOrderId/lines/:lineId/close-short',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  closeShortLine
);

router.post(
  '/orders/:purchaseOrderId/lines/:lineId/cancel-line',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  cancelLine
);

router.post(
  '/orders/:purchaseOrderId/lines/:lineId/substitute/propose',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  proposeSubstitution
);

router.post(
  '/orders/:purchaseOrderId/lines/:lineId/substitute/decide',
  authorize('PROCUREMENT_APPROVE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  requireStepUpAuthentication,
  decideSubstitution
);

router.post(
  '/orders/:purchaseOrderId/lines/:lineId/source-elsewhere',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  sourceElsewhere
);

router.get(
  '/suppliers/:vendorId/fulfillment-metrics',
  authorize('PROCUREMENT_READ', { allowedRoles: ['MASTER', 'OWNER', 'CAFE_ADMIN'] }),
  getVendorFulfillmentAnalytics
);

router.post(
  '/orders/:purchaseOrderId/send-to-accounts',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  sendToAccounts
);

// Benchmark A093–A095: Excel Supplier-to-Material Mapping Matrix
router.get(
  '/supplier-matrix/export',
  authorize('PROCUREMENT_READ', { allowedRoles: ['MASTER', 'OWNER', 'CAFE_ADMIN'] }),
  exportSupplierMatrixHandler
);

router.post(
  '/supplier-matrix/import',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  importSupplierMatrixHandler
);

  // ── Custom Payment Types (F144) ─────────────────────────────────────────────
router.get(
  '/payment-types',
  authorize('PROCUREMENT_READ', { allowedRoles: ['MASTER', 'OWNER', 'CAFE_ADMIN'] }),
  listCustomPaymentTypes
);
router.post(
  '/payment-types',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'OWNER'] }),
  createCustomPaymentType
);
router.patch(
  '/payment-types/:typeId',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'OWNER'] }),
  updateCustomPaymentType
);
router.delete(
  '/payment-types/:typeId',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'OWNER'] }),
  deleteCustomPaymentType
);

// ── Cross-Outlet Fallback Supplier (F145) ─────────────────────────────────────
router.get(
  '/fallback-suppliers',
  authorize('PROCUREMENT_READ', { allowedRoles: ['MASTER', 'OWNER', 'CAFE_ADMIN'] }),
  listFallbackSuppliers
);
router.post(
  '/fallback-suppliers',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'OWNER'] }),
  createFallbackSupplier
);
router.patch(
  '/fallback-suppliers/:fallbackId',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'OWNER'] }),
  updateFallbackSupplier
);
router.delete(
  '/fallback-suppliers/:fallbackId',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'OWNER'] }),
  deleteFallbackSupplier
);

// ── ZAMORIN AI INVOICE INTELLIGENCE (PHASE 26) ───────────────────────────────
const invoiceIntelligenceRoutes = require('./invoiceIntelligenceRoutes');
router.use('/', invoiceIntelligenceRoutes);

module.exports = router;

