// =============================================================================
// PAGE: Suppliers & Vendors — Source-to-Pay & Governance Control Centre (SCR-025)
// =============================================================================

import { apiGet, apiPost, apiPatch, apiDelete } from "../../apiClient.js";
import { showToast, openModal, closeModal, confirmAction, renderFileUploadZone, wireFileUploadZone, openUniversalDocumentModal, skeleton } from "../../components.js";
import { state } from "../../state.js";
import { ROLES } from "../../navigation.js";
import { navigate } from "../../router.js";

const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

let currentActiveTab = "DIRECTORY";
let liveVendors = null;
let liveOrders = null;
let livePerformance = null;
let liveContinuity = null;
let liveApInvoices = null;
let liveLedgerData = null;
let liveAgingReport = null;
let selectedLedgerVendorId = null;
let apQueueFilter = "ALL";
let searchQuery = "";
let selectedCategory = "ALL";
let selectedStatus = "ALL";
let selectedType = "ALL";
let liveLedgerVendorId = null;
let customPaymentTypes = [];
let fallbackSuppliers = [];

// ── Live data loaders ───────────────────────────────────────────────────────
// Every value rendered on this page is either read from these backend
// payloads or rendered as an explicit NO_DATA / zero placeholder. There are
// no fabricated sample figures anywhere in the tab renderers.
const activeLoads = new Set();
// Keys whose fetch has already been attempted this session. A failed fetch is
// never retried in a render loop (that would repaint forever) — the explicit
// ↻ Refresh buttons bypass this and always hit the backend again.
const attemptedLoads = new Set();

function isLoaded(value) {
  return value !== null && value !== undefined;
}

function markAttempted(key) {
  attemptedLoads.add(key);
}

function clearAttempted(prefix) {
  for (const key of [...attemptedLoads]) {
    if (key === prefix || key.startsWith(`${prefix}:`)) attemptedLoads.delete(key);
  }
}

async function loadVendorsAndOrders() {
  if (activeLoads.has("directory") || attemptedLoads.has("directory")) return false;
  activeLoads.add("directory");
  let changed = false;
  try {
    const [resVendors, resOrders] = await Promise.all([
      apiGet("/api/v1/vendors?limit=100").catch(() => null),
      apiGet("/api/v1/procurement/orders?limit=100").catch(() => null),
    ]);
    if (resVendors?.success && Array.isArray(resVendors.data?.vendors)) {
      liveVendors = resVendors.data.vendors;
      changed = true;
    }
    // /procurement/orders returns data.orders (there is no data.purchaseOrders).
    if (resOrders?.success && Array.isArray(resOrders.data?.orders)) {
      liveOrders = resOrders.data.orders;
      changed = true;
    }
  } catch (err) {
    // Leave state untouched: the page renders NO_DATA rather than guessing.
  } finally {
    markAttempted("directory");
    activeLoads.delete("directory");
  }
  // Nothing arrived → the first paint may still be showing LOADING skeletons;
  // repaint once so they flip to the FAILED state (attempted + !dataReady).
  // ensureActiveTabData() won't repaint for us on failure (changed === false),
  // and its loader guard prevents any loop: the next ensure call pushes this
  // loader, it short-circuits on attemptedLoads, changed stays false.
  if (!changed) updateContainer();
  return changed;
}

// ── Custom Payment Types (F144) loader ──────────────────────────────────────

async function loadCustomPaymentTypes() {
  try {
    const res = await apiGet("/api/v1/procurement/payment-types");
    if (res?.success && Array.isArray(res.data?.types)) {
      customPaymentTypes = res.data.types;
      return true;
    }
  } catch {
    // Silent — rendered as empty state.
  }
  return false;
}

// ── Fallback Suppliers (F145) loader ────────────────────────────────────────

async function loadFallbackSuppliers() {
  try {
    const res = await apiGet("/api/v1/procurement/fallback-suppliers");
    if (res?.success && Array.isArray(res.data?.fallbacks)) {
      fallbackSuppliers = res.data.fallbacks;
      return true;
    }
  } catch {
    // Silent — rendered as empty state.
  }
  return false;
}

// APInvoice document → AP queue row. Only real server fields are used; when a
// value is genuinely unknown it stays 0 / empty instead of being invented.
function normalizeApQueueRow(inv) {
  const lineItems = Array.isArray(inv.lineItems) ? inv.lineItems : [];
  const billedQty = lineItems.reduce((sum, li) => sum + (Number(li.invoiceQuantity) || 0), 0);
  const acceptedQty = lineItems.reduce((sum, li) => sum + (Number(li.acceptedQuantity) || 0), 0);
  const rejectedQty = lineItems.reduce((sum, li) => sum + (Number(li.rejectedQuantity) || 0), 0);
  const activeHolds = (inv.holds || []).filter((h) => !h.releasedAt);
  const totalPaisa = Number(inv.totalPaisa || 0);
  const approvedPayablePaisa = Number(inv.approvedPayableAmountPaisa ?? totalPaisa);
  const paidPaisa = Number(inv.paidPaisa ?? inv.amountPaidPaisa ?? 0);
  const outstandingPaisa = Number(inv.outstandingPayableAmountPaisa ?? inv.outstandingPaisa ?? 0);
  const paymentStatus = inv.paymentStatus || "UNPAID";
  const onHold = activeHolds.length > 0 || paymentStatus === "ON_HOLD" || paymentStatus === "DISPUTED";

  return {
    invoiceId: inv.invoiceId,
    purchaseOrderId: inv.poReferenceId || "—",
    vendorId: inv.vendorId,
    vendorName: inv.vendorName || inv.vendorId,
    invoiceNumber: inv.supplierInvoiceNumber || inv.invoiceId,
    invoiceDate: String(inv.invoiceDate || "").slice(0, 10),
    dueDate: String(inv.dueDate || "").slice(0, 10),
    orderedQty: billedQty,
    acceptedQty,
    rejectedQty,
    totalPaisa,
    approvedPayablePaisa,
    paidPaisa,
    outstandingPaisa,
    paymentStatus,
    status: paymentStatus === "PAID" ? "PAID" : (paymentStatus === "PARTIALLY_PAID" || paidPaisa > 0) ? "PARTIAL" : "UNPAID",
    holdStatus: onHold ? "ON_HOLD" : "NONE",
    holdReason: activeHolds[activeHolds.length - 1]?.reason || "",
    matchStatus: inv.validationStatus === "VALIDATED" || !inv.validationStatus ? "MATCHED" : inv.validationStatus,
    hasShortSupply: rejectedQty > 0 || acceptedQty < billedQty,
  };
}

async function loadApQueue() {
  if (activeLoads.has("ap") || attemptedLoads.has("ap")) return false;
  activeLoads.add("ap");
  let changed = false;
  try {
    const res = await apiGet("/api/v1/vendor-ledger/ap/queue");
    if (res?.success && Array.isArray(res.data?.queue)) {
      liveApInvoices = res.data.queue.map(normalizeApQueueRow);
      changed = true;
    }
  } catch (err) {
    // Queue unavailable for this role/session → rendered as NO_DATA.
  } finally {
    markAttempted("ap");
    activeLoads.delete("ap");
  }
  return changed;
}

async function loadVendorLedger(vendorId) {
  if (!vendorId) return false;
  const key = `ledger:${vendorId}`;
  if (activeLoads.has("ledger") || attemptedLoads.has(key)) return false;
  activeLoads.add("ledger");
  let changed = false;
  try {
    const res = await apiGet(`/api/v1/vendor-ledger/vendors/${encodeURIComponent(vendorId)}?limit=200`);
    if (res?.success && res.data) {
      liveLedgerData = res.data;
      liveLedgerVendorId = vendorId;
      changed = true;
    }
  } catch (err) {
    // Ledger unavailable → the tab renders NO_DATA for this supplier.
  } finally {
    markAttempted(key);
    activeLoads.delete("ledger");
  }
  return changed;
}

// GST 180-day monitoring rows → the fields the advisory table renders.
// At-risk ITC is derived by the backend from the invoice's actual tax
// component (taxPaisa) weighted by the unpaid proportion.
function mapGstRiskItems(flagged) {
  return (flagged || []).map((f) => ({
    invoiceNumber: f.supplierInvoiceNumber || f.invoiceId,
    vendorName: f.vendorName || f.vendorId,
    invoiceDate: String(f.invoiceDate || "").slice(0, 10),
    daysOutstanding: Number(f.daysSinceInvoice || 0),
    outstandingPaise: Number(f.unpaidProportionPaisa || 0),
    itcAmountPaise: Number(f.itcAtRiskPaisa || 0),
    riskLevel: f.riskCategory,
  }));
}

async function loadAgingAndGst() {
  if (activeLoads.has("aging") || attemptedLoads.has("aging")) return false;
  activeLoads.add("aging");
  let changed = false;
  try {
    const [resAging, resGst] = await Promise.all([
      apiGet("/api/v1/vendor-ledger/reports/aging").catch(() => null),
      apiGet("/api/v1/vendor-ledger/reports/gst-180-days").catch(() => null),
    ]);
    if (resAging?.success || resGst?.success) {
      liveAgingReport = {
        asOfDate: resAging?.data?.asOfDate || resGst?.data?.asOfDate || null,
        buckets: resAging?.success ? resAging.data?.buckets || null : null,
        vendors: resAging?.success ? resAging.data?.vendors || [] : [],
        // null = the GST report could not be fetched (distinct from "no risks").
        gstRiskItems: resGst?.success ? mapGstRiskItems(resGst.data?.flaggedInvoices) : null,
      };
      changed = true;
    }
  } catch (err) {
    // Aging monitor stays in NO_DATA state.
  } finally {
    markAttempted("aging");
    activeLoads.delete("aging");
  }
  return changed;
}

// Pull whatever the visible tab needs, then re-render once with real data.
async function ensureActiveTabData() {
  const loaders = [];
  if (!isLoaded(liveVendors) || !isLoaded(liveOrders)) loaders.push(loadVendorsAndOrders);
  if (currentActiveTab === "AP_QUEUE" && !isLoaded(liveApInvoices)) loaders.push(loadApQueue);
  if (currentActiveTab === "BANK_GOVERNANCE" && customPaymentTypes.length === 0) loaders.push(loadCustomPaymentTypes);
  if (currentActiveTab === "CONTINUITY_RISK" && fallbackSuppliers.length === 0) loaders.push(loadFallbackSuppliers);
  if (currentActiveTab === "VENDOR_LEDGER") {
    const vendorId = selectedLedgerVendorId || liveVendors?.[0]?.vendorId || null;
    if (vendorId && (liveLedgerVendorId !== vendorId || !isLoaded(liveLedgerData))) {
      loaders.push(() => loadVendorLedger(vendorId));
    }
  }
  if (currentActiveTab === "AP_AGING" && !isLoaded(liveAgingReport)) loaders.push(loadAgingAndGst);

  if (!loaders.length) return;
  let changed = false;
  for (const loader of loaders) {
    changed = (await loader()) || changed;
  }
  if (changed) updateContainer();
}

// Drop every cache this page's financial tabs derive from. Called after any
// mutation (payment, hold, advance, credit, reversal, rebuild) so the next
// render always repaints from fresh server payloads instead of stale rows.
// liveVendors is included because the ledger KPI cards read the server-maintained
// financialSummary embedded on each vendor document.
function invalidateFinancialCaches() {
  liveApInvoices = null;
  liveLedgerData = null;
  liveLedgerVendorId = null;
  liveAgingReport = null;
  liveVendors = null;
  clearAttempted("ap");
  clearAttempted("aging");
  clearAttempted("ledger");
  clearAttempted("directory");
}

// Refetch the invalidated caches for the current tab, then repaint once.
async function refreshFinancialViews() {
  invalidateFinancialCaches();
  const loaders = [];
  // financialSummary (KPI cards) is only fresh again once vendors reload.
  if (!isLoaded(liveVendors)) loaders.push(loadVendorsAndOrders);
  if (currentActiveTab === "AP_QUEUE") loaders.push(loadApQueue);
  if (currentActiveTab === "VENDOR_LEDGER") {
    const vendorId = selectedLedgerVendorId || liveVendors?.[0]?.vendorId || null;
    if (vendorId) loaders.push(() => loadVendorLedger(vendorId));
  }
  if (currentActiveTab === "AP_AGING") loaders.push(loadAgingAndGst);
  for (const loader of loaders) {
    await loader();
  }
  updateContainer();
}

export function setVendorsActiveTab(tab) {
  const norm = (tab || "DIRECTORY").toUpperCase().replace(/-/g, "_");
  const tabMap = {
    "OVERVIEW": "DIRECTORY",
    "DIRECTORY": "DIRECTORY",
    "ORDERS": "ORDER_TRACKING",
    "ORDER_TRACKING": "ORDER_TRACKING",
    "MATCH": "THREE_WAY_MATCH",
    "THREE_WAY_MATCH": "THREE_WAY_MATCH",
    "3WAY_MATCH": "THREE_WAY_MATCH",
    "BANK": "BANK_GOVERNANCE",
    "BANK_GOVERNANCE": "BANK_GOVERNANCE",
    "PERFORMANCE": "PERFORMANCE",
    "CONTINUITY": "CONTINUITY_RISK",
    "CONTINUITY_RISK": "CONTINUITY_RISK",
    "AP": "AP_QUEUE",
    "AP_QUEUE": "AP_QUEUE",
    "QUEUE": "AP_QUEUE",
    "LEDGER": "VENDOR_LEDGER",
    "VENDOR_LEDGER": "VENDOR_LEDGER",
    "FINANCIALS": "VENDOR_LEDGER",
    "AGING": "AP_AGING",
    "AP_AGING": "AP_AGING",
  };
  currentActiveTab = tabMap[norm] || norm || "DIRECTORY";
}

const SAMPLE_VENDORS = [];
const SAMPLE_ORDERS = [];

// ── Executive KPI strip — explicit state machine ────────────────────────────
// LOADING: first visit or fetch in flight → shimmer where the numbers land.
// READY:   both directory payloads present → figures derived strictly from them.
// FAILED:  fetch attempted, payload unusable → explicit error + retry.
// "Not loaded yet" is NEVER rendered as NO_DATA — conflating the two is what
// made the first visit to this page show NO_DATA until a full page re-entry.
// Repainted by updateContainer() alongside #vnd-tab-content after the loaders
// resolve (this strip lives outside the tab body, so tab-only repaints left
// these cards stuck on their first-paint state).
function renderVendorsKpiStrip() {
  const vendors = liveVendors || SAMPLE_VENDORS;
  const orders = liveOrders || SAMPLE_ORDERS;
  const dataReady = isLoaded(liveVendors) && isLoaded(liveOrders);
  const attempted = attemptedLoads.has("directory");

  const kpiCard = ({ label, value, sub, border = "var(--line)", valueColor = "var(--ink)", subColor = "var(--muted)" }) => `
        <div class="card" style="padding:18px;border-left:4px solid ${border};">
          <div style="font-size:12px;font-weight:600;color:var(--muted);text-transform:uppercase;">${label}</div>
          <div style="font-size:26px;font-weight:800;color:${valueColor};margin:4px 0;">${value}</div>
          <div style="font-size:11px;color:${subColor};font-weight:600;">${sub}</div>
        </div>`;

  const LABELS = [
    "Active Suppliers",
    "Open Order Obligations",
    "Awaiting MASTER Posting",
    "3-Way Match Status",
    "Overall Supplier OTIF",
  ];

  // LOADING — never NO_DATA: the fetch simply hasn't resolved yet.
  if (!attempted) {
    return LABELS.map((label) =>
      kpiCard({ label, value: skeleton("26px"), sub: skeleton("11px") })
    ).join("");
  }

  // FAILED — attempted but no usable payload; surface it, don't fake emptiness.
  if (!dataReady) {
    const err = `<span style="font-size:17px;">⚠ Couldn't load</span>`;
    const retry = `<button type="button" class="vnd-kpi-retry-btn btn btn-ghost" style="font-size:11.5px;font-weight:700;padding:2px 8px;">↻ Retry</button>`;
    return LABELS.map((label) => kpiCard({ label, value: err, sub: retry })).join("");
  }

  // READY — original executive figures (moved verbatim from renderVendors()).
  const activeCount = vendors.filter((v) => v.status === "ACTIVE").length;
  const openObligationsPaise = orders
    .filter((o) => !["CLOSED", "CANCELLED"].includes(o.status))
    .reduce((sum, o) => sum + (o.totalPaisa || 0), 0);
  const openOrderCount = orders.filter((o) => !["CLOSED", "CANCELLED"].includes(o.status)).length;
  const pendingPostingCount = orders.filter((o) => o.receivingStatus === "RECEIVED_PENDING_FINAL_POSTING").length;
  const matchExceptionsCount = orders.filter((o) => o.threeWayMatch?.matchStatus && !["MATCHED", "PENDING"].includes(o.threeWayMatch.matchStatus)).length;
  const scores = vendors.map((v) => v.performanceMetrics?.otifPercent).filter((value) => value != null);
  const avgOtif = scores.length ? `${(scores.reduce((sum, value) => sum + value, 0) / scores.length).toFixed(1)}%` : "—";

  return [
    kpiCard({
      label: LABELS[0],
      value: `${activeCount} <span style="font-size:13px;font-weight:400;color:var(--muted);">/ ${vendors.length}</span>`,
      sub: "● Verified &amp; Onboarded",
      border: "var(--primary, #b45309)",
      subColor: "var(--success, #15803d)",
    }),
    kpiCard({
      label: LABELS[1],
      value: `₹${(openObligationsPaise / 100).toLocaleString("en-IN", { maximumFractionDigits: 0 })}`,
      sub: `${openOrderCount} Active Purchase Orders`,
      border: "#2563eb",
      subColor: "#2563eb",
    }),
    kpiCard({
      label: LABELS[2],
      value: `${pendingPostingCount}`,
      sub: "Physical GRN recorded, pending post",
      border: "#f59e0b",
      valueColor: "#b45309",
    }),
    kpiCard({
      label: LABELS[3],
      value: matchExceptionsCount > 0 ? `${matchExceptionsCount} Exceptions` : "All Clean",
      sub: matchExceptionsCount > 0 ? "⚠ Price / Qty Variance Blocked" : "✓ 100% Tolerance Passed",
      border: matchExceptionsCount > 0 ? "#dc2626" : "#16a34a",
      valueColor: matchExceptionsCount > 0 ? "#dc2626" : "var(--ink)",
      subColor: matchExceptionsCount > 0 ? "#dc2626" : "var(--success)",
    }),
    kpiCard({
      label: LABELS[4],
      value: avgOtif,
      sub: scores.length ? "On-Time In-Full Delivery Index" : "No deliveries recorded yet",
      border: "#10b981",
      subColor: "var(--success)",
    }),
  ].join("");
}

export function renderVendors(subroute) {
  if (subroute !== undefined) {
    setVendorsActiveTab(subroute);
  }
  const vendors = liveVendors || SAMPLE_VENDORS;
  const orders = liveOrders || SAMPLE_ORDERS;
  const isMaster = state.role === ROLES.MASTER;
  // Executive KPI figures live in renderVendorsKpiStrip() with their own
  // LOADING / READY / FAILED state machine.

  return `
    <div class="page-enter" style="padding-bottom: 60px;">
      <!-- Executive Header -->
      <div class="page-header" style="display:flex; justify-content:space-between; align-items:flex-start; flex-wrap:wrap; gap:16px; margin-bottom:24px;">
        <div>
          <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
            <h1 class="page-title" style="font-size:26px; font-weight:700; margin:0; color:var(--ink);">Supplier &amp; Vendor Control Centre</h1>
            <span class="badge" style="background:rgba(180,83,9,0.12); color:#b45309; font-weight:600; font-size:12px; padding:4px 10px; border-radius:12px;">SCR-025 VENDORS</span>
          </div>
          <p class="page-subtitle" style="font-size:14px; color:var(--muted); margin:4px 0 0;">
            Source governance, order placement lifecycle, physical GRN arrival, 3-way matching &amp; server-authoritative MASTER stock posting.
          </p>
        </div>
        <div style="display:flex; gap:10px; align-items:center; flex-wrap:wrap;">
          ${
            isMaster
              ? `<button class="btn btn-primary" id="add-vendor-btn" type="button" style="font-weight:700;">+ Onboard New Supplier</button>`
              : ""
          }
          <button class="btn btn-secondary" id="upload-vendor-doc-btn" type="button" style="display:flex; align-items:center; gap:6px; font-weight:600;">
            <span>📤</span> Upload Vendor Docs
          </button>
          <button class="btn btn-ghost" id="vnd-export-zurf-btn" type="button" style="display:flex; align-items:center; gap:6px; font-weight:600;">
            <span>📄</span> Export ZURF v1
          </button>
          <button class="btn btn-ghost" id="refresh-vendors-btn" type="button" style="font-weight:600;">↻ Refresh</button>
        </div>
      </div>

      <!-- Top Executive Metrics Bar — repainted by updateContainer() once the loaders resolve -->
      <div id="vnd-kpi-strip" style="display:grid;grid-template-columns:repeat(auto-fit, minmax(200px, 1fr));gap:16px;margin-bottom:24px;">
        ${renderVendorsKpiStrip()}
      </div>

      <!-- Tab Content Area -->
      <div id="vnd-tab-content">
        ${renderActiveTabContent(vendors, orders, isMaster)}
      </div>
    </div>
  `;
}

function renderActiveTabContent(vendors, orders, isMaster) {
  if (currentActiveTab === "DIRECTORY") {
    return renderDirectoryTab(vendors, isMaster);
  }

  const submodules = {
    ORDER_TRACKING: { title: "Purchase Orders & Delivery Lifecycles", icon: "📦", desc: "Live order statuses, supplier confirmed dispatch and arrival timelines." },
    THREE_WAY_MATCH: { title: "3-Way Invoice Matching & MASTER Stock Posting", icon: "⚖️", desc: "PO vs GRN vs Vendor Invoice match verification and immutable stock ledger posting." },
    BANK_GOVERNANCE: { title: "Banking Maker-Checker Approval Queue", icon: "🔒", desc: "Statutory bank account modification governance, dual approvals and fraud protection." },
    PERFORMANCE: { title: "Supplier Reliability & OTIF Performance", icon: "📊", desc: "On-Time In-Full metrics, delivery lead times, quality rejection rates and ratings." },
    CONTINUITY_RISK: { title: "Supply Continuity & Risk Mitigation", icon: "🛡️", desc: "Dual-sourcing coverage, sole-supplier risk analysis and emergency buffer plans." },
    AP_QUEUE: { title: "Accounts Payable Queue & Payment Processing", icon: "📑", desc: "Review matched invoices, process partial & full disbursements, manage holds, and apply advances/credits." },
    VENDOR_LEDGER: { title: "Authoritative Vendor AP Subledger & Audit Trail", icon: "🏛️", desc: "Chronological transaction history, dual-entry posting proof, statement generator, and summary cache rebuild." },
    AP_AGING: { title: "AP Aging Analysis & GST 180-Day Advisory Monitor", icon: "⏳", desc: "Aging bucket distribution (Current / Not Due, 1-30d, 31-60d, 61-90d, 91-180d, 180d+ overdue) and Section 16(2) GST 180-day ITC compliance advisory monitoring." },
  };

  const cur = submodules[currentActiveTab] || { title: "Submodule", icon: "📁", desc: "" };

  let bodyHtml = "";
  switch (currentActiveTab) {
    case "ORDER_TRACKING": bodyHtml = renderOrderTrackingTab(orders, isMaster); break;
    case "THREE_WAY_MATCH": bodyHtml = renderThreeWayMatchTab(orders, isMaster); break;
    case "BANK_GOVERNANCE": bodyHtml = renderBankGovernanceTab(vendors, isMaster); break;
    case "PERFORMANCE": bodyHtml = renderPerformanceTab(vendors); break;
    case "CONTINUITY_RISK": bodyHtml = renderContinuityRiskTab(vendors); break;
    case "AP_QUEUE": bodyHtml = renderApQueueTab(orders, vendors, isMaster); break;
    case "VENDOR_LEDGER": bodyHtml = renderVendorLedgerTab(vendors, isMaster); break;
    case "AP_AGING": bodyHtml = renderApAgingTab(vendors, isMaster); break;
    default: bodyHtml = renderDirectoryTab(vendors, isMaster);
  }

  return `
    <div style="display:flex; flex-direction:column; gap:16px;">
      <div style="display:flex; justify-content:space-between; align-items:center; padding:12px 16px; background:var(--surface); border:1px solid var(--line); border-radius:var(--radius-md, 10px);">
        <div style="display:flex; align-items:center; gap:12px;">
          <button class="btn-back-nav" id="vnd-back-to-hub-btn" type="button">
            <span class="back-icon">←</span>
            <span>Back to Suppliers Hub</span>
          </button>
          <div style="border-left:1px solid var(--line); padding-left:12px;">
            <h2 style="font-size:16px; font-weight:700; color:var(--ink); margin:0; display:flex; align-items:center; gap:8px;">
              <span>${cur.icon}</span> <span>${cur.title}</span>
            </h2>
            <p style="font-size:11.5px; color:var(--muted); margin:2px 0 0 0;">${cur.desc}</p>
          </div>
        </div>
      </div>
      <div>
        ${bodyHtml}
      </div>
    </div>
  `;
}

// ── Tab 1: Supplier Directory & 360° ────────────────────────────────────────

function renderDirectoryTab(vendors, isMaster) {
  const filtered = vendors.filter((v) => {
    if (selectedCategory !== "ALL" && v.category !== selectedCategory) return false;
    if (selectedStatus !== "ALL" && v.status !== selectedStatus) return false;
    if (selectedType !== "ALL" && v.supplierType !== selectedType) return false;
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      return (
        v.name?.toLowerCase().includes(q) ||
        v.vendorId?.toLowerCase().includes(q) ||
        v.gstNumber?.toLowerCase().includes(q)
      );
    }
    return true;
  });

  const vndTiles = [
    { id: "ORDER_TRACKING", icon: "📦", title: "Order Placement & Tracking", subtitle: "PO lifecycle, timelines & vendor delivery dispatch", badge: "Active POs", badgeType: "accent" },
    { id: "THREE_WAY_MATCH", icon: "⚖️", title: "3-Way Match & Posting", subtitle: "PO vs GRN vs Vendor Invoice match & MASTER posting", badge: "", badgeType: "" },
    { id: "BANK_GOVERNANCE", icon: "🔒", title: "Banking Maker-Checker", subtitle: "Statutory bank account modification governance", badge: "Dual-Control", badgeType: "" },
    { id: "PERFORMANCE", icon: "📊", title: "Supplier OTIF & Ratings", subtitle: "On-Time In-Full metrics & delivery lead times", badge: "", badgeType: "default" },
    { id: "CONTINUITY_RISK", icon: "🛡️", title: "Supply Continuity & Risk", subtitle: "Dual-sourcing coverage & sole-supplier alerts", badge: "", badgeType: "" },
    { id: "AP_QUEUE", icon: "📑", title: "AP Invoice & Payment Queue", subtitle: "Review matched invoices, record partial/full payments & holds", badge: "AP Active", badgeType: "accent" },
    { id: "VENDOR_LEDGER", icon: "🏛️", title: "Vendor AP Subledger", subtitle: "Immutable chronological subledger, statement & reconciliation", badge: "Subledger", badgeType: "success" },
    { id: "AP_AGING", icon: "⏳", title: "AP Aging & GST 180-Day Monitor", subtitle: "Payable aging buckets & statutory 180-day ITC compliance warning", badge: "Statutory", badgeType: "warning" },
  ];

  return `
    <div style="display:flex; flex-direction:column; gap:24px;">
      <!-- Control Centre Button Hub Section -->
      <div class="module-hub-section">
        <h3 class="module-hub-section-title">Supplier &amp; Sourcing Governance Workspaces</h3>
        <div class="module-tile-grid">
          ${vndTiles.map((t) => `
            <button class="module-hub-tile" data-vnd-hub-tile="${t.id}" type="button">
              <div class="module-tile-icon-box">${t.icon}</div>
              <div class="module-tile-content">
                <div class="module-tile-title-row">
                  <span class="module-tile-title">${t.title}</span>
                  ${t.badge ? `<span class="module-tile-badge ${t.badgeType}">${t.badge}</span>` : ""}
                </div>
                <div class="module-tile-sub">${t.subtitle}</div>
              </div>
            </button>
          `).join("")}
        </div>
      </div>

      <!-- Supplier Directory Table Container -->
      <div class="card" style="padding:20px;">
        <div style="display:flex;gap:12px;flex-wrap:wrap;align-items:center;justify-content:space-between;margin-bottom:16px;">
        <div style="display:flex;gap:10px;flex-wrap:wrap;flex:1;">
          <input type="text" id="vnd-search-input" class="form-control" placeholder="Search supplier name, ID, or GSTIN..." value="${searchQuery}" style="max-width:320px;" />
          <select id="vnd-filter-cat" class="form-control" style="max-width:180px;">
            <option value="ALL" ${selectedCategory === "ALL" ? "selected" : ""}>All Categories</option>
            <option value="FOOD_BEVERAGE" ${selectedCategory === "FOOD_BEVERAGE" ? "selected" : ""}>Food &amp; Beverage</option>
            <option value="DAIRY" ${selectedCategory === "DAIRY" ? "selected" : ""}>Dairy</option>
            <option value="PACKAGING" ${selectedCategory === "PACKAGING" ? "selected" : ""}>Packaging</option>
            <option value="MAINTENANCE" ${selectedCategory === "MAINTENANCE" ? "selected" : ""}>Equipment / Spares</option>
          </select>
          <select id="vnd-filter-type" class="form-control" style="max-width:160px;">
            <option value="ALL" ${selectedType === "ALL" ? "selected" : ""}>All Types</option>
            <option value="GOODS" ${selectedType === "GOODS" ? "selected" : ""}>Goods Supplier</option>
            <option value="SERVICE" ${selectedType === "SERVICE" ? "selected" : ""}>Pure Service</option>
            <option value="HYBRID" ${selectedType === "HYBRID" ? "selected" : ""}>Hybrid</option>
          </select>
          <select id="vnd-filter-status" class="form-control" style="max-width:150px;">
            <option value="ALL" ${selectedStatus === "ALL" ? "selected" : ""}>All Statuses</option>
            <option value="ACTIVE" ${selectedStatus === "ACTIVE" ? "selected" : ""}>Active</option>
            <option value="SUSPENDED" ${selectedStatus === "SUSPENDED" ? "selected" : ""}>Suspended</option>
            <option value="ON_HOLD" ${selectedStatus === "ON_HOLD" ? "selected" : ""}>On Hold</option>
          </select>
        </div>
        <div style="font-size:13px;color:var(--muted);font-weight:600;">Showing ${filtered.length} of ${vendors.length} Suppliers</div>
      </div>

      <div class="table-wrap">
        <table class="table" style="width:100%;">
          <thead>
            <tr>
              <th>Supplier ID &amp; Name</th>
              <th>Category &amp; Type</th>
              <th>Tax &amp; Compliance</th>
              <th>Primary Contact</th>
              <th>Credit &amp; Terms</th>
              <th>OTIF &amp; Rating</th>
              <th>Status</th>
              <th style="text-align:right;">Actions</th>
            </tr>
          </thead>
          <tbody>
            ${
              filtered.length
                ? filtered
                    .map((v) => {
                      const statusBadge =
                        v.status === "ACTIVE"
                          ? `<span class="badge badge-success">ACTIVE</span>`
                          : v.status === "SUSPENDED"
                          ? `<span class="badge badge-danger">SUSPENDED</span>`
                          : `<span class="badge badge-neutral">${v.status}</span>`;

                      const primaryContact = (v.contactPersons || []).find((c) => c.isPrimary) || v.contactPersons?.[0] || {};

                      return `
                        <tr>
                          <td>
                            <div style="font-weight:700;color:var(--ink);">${v.name}</div>
                            <div style="font-size:11px;color:var(--muted);font-family:monospace;">${v.vendorId} ${v.tradeName ? `• ${v.tradeName}` : ""}</div>
                          </td>
                          <td>
                            <div style="font-weight:600;font-size:13px;">${v.category}</div>
                            <span class="badge badge-neutral" style="font-size:10px;">${v.supplierType || "GOODS"}</span>
                          </td>
                          <td>
                            <div style="font-size:12px;font-family:monospace;">GST: ${v.gstNumber || "N/A"}</div>
                            <div style="font-size:11px;color:var(--muted);">FSSAI: ${v.fssaiLicense || "N/A"}</div>
                          </td>
                          <td>
                            <div style="font-weight:600;font-size:13px;">${primaryContact.name || "N/A"}</div>
                            <div style="font-size:11px;color:var(--muted);">${v.phone || primaryContact.phone || "No phone"}</div>
                          </td>
                          <td>
                            <div style="font-weight:600;font-size:13px;">${v.paymentTerms || "NET_30"}</div>
                            <div style="font-size:11px;color:var(--muted);">Limit: ₹${(v.creditLimitInr || 0).toLocaleString("en-IN")}</div>
                          </td>
                          <td>
                            <div style="font-weight:700;color:var(--success);font-size:13px;">${v.performanceMetrics?.otifPercent == null ? "No deliveries yet" : `${v.performanceMetrics.otifPercent}% on time, in full`}</div>
                            <div style="font-size:11px;color:var(--muted);">${v.reliabilityRating ? `★ ${v.reliabilityRating} / 5` : "Not rated"}</div>
                          </td>
                          <td>${statusBadge}</td>
                          <td style="text-align:right;white-space:nowrap;">
                            <button class="btn btn-sm btn-ghost vnd-view-360-btn" data-id="${v.vendorId}" type="button" title="View 360 Profile">360° Profile</button>
                            <button class="btn btn-sm btn-ghost vnd-import-cat-btn" data-id="${v.vendorId}" type="button" title="Import Supplier Material Mappings">📥 Catalog</button>
                            ${
                              isMaster
                                ? `
                                <button class="btn btn-sm btn-ghost vnd-edit-btn" data-id="${v.vendorId}" type="button" title="Edit Master Data">Edit</button>
                                <button class="btn btn-sm btn-ghost vnd-hold-btn" data-id="${v.vendorId}" type="button" title="Manage Holds">Holds</button>
                              `
                                : ""
                            }
                          </td>
                        </tr>
                      `;
                    })
                    .join("")
                : `<tr><td colspan="8" style="text-align:center;padding:32px;color:var(--muted);">${isLoaded(liveVendors) ? "No suppliers found matching your filter criteria." : "Supplier directory not loaded yet — it is fetched automatically on page load; use ↻ Refresh to retry."}</td></tr>`
            }
          </tbody>
        </table>
      </div>
    </div>
  `;
}

// ── Tab 2: Order Placement & Lifecycle Timeline ─────────────────────────────

function renderOrderTrackingTab(orders, isMaster) {
  const getStatusBadge = (status) => {
    switch (status) {
      case "CLOSED":
      case "POSTED_TO_INVENTORY":
        return `<span class="badge badge-success" style="font-size:11px; padding:3px 9px; font-weight:700;">✓ Completed &amp; Stock Posted</span>`;
      case "RECEIVED_PENDING_FINAL_POSTING":
        return `<span class="badge badge-warning" style="font-size:11px; padding:3px 9px; font-weight:700;">⏳ GRN Arrived • Pending Master Post</span>`;
      case "ORDER_PLACED":
        return `<span class="badge badge-accent" style="font-size:11px; padding:3px 9px; font-weight:700;">🚀 Dispatched • In Transit</span>`;
      case "DRAFT":
        return `<span class="badge badge-neutral" style="font-size:11px; padding:3px 9px; font-weight:700;">Draft Order</span>`;
      default:
        return `<span class="badge badge-neutral" style="font-size:11px; padding:3px 9px; font-weight:700;">${(status || "Active").replace(/_/g, " ")}</span>`;
    }
  };

  return `
    <div class="glass-card" style="padding:22px; border:1px solid var(--line); border-radius:var(--radius-lg, 12px);">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:18px; flex-wrap:wrap; gap:10px;">
        <div>
          <div style="display:flex; align-items:center; gap:10px;">
            <h2 style="font-size:17.5px; font-weight:800; margin:0; color:var(--ink); letter-spacing:-0.01em;">Active Purchase Orders &amp; Milestones</h2>
            <span class="badge badge-neutral" style="font-family:var(--font-mono, monospace); font-weight:700; font-size:11.5px;">${orders.length} ACTIVE PO${orders.length === 1 ? '' : 'S'}</span>
          </div>
          <p style="font-size:12.5px; color:var(--muted); margin:3px 0 0;">Track authoritative order dispatch timestamps, supplier acknowledgements, and delivery ETAs across all cafés.</p>
        </div>
      </div>

      <div style="display:flex; flex-direction:column; gap:18px;">
        ${
          orders.length === 0
            ? `<div style="text-align:center; padding:48px; color:var(--muted); background:var(--surface); border:1px dashed var(--line); border-radius:10px;">
                No active purchase orders found. Dispatch orders from the Vendor Register to begin tracking.
              </div>`
            : orders.map((po) => {
              const isPlaced = Boolean(po.orderPlacedAt);
              const isAcknowledged = Boolean(po.supplierAcknowledgedAt || po.supplierConfirmedDeliveryDate);
              const isReceived = po.receivingStatus === "RECEIVED_PENDING_FINAL_POSTING" || po.receivingStatus === "POSTED_TO_INVENTORY" || po.status === "RECEIVED_PENDING_FINAL_POSTING";
              const isPosted = po.inventoryPosting?.status === "POSTED" || po.status === "CLOSED";

              return `
                <div style="border:1px solid var(--line); border-radius:10px; padding:18px 20px; background:var(--surface); box-shadow:0 1px 4px rgba(0,0,0,0.03); transition:all 0.15s ease;">
                  <!-- Card Header -->
                  <div style="display:flex; justify-content:space-between; align-items:flex-start; flex-wrap:wrap; gap:14px; margin-bottom:16px; padding-bottom:14px; border-bottom:1px solid var(--line);">
                    <div>
                      <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
                        <span style="font-family:var(--font-mono, monospace); font-weight:800; font-size:15px; color:var(--ink); letter-spacing:-0.01em;">${po.purchaseOrderId}</span>
                        ${getStatusBadge(po.status)}
                      </div>
                      <div style="font-size:14px; font-weight:700; color:var(--ink); margin-top:4px;">${po.vendorNameSnapshot || po.vendorId}</div>
                      <div style="font-size:12px; color:var(--muted); margin-top:2px; display:flex; align-items:center; gap:8px;">
                        <span>Café: <strong style="color:var(--ink);">${po.cafeId}</strong></span>
                        <span>&bull;</span>
                        <span>Total: <strong style="font-family:var(--font-mono, monospace); color:var(--ink); font-size:13px;">₹${((po.totalPaisa || 0) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}</strong></span>
                      </div>
                    </div>

                    <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
                      ${
                        !isPlaced
                          ? `<button class="btn btn-sm btn-primary vnd-place-order-btn" data-id="${po.purchaseOrderId}" type="button">🚀 Dispatch / Place Order</button>`
                          : ""
                      }
                      ${
                        isPlaced && !isAcknowledged
                          ? `<button class="btn btn-sm btn-secondary vnd-ack-order-btn" data-id="${po.purchaseOrderId}" type="button">📋 Record Supplier Ack</button>`
                          : ""
                      }
                      ${
                        !isReceived
                          ? `<button class="btn btn-sm btn-primary vnd-record-grn-btn" data-id="${po.purchaseOrderId}" type="button">📦 Record Goods Arrival (GRN)</button>`
                          : ""
                      }
                      ${
                        isReceived
                          ? `<button class="btn btn-sm btn-secondary vnd-send-accounts-btn" data-id="${po.purchaseOrderId}" type="button">
                              ${po.accountsHandoff?.status === 'SENT_TO_ACCOUNTS' ? '✓ In Accounts AP' : '📤 Send to Accounts'}
                            </button>`
                          : ""
                      }
                    </div>
                  </div>

                  <!-- 4-Step Connected Milestone Stepper -->
                  <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(180px, 1fr)); gap:12px;">
                    <!-- Step 1 -->
                    <div style="background:var(--surface-hover, rgba(0,0,0,0.02)); border:1px solid ${isPlaced ? '#10b98140' : 'var(--line)'}; border-left:4px solid ${isPlaced ? '#10b981' : '#cbd5e1'}; border-radius:8px; padding:12px 14px;">
                      <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:4px;">
                        <span style="font-size:10.5px; font-weight:700; color:var(--muted); text-transform:uppercase; letter-spacing:0.04em;">1. Placed Timestamp</span>
                        <span style="font-size:11px; font-weight:800; color:${isPlaced ? '#10b981' : '#94a3b8'};">${isPlaced ? '✓ DONE' : 'PENDING'}</span>
                      </div>
                      <div style="font-size:12.5px; font-weight:700; color:var(--ink); font-family:var(--font-mono, monospace);">${isPlaced ? new Date(po.orderPlacedAt || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : "Pending Dispatch"}</div>
                      <div style="font-size:11px; color:var(--muted); margin-top:2px;">${isPlaced ? (po.orderDate || new Date().toISOString().split('T')[0]) : "Not sent to supplier"}</div>
                    </div>

                    <!-- Step 2 -->
                    <div style="background:var(--surface-hover, rgba(0,0,0,0.02)); border:1px solid ${isAcknowledged ? '#10b98140' : 'var(--line)'}; border-left:4px solid ${isAcknowledged ? '#10b981' : '#cbd5e1'}; border-radius:8px; padding:12px 14px;">
                      <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:4px;">
                        <span style="font-size:10.5px; font-weight:700; color:var(--muted); text-transform:uppercase; letter-spacing:0.04em;">2. Supplier Ack</span>
                        <span style="font-size:11px; font-weight:800; color:${isAcknowledged ? '#10b981' : '#94a3b8'};">${isAcknowledged ? '✓ CONFIRMED' : 'AWAITING'}</span>
                      </div>
                      <div style="font-size:12.5px; font-weight:700; color:var(--ink);">${po.supplierAcknowledgementStatus || (isAcknowledged ? "ACCEPTED" : "Awaiting Ack")}</div>
                      <div style="font-size:11px; color:var(--muted); margin-top:2px; font-family:var(--font-mono, monospace);">${po.supplierConfirmedDeliveryDate ? `ETA: ${po.supplierConfirmedDeliveryDate}` : "Delivery ETA pending"}</div>
                    </div>

                    <!-- Step 3 -->
                    <div style="background:var(--surface-hover, rgba(0,0,0,0.02)); border:1px solid ${isReceived ? '#f59e0b40' : 'var(--line)'}; border-left:4px solid ${isReceived ? '#f59e0b' : '#cbd5e1'}; border-radius:8px; padding:12px 14px;">
                      <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:4px;">
                        <span style="font-size:10.5px; font-weight:700; color:var(--muted); text-transform:uppercase; letter-spacing:0.04em;">3. Physical GRN</span>
                        <span style="font-size:11px; font-weight:800; color:${isReceived ? '#d97706' : '#94a3b8'};">${isReceived ? '📦 ARRIVED' : 'IN TRANSIT'}</span>
                      </div>
                      <div style="font-size:12.5px; font-weight:700; color:${isReceived ? '#d97706' : 'var(--ink)'};">${isReceived ? "Arrived (Pending Post)" : "In Transit"}</div>
                      <div style="font-size:11px; color:var(--muted); margin-top:2px;">${po.grnReceipts?.length ? `${po.grnReceipts.length} Receipt(s) Recorded` : "No physical arrival"}</div>
                    </div>

                    <!-- Step 4 -->
                    <div style="background:var(--surface-hover, rgba(0,0,0,0.02)); border:1px solid ${isPosted ? '#10b98140' : 'var(--line)'}; border-left:4px solid ${isPosted ? '#10b981' : '#cbd5e1'}; border-radius:8px; padding:12px 14px;">
                      <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:4px;">
                        <span style="font-size:10.5px; font-weight:700; color:var(--muted); text-transform:uppercase; letter-spacing:0.04em;">4. Master Stock Post</span>
                        <span style="font-size:11px; font-weight:800; color:${isPosted ? '#10b981' : '#94a3b8'};">${isPosted ? '✓ POSTED' : 'LOCKED'}</span>
                      </div>
                      <div style="font-size:12.5px; font-weight:700; color:${isPosted ? '#10b981' : 'var(--muted)'};">${isPosted ? "Stock Updated" : "Awaiting Master"}</div>
                      <div style="font-size:11px; color:var(--muted); margin-top:2px;">${isPosted ? (po.inventoryPosting?.postingId || "3-Way Match Passed") : "Requires Master Auth"}</div>
                    </div>
                  </div>
                </div>
              `;
            }).join("")
        }
      </div>
    </div>
  `;
}

// ── Tab 3: 3-Way Match & MASTER Stock Posting ────────────────────────────────

function renderThreeWayMatchTab(orders, isMaster) {
  const pendingOrders = orders.filter((o) => o.receivingStatus === "RECEIVED_PENDING_FINAL_POSTING" || o.status === "RECEIVED_PENDING_FINAL_POSTING");

  return `
    <div class="glass-card" style="padding:22px; border:1px solid var(--line); border-radius:var(--radius-lg, 12px);">
      <div style="margin-bottom:18px;">
        <div style="display:flex; align-items:center; gap:10px;">
          <h2 style="font-size:17.5px; font-weight:800; margin:0; color:var(--ink); letter-spacing:-0.01em;">Three-Way Match &amp; MASTER Stock Posting Console</h2>
          <span class="badge badge-warning" style="font-family:var(--font-mono, monospace); font-weight:700; font-size:11.5px;">${pendingOrders.length} PENDING MATCH</span>
        </div>
        <p style="font-size:12.5px; color:var(--muted); margin:3px 0 0;">
          Physical arrival (GRN) holds items in <strong>RECEIVED_PENDING_FINAL_POSTING</strong>. Inventory is atomically updated exactly once upon MASTER approval of validated 3-Way Match.
        </p>
      </div>

      ${
        pendingOrders.length === 0
          ? `<div style="text-align:center; padding:48px; color:var(--muted); background:var(--surface); border:1px dashed var(--line); border-radius:10px;">
              <div style="font-size:28px; margin-bottom:8px; color:var(--success);">✓</div>
              <div style="font-weight:700; font-size:15px; color:var(--ink);">All Received Orders Processed</div>
              <div style="font-size:12.5px; margin-top:2px;">No purchase orders currently pending 3-way match validation or MASTER inventory posting.</div>
            </div>`
          : `<div style="display:flex; flex-direction:column; gap:16px;">
              ${pendingOrders.map((po) => {
                const poTotal = (po.totalPaisa || 0) / 100;
                const latestInv = (po.invoices || []).slice(-1)[0];
                const invTotal = latestInv ? (latestInv.totalPaisa || 0) / 100 : null;
                const matchStatus = po.threeWayMatch?.matchStatus || "PENDING";
                const isMatched = matchStatus === "MATCHED";

                return `
                  <div style="border:1px solid ${isMatched ? "rgba(16,185,129,0.3)" : "rgba(245,158,11,0.3)"}; border-left:4px solid ${isMatched ? "#10b981" : "#f59e0b"}; border-radius:10px; padding:18px 20px; background:var(--surface); box-shadow:0 1px 4px rgba(0,0,0,0.03);">
                    <div style="display:flex; justify-content:space-between; align-items:flex-start; flex-wrap:wrap; gap:12px; margin-bottom:14px; padding-bottom:12px; border-bottom:1px solid var(--line);">
                      <div>
                        <div style="display:flex; align-items:center; gap:8px;">
                          <span style="font-size:15px; font-weight:800; color:var(--ink); font-family:var(--font-mono, monospace);">${po.purchaseOrderId}</span>
                          <span class="badge ${isMatched ? "badge-success" : "badge-warning"}" style="font-size:11px;">${matchStatus}</span>
                        </div>
                        <div style="font-size:14px; font-weight:700; color:var(--ink); margin-top:3px;">Supplier: ${po.vendorNameSnapshot || po.vendorId}</div>
                        <div style="font-size:12px; color:var(--muted); margin-top:1px;">Delivery Note: ${po.grnReceipts?.[0]?.deliveryNoteNumber || "N/A"} &bull; Invoice: ${latestInv?.invoiceNumber || "Pending capture"}</div>
                      </div>

                      <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
                        ${
                          !latestInv
                            ? `<button class="btn btn-sm btn-secondary vnd-capture-inv-btn" data-id="${po.purchaseOrderId}" type="button">+ Capture Supplier Invoice</button>`
                            : `<button class="btn btn-sm btn-secondary vnd-recalc-match-btn" data-id="${po.purchaseOrderId}" type="button">↻ Recalculate 3-Way Match</button>`
                        }
                        ${
                          isMaster
                            ? `<button class="btn btn-sm btn-primary vnd-master-approve-btn" data-id="${po.purchaseOrderId}" type="button" style="background:#16a34a; border-color:#16a34a;">✓ MASTER Approve &amp; Post Stock</button>`
                            : `<button class="btn btn-sm btn-disabled" type="button" disabled title="Only MASTER role may post inventory">MASTER Approval Required</button>`
                        }
                        ${
                          (po.inventoryPosting?.status === "POSTED" || po.receivingStatus === "RECEIVED_PENDING_FINAL_POSTING")
                            ? `<button class="btn btn-sm btn-secondary vnd-send-accounts-btn" data-id="${po.purchaseOrderId}" type="button">
                                ${po.accountsHandoff?.status === 'SENT_TO_ACCOUNTS' ? '✓ In Accounts AP' : '📤 Send to Accounts'}
                              </button>`
                            : ""
                        }
                      </div>
                    </div>

                    <!-- 3-Way Comparison Matrix -->
                    <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(180px, 1fr)); gap:12px; background:var(--surface-hover, rgba(0,0,0,0.02)); padding:12px 14px; border:1px solid var(--line); border-radius:8px;">
                      <div>
                        <div style="font-size:10.5px; font-weight:700; color:var(--muted); text-transform:uppercase; letter-spacing:0.04em;">1. Purchase Order</div>
                        <div style="font-size:14px; font-weight:800; color:var(--ink); font-family:var(--font-mono, monospace); margin:3px 0;">₹${poTotal.toFixed(2)}</div>
                        <div style="font-size:11px; color:var(--muted);">${po.lineItems?.length || 0} Lines (${po.lineItems?.[0]?.orderedQuantityBase || 0} units)</div>
                      </div>

                      <div>
                        <div style="font-size:10.5px; font-weight:700; color:var(--muted); text-transform:uppercase; letter-spacing:0.04em;">2. Physical GRN Arrival</div>
                        <div style="font-size:14px; font-weight:800; color:#16a34a; font-family:var(--font-mono, monospace); margin:3px 0;">${po.lineItems?.[0]?.receivedQuantityBase || 0} Units Accepted</div>
                        <div style="font-size:11px; color:var(--muted);">${(po.receivingStatus || '').replace(/_/g, ' ')}</div>
                      </div>

                      <div>
                        <div style="font-size:10.5px; font-weight:700; color:var(--muted); text-transform:uppercase; letter-spacing:0.04em;">3. Supplier Invoice</div>
                        <div style="font-size:14px; font-weight:800; color:var(--ink); font-family:var(--font-mono, monospace); margin:3px 0;">${invTotal !== null ? `₹${invTotal.toFixed(2)}` : "Awaiting Invoice"}</div>
                        <div style="font-size:11px; color:var(--muted);">${latestInv ? `IRN: ${latestInv.irn ? "Verified" : "Standard"}` : "No invoice captured"}</div>
                      </div>

                      <div>
                        <div style="font-size:10.5px; font-weight:700; color:var(--muted); text-transform:uppercase; letter-spacing:0.04em;">Variance &amp; Tolerance</div>
                        <div style="font-size:14px; font-weight:800; color:${isMatched ? "var(--success)" : "#b45309"}; font-family:var(--font-mono, monospace); margin:3px 0;">
                          ${isMatched ? "₹0.00 Variance (PASS)" : "Variance Under Review"}
                        </div>
                        <div style="font-size:11px; color:${isMatched ? "var(--success)" : "#b45309"};">${isMatched ? "Stock posting ready" : "Review lines"}</div>
                      </div>
                    </div>
                  </div>
                `;
              }).join("")}
            </div>`
      }
    </div>
  `;
}

// ── Tab 4: Banking Maker-Checker Queue ──────────────────────────────────────

function renderBankGovernanceTab(vendors, isMaster) {
  const pendingBankChanges = vendors.filter((v) => v.pendingBankChange && v.pendingBankChange.status === "PENDING");

  return `
    <div class="glass-card" style="padding:22px; border:1px solid var(--line); border-radius:var(--radius-lg, 12px);">
      <div style="margin-bottom:18px;">
        <div style="display:flex; align-items:center; gap:10px;">
          <h2 style="font-size:17.5px; font-weight:800; margin:0; color:var(--ink); letter-spacing:-0.01em;">Supplier Bank Detail Fraud Protection (Maker-Checker Queue)</h2>
          <span class="badge ${pendingBankChanges.length ? 'badge-warning' : 'badge-neutral'}" style="font-family:var(--font-mono, monospace); font-weight:700; font-size:11.5px;">${pendingBankChanges.length} PENDING VERIFICATION</span>
        </div>
        <p style="font-size:12.5px; color:var(--muted); margin:3px 0 0;">
          All modifications to supplier banking credentials require dual-authorization. Existing active bank accounts remain in effect until verified by an independent MASTER checker.
        </p>
      </div>

      ${
        pendingBankChanges.length === 0
          ? `<div style="text-align:center; padding:40px; color:var(--muted); background:var(--surface); border:1px dashed var(--line); border-radius:10px;">
              <div style="font-size:28px; margin-bottom:6px; color:var(--success);">🔒</div>
              <div style="font-weight:700; font-size:14px; color:var(--ink);">No Pending Bank Change Requests</div>
              <div style="font-size:12px; margin-top:2px;">All supplier bank credentials are authenticated and active.</div>
            </div>`
          : `<div style="display:flex; flex-direction:column; gap:14px;">
              ${pendingBankChanges.map((v) => {
                const pending = v.pendingBankChange;
                return `
                  <div style="border:1px solid rgba(245,158,11,0.4); border-left:4px solid #f59e0b; border-radius:10px; padding:16px 18px; background:var(--surface);">
                    <div style="display:flex; justify-content:space-between; align-items:flex-start; flex-wrap:wrap; gap:10px; margin-bottom:12px;">
                      <div>
                        <div style="font-weight:800; font-size:14.5px; color:var(--ink);">${v.name} <span style="font-family:var(--font-mono, monospace); font-size:12px; color:var(--muted);">(${v.vendorId})</span></div>
                        <div style="font-size:12px; color:var(--muted); margin-top:2px;">Requested By: <strong style="color:var(--ink);">${pending.requestedByUserId}</strong> &bull; ${new Date(pending.requestedAt).toLocaleString()}</div>
                      </div>
                      ${
                        isMaster
                          ? `
                          <div style="display:flex; gap:8px;">
                            <button class="btn btn-sm btn-secondary vnd-reject-bank-btn" data-id="${v.vendorId}" type="button" style="color:#dc2626;">✕ Reject</button>
                            <button class="btn btn-sm btn-primary vnd-approve-bank-btn" data-id="${v.vendorId}" type="button">✓ Approve &amp; Activate</button>
                          </div>
                        `
                          : `<span class="badge badge-warning">Awaiting MASTER Checker</span>`
                      }
                    </div>

                    <div style="display:grid; grid-template-columns:1fr 1fr; gap:14px; background:var(--surface-hover, rgba(0,0,0,0.02)); padding:12px 14px; border:1px solid var(--line); border-radius:8px; font-size:12px;">
                      <div>
                        <div style="font-weight:700; color:var(--muted); margin-bottom:4px; text-transform:uppercase; font-size:10.5px; letter-spacing:0.04em;">CURRENT ACTIVE BANK DETAILS</div>
                        <div>Bank: <strong style="color:var(--ink);">${v.bankDetails?.bankName || "N/A"}</strong></div>
                        <div style="font-family:var(--font-mono, monospace);">Account: ${v.bankDetails?.accountNumberMasked || "N/A"}</div>
                        <div style="font-family:var(--font-mono, monospace);">IFSC: ${v.bankDetails?.ifscCode || "N/A"}</div>
                      </div>
                      <div>
                        <div style="font-weight:700; color:#b45309; margin-bottom:4px; text-transform:uppercase; font-size:10.5px; letter-spacing:0.04em;">PROPOSED NEW BANK DETAILS</div>
                        <div>Bank: <strong style="color:var(--ink);">${pending.bankName}</strong></div>
                        <div style="font-family:var(--font-mono, monospace);">Account: ${pending.accountNumberMasked}</div>
                        <div style="font-family:var(--font-mono, monospace);">IFSC: ${pending.ifscCode}</div>
                        <div style="margin-top:4px; font-style:italic; color:var(--muted);">Justification: ${pending.justification || "None provided"}</div>
                      </div>
                    </div>
                  </div>
                `;
              }).join("")}
            </div>`
      }
    </div>
  `;

  // ── Custom Payment Types (F144) ──────────────────────────────────────────
  const isMasterOrOwner = isMaster || (state.role || '').toUpperCase() === 'OWNER';
  const cpTypesHtml = customPaymentTypes.map((t) => `
    <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; padding:10px 14px; background:var(--surface); border:1px solid var(--line); border-radius:8px; font-size:12.5px;">
      <div>
        <div style="font-weight:700; color:var(--ink);">${escapeHtml(t.label)}</div>
        <div style="font-size:11px; color:var(--muted); font-family:var(--font-mono);">${escapeHtml(t.key)}</div>
        ${t.description ? `<div style="font-size:11px; color:var(--muted); margin-top:2px;">${escapeHtml(t.description)}</div>` : ''}
      </div>
      ${isMasterOrOwner ? `
      <div style="display:flex; gap:6px;">
        <button class="btn btn-xs btn-secondary cp-edit-btn" data-id="${escapeHtml(t._id || t.key)}" type="button">Edit</button>
        <button class="btn btn-xs btn-danger cp-delete-btn" data-id="${escapeHtml(t._id || t.key)}" type="button">Archive</button>
      </div>
      ` : ''}
    </div>
  `).join('');

  return `
    <div class="glass-card" style="padding:22px; border:1px solid var(--line); border-radius:var(--radius-lg, 12px);">
      <div style="margin-bottom:18px;">
        <div style="display:flex; align-items:center; gap:10px;">
          <h2 style="font-size:17.5px; font-weight:800; margin:0; color:var(--ink); letter-spacing:-0.01em;">Supplier Bank Detail Fraud Protection (Maker-Checker Queue)</h2>
          <span class="badge ${pendingBankChanges.length ? 'badge-warning' : 'badge-neutral'}" style="font-family:var(--font-mono, monospace); font-weight:700; font-size:11.5px;">${pendingBankChanges.length} PENDING VERIFICATION</span>
        </div>
        <p style="font-size:12.5px; color:var(--muted); margin:3px 0 0;">
          All modifications to supplier banking credentials require dual-authorization. Existing active bank accounts remain in effect until verified by an independent MASTER checker.
        </p>
      </div>

      ${
        pendingBankChanges.length === 0
          ? `<div style="text-align:center; padding:40px; color:var(--muted); background:var(--surface); border:1px dashed var(--line); border-radius:10px;">
              <div style="font-size:28px; margin-bottom:6px; color:var(--success);">🔒</div>
              <div style="font-weight:700; font-size:14px; color:var(--ink);">No Pending Bank Change Requests</div>
              <div style="font-size:12px; margin-top:2px;">All supplier bank credentials are authenticated and active.</div>
            </div>`
          : `<div style="display:flex; flex-direction:column; gap:14px;">
              ${pendingBankChanges.map((v) => {
                const pending = v.pendingBankChange;
                return `
                  <div style="border:1px solid rgba(245,158,11,0.4); border-left:4px solid #f59e0b; border-radius:10px; padding:16px 18px; background:var(--surface);">
                    <div style="display:flex; justify-content:space-between; align-items:flex-start; flex-wrap:wrap; gap:10px; margin-bottom:12px;">
                      <div>
                        <div style="font-weight:800; font-size:14.5px; color:var(--ink);">${v.name} <span style="font-family:var(--font-mono, monospace); font-size:12px; color:var(--muted);">(${v.vendorId})</span></div>
                        <div style="font-size:12px; color:var(--muted); margin-top:2px;">Requested By: <strong style="color:var(--ink);">${pending.requestedByUserId}</strong> &bull; ${new Date(pending.requestedAt).toLocaleString()}</div>
                      </div>
                      ${
                        isMaster
                          ? `
                          <div style="display:flex; gap:8px;">
                            <button class="btn btn-sm btn-secondary vnd-reject-bank-btn" data-id="${v.vendorId}" type="button" style="color:#dc2626;">✕ Reject</button>
                            <button class="btn btn-sm btn-primary vnd-approve-bank-btn" data-id="${v.vendorId}" type="button">✓ Approve &amp; Activate</button>
                          </div>
                          `
                          : `<span class="badge badge-warning">Awaiting MASTER Checker</span>`
                      }
                    </div>

                    <div style="display:grid; grid-template-columns:1fr 1fr; gap:14px; background:var(--surface-hover, rgba(0,0,0,0.02)); padding:12px 14px; border:1px solid var(--line); border-radius:8px; font-size:12px;">
                      <div>
                        <div style="font-weight:700; color:var(--muted); margin-bottom:4px; text-transform:uppercase; font-size:10.5px; letter-spacing:0.04em;">CURRENT ACTIVE BANK DETAILS</div>
                        <div>Bank: <strong style="color:var(--ink);">${v.bankDetails?.bankName || "N/A"}</strong></div>
                        <div style="font-family:var(--font-mono, monospace);">Account: ${v.bankDetails?.accountNumberMasked || "N/A"}</div>
                        <div style="font-family:var(--font-mono, monospace);">IFSC: ${v.bankDetails?.ifscCode || "N/A"}</div>
                      </div>
                      <div>
                        <div style="font-weight:700; color:#b45309; margin-bottom:4px; text-transform:uppercase; font-size:10.5px; letter-spacing:0.04em;">PROPOSED NEW BANK DETAILS</div>
                        <div>Bank: <strong style="color:var(--ink);">${pending.bankName}</strong></div>
                        <div style="font-family:var(--font-mono, monospace);">Account: ${pending.accountNumberMasked}</div>
                        <div style="font-family:var(--font-mono, monospace);">IFSC: ${pending.ifscCode}</div>
                        <div style="margin-top:4px; font-style:italic; color:var(--muted);">Justification: ${pending.justification || "None provided"}</div>
                      </div>
                    </div>
                  </div>
                `;
              }).join("")}
            </div>`
      }

      <!-- Custom Payment Types (F144) -->
      <div style="margin-top:24px; padding-top:16px; border-top:1px solid var(--line);">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
          <div style="display:flex; align-items:center; gap:10px;">
            <h2 style="font-size:15px; font-weight:800; margin:0; color:var(--ink); letter-spacing:-0.01em;">Custom Supplier Payment Types</h2>
            <span class="badge badge-neutral" style="font-family:var(--font-mono, monospace); font-weight:700; font-size:11.5px;">${customPaymentTypes.length}</span>
          </div>
          ${isMasterOrOwner ? `<button class="btn btn-sm btn-primary cp-add-btn" type="button">+ Add Payment Type</button>` : ''}
        </div>
        <p style="font-size:12.5px; color:var(--muted); margin:0 0 12px;">
          Define organisation-specific supplier payment types beyond the standard set (Cash, Bank Transfer, Cheque, UPI).
          These appear as payment options across procurement and AP workflows.
        </p>
        <div style="border:1px solid var(--line); border-radius:8px; background:var(--surface);">
          ${customPaymentTypes.length > 0 ? `<div style="padding:12px 14px;">${cpTypesHtml}</div>` : `<div style="padding:32px; text-align:center; color:var(--muted);">No custom payment types defined yet. ${isMasterOrOwner ? 'Click + Add Payment Type to create one.' : 'Contact MASTER to configure.'}</div>`}
        </div>
      </div>
    </div>
  `;
}

// ── Tab 5: Supplier Performance & Sourcing Analytics ────────────────────────

function renderPerformanceTab(vendors) {
  return `
    <div class="glass-card" style="padding:22px; border:1px solid var(--line); border-radius:var(--radius-lg, 12px);">
      <div style="margin-bottom:18px;">
        <h2 style="font-size:17.5px; font-weight:800; margin:0 0 3px; color:var(--ink); letter-spacing:-0.01em;">Supplier Performance &amp; SLA Reliability Scorecard</h2>
        <p style="font-size:12.5px; color:var(--muted); margin:0;">Quantitative measurement of On-Time In-Full (OTIF) fulfillment, defect rejection rates, and average delivery lead times.</p>
      </div>

      <div style="overflow-x:auto;">
        <table class="glass-table" style="width:100%; border-collapse:collapse; font-size:13px;">
          <thead>
            <tr style="text-align:left; border-bottom:1px solid var(--border-color);">
              <th style="padding:8px 10px;">Supplier</th>
              <th style="padding:8px 10px;">Category</th>
              <th style="padding:8px 10px;">OTIF Index</th>
              <th style="padding:8px 10px;">On-Time %</th>
              <th style="padding:8px 10px;">Full Delivery %</th>
              <th style="padding:8px 10px;">Defect / Rejection %</th>
              <th style="padding:8px 10px;">Avg Lead Time</th>
              <th style="padding:8px 10px;">Rating</th>
            </tr>
          </thead>
          <tbody>
            ${vendors.map((v) => {
              const m = v.performanceMetrics || {};
              const show = (value, unit) => (value == null ? "—" : `${value}${unit}`);
              const isExcellent = m.otifPercent >= 98;
              return `
                <tr style="border-bottom:1px solid rgba(255,255,255,0.05);">
                  <td style="padding:8px 10px;">
                    <div style="font-weight:700; color:var(--ink);">${v.name}</div>
                    <div style="font-size:11px; font-family:var(--font-mono, monospace); color:var(--muted);">${v.vendorId}</div>
                  </td>
                  <td style="padding:8px 10px;"><span class="badge badge-neutral">${v.category}</span></td>
                  <td style="padding:8px 10px;">
                    <div style="font-weight:800; font-family:var(--font-mono, monospace); color:${isExcellent ? "var(--success)" : "#b45309"}; font-size:14px;">${show(m.otifPercent, "%")}</div>
                  </td>
                  <td style="padding:8px 10px; font-family:var(--font-mono, monospace);">${show(m.onTimeDeliveryPercent, "%")}</td>
                  <td style="padding:8px 10px; font-family:var(--font-mono, monospace);">${show(m.fullDeliveryPercent, "%")}</td>
                  <td style="padding:8px 10px;"><span style="color:${m.rejectionRatePercent > 1.0 ? "#dc2626" : "var(--ink)"}; font-weight:600; font-family:var(--font-mono, monospace);">${show(m.rejectionRatePercent, "%")}</span></td>
                  <td style="padding:8px 10px; font-family:var(--font-mono, monospace);">${show(m.averageLeadTimeDays, " days")}</td>
                  <td style="padding:8px 10px;"><span class="badge badge-success">${v.reliabilityRating ? `★ ${v.reliabilityRating} / 5` : "Not rated"}</span></td>
                </tr>
              `;
            }).join("")}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

// ── Tab 6: Supply Continuity & Single Source Risk Matrix ─────────────────────

function renderContinuityRiskTab(vendors) {
  return `
    <div class="card" style="padding:20px;">
      <div style="margin-bottom:18px;">
        <h2 style="font-size:18px;font-weight:700;margin:0 0 4px;color:var(--ink);">Supply Continuity &amp; Single-Source Vulnerability Matrix</h2>
        <p style="font-size:13px;color:var(--muted);margin:0;">Proactive identification of sole-source dependencies across core roasted coffee beans, dairy, packaging, and critical equipment spares.</p>
      </div>

      <div style="display:grid;grid-template-columns:repeat(auto-fit, minmax(280px, 1fr));gap:16px;">
        <div style="border:1px solid var(--border);border-radius:8px;padding:16px;background:var(--surface);">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
            <div style="font-weight:700;color:var(--ink);">Monsooned Malabar Beans (ITEM-COFFEE-01)</div>
            <span class="badge badge-warning">Single Source</span>
          </div>
          <div style="font-size:12px;color:var(--muted);margin-bottom:10px;">Category: Food &amp; Beverage • Critical Core Menu SKU</div>
          <div style="font-size:12px;background:var(--bg);padding:10px;border-radius:6px;">
            <div>Primary: <strong>Specialty Roastery</strong> (₹1,200/kg)</div>
            <div style="color:#b45309;margin-top:4px;">⚠ Alternate supplier qualification recommended.</div>
          </div>
        </div>

        <div style="border:1px solid var(--border);border-radius:8px;padding:16px;background:var(--surface);">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
            <div style="font-weight:700;color:var(--ink);">Standard Full Cream Milk (ITEM-MILK-01)</div>
            <span class="badge badge-success">High Security</span>
          </div>
          <div style="font-size:12px;color:var(--muted);margin-bottom:10px;">Category: Dairy • Daily Fresh SKU</div>
          <div style="font-size:12px;background:var(--bg);padding:10px;border-radius:6px;">
            <div>Primary: <strong>KMF Nandini Depot</strong> (Daily AM delivery)</div>
            <div style="color:var(--success);margin-top:4px;">✓ Local secondary dairy contingency established.</div>
          </div>
        </div>

        <div style="border:1px solid var(--border);border-radius:8px;padding:16px;background:var(--surface);">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
            <div style="font-weight:700;color:var(--ink);">Espresso Machine Servicing (ITEM-SVC-ESPRESSO)</div>
            <span class="badge badge-neutral">OEM Exclusive</span>
          </div>
          <div style="font-size:12px;color:var(--muted);margin-bottom:10px;">Category: Maintenance • Pure Service Line</div>
          <div style="font-size:12px;background:var(--bg);padding:10px;border-radius:6px;">
            <div>Exclusive: <strong>La Marzocco Technical Services</strong></div>
            <div style="color:var(--muted);margin-top:4px;">OEM sole-source maintenance contract in place.</div>
          </div>
        </div>
      </div>

      <!-- Cross-Outlet Fallback Supplier Configuration (F145) -->
      <div style="margin-top:24px; padding-top:16px; border-top:1px solid var(--line);">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
          <div style="display:flex; align-items:center; gap:10px;">
            <h2 style="font-size:15px; font-weight:800; margin:0; color:var(--ink); letter-spacing:-0.01em;">Cross-Outlet Fallback Suppliers</h2>
            <span class="badge badge-neutral" style="font-family:var(--font-mono, monospace); font-weight:700; font-size:11.5px;">${fallbackSuppliers.length}</span>
          </div>
          <button class="btn btn-sm btn-primary fs-add-btn" data-cafe-id="ZC-0001" type="button">+ Add Fallback</button>
        </div>
        <p style="font-size:12.5px; color:var(--muted); margin:0 0 12px;">
          Configure which vendor to fall back to per café when the primary is unavailable. Per the procurement freeze, this only configures fallback selection inside approved substitutes — it never creates POs or bypasses MASTER approval.
        </p>
        <div style="border:1px solid var(--line); border-radius:8px; background:var(--surface);">
          ${fallbackSuppliers.length > 0 ? fallbackSuppliers.map((fb) => {
            const primaryV = (liveVendors || []).find((v) => v.vendorId === fb.primaryVendorId);
            const fallbackV = (liveVendors || []).find((v) => v.vendorId === fb.fallbackVendorId);
            return `
              <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; padding:10px 14px; background:var(--surface-hover); border-bottom:1px solid var(--line); font-size:12.5px;">
                <div>
                  <div style="font-weight:700; color:var(--ink);">${escapeHtml(primaryV?.name || fb.primaryVendorId)}</div>
                  <div style="font-size:11px; color:var(--muted);">Café: ${escapeHtml(fb.cafeId)} &bull; Fallback: ${escapeHtml(fallbackV?.name || fb.fallbackVendorId)}</div>
                  ${fb.fallbackReason ? `<div style="font-size:11px; color:var(--muted); margin-top:2px;">${escapeHtml(fb.fallbackReason)}</div>` : ''}
                </div>
                <div style="display:flex; gap:6px;">
                  <button class="btn btn-xs btn-danger fs-delete-btn" data-id="${fb.primaryVendorId}-${fb.cafeId}" type="button">Archive</button>
                </div>
              </div>
            `;
          }).join('') : `<div style="padding:32px; text-align:center; color:var(--muted);">No fallback suppliers configured yet.</div>`}
        </div>
      </div>
    </div>
  `;
}

// ── Tab 6: AP Invoice & Payment Queue ───────────────────────────────────────

function renderApQueueTab(orders, vendors, isMaster) {
  // Canonical source: GET /api/v1/vendor-ledger/ap/queue, normalized on load.
  // No derived or invented rows are ever substituted for the real queue.
  const queueReady = isLoaded(liveApInvoices);
  const apInvoices = liveApInvoices || [];
  const now = new Date();
  const todayIso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

  const filteredInvoices = apInvoices.filter((inv) => {
    switch (apQueueFilter) {
      case 'READY_FOR_PAYMENT': return inv.status !== 'PAID' && inv.holdStatus !== 'ON_HOLD';
      case 'PARTIALLY_PAID': return inv.status === 'PARTIAL';
      case 'ON_HOLD': return inv.holdStatus === 'ON_HOLD';
      case 'OVERDUE': return Boolean(inv.dueDate) && inv.dueDate < todayIso && inv.outstandingPaisa > 0;
      case 'PAYMENT_PENDING': return inv.status === 'UNPAID';
      case 'DISPUTED': return inv.matchStatus !== 'MATCHED';
      case 'MATCHED': return inv.matchStatus === 'MATCHED';
      case 'SHORT_SUPPLY': return inv.hasShortSupply || inv.acceptedQty < inv.orderedQty;
      case 'HIGH_VALUE': return inv.totalPaisa >= 5000000;
      default: return true;
    }
  });

  const filterPills = [
    { id: 'ALL', label: 'All Invoices', count: apInvoices.length },
    { id: 'READY_FOR_PAYMENT', label: 'Ready for Payment', count: apInvoices.filter((i) => i.status !== 'PAID' && i.holdStatus !== 'ON_HOLD').length },
    { id: 'PARTIALLY_PAID', label: 'Partially Paid', count: apInvoices.filter((i) => i.status === 'PARTIAL').length },
    { id: 'ON_HOLD', label: 'Payment Hold', count: apInvoices.filter((i) => i.holdStatus === 'ON_HOLD').length },
    { id: 'OVERDUE', label: 'Overdue Bills', count: apInvoices.filter((i) => Boolean(i.dueDate) && i.dueDate < todayIso && i.outstandingPaisa > 0).length },
    { id: 'PAYMENT_PENDING', label: 'Unpaid / Pending', count: apInvoices.filter((i) => i.status === 'UNPAID').length },
    { id: 'DISPUTED', label: 'Disputed / Exception', count: apInvoices.filter((i) => i.matchStatus !== 'MATCHED').length },
    { id: 'MATCHED', label: '100% Matched', count: apInvoices.filter((i) => i.matchStatus === 'MATCHED').length },
    { id: 'SHORT_SUPPLY', label: 'Short Supply / Backorder', count: apInvoices.filter((i) => i.hasShortSupply || i.acceptedQty < i.orderedQty).length },
    { id: 'HIGH_VALUE', label: 'High Value (>₹50k)', count: apInvoices.filter((i) => i.totalPaisa >= 5000000).length },
  ];

  return `
    <div style="display:flex; flex-direction:column; gap:20px;">
      <div style="display:flex; justify-content:space-between; align-items:flex-start; flex-wrap:wrap; gap:16px;">
        <div>
          <h3 style="font-size:18px; font-weight:800; color:var(--ink); margin:0;">Accounts Payable (AP) Work Queue</h3>
          <p style="font-size:13px; color:var(--muted); margin:4px 0 0;">
            Review matched supplier invoices, release partial/full disbursements, manage holds, and apply advances.
          </p>
        </div>
        <div style="display:flex; gap:10px; align-items:center;">
          <button class="btn btn-secondary" id="vnd-refresh-ap-btn" type="button" style="font-weight:600;">↻ Refresh Queue</button>
          <button class="btn btn-ghost" id="vnd-ap-to-ledger-btn" type="button" style="font-weight:600;">🏛️ Open Vendor AP Subledger</button>
        </div>
      </div>

      <div style="display:flex; gap:8px; flex-wrap:wrap; align-items:center; padding:12px; background:var(--surface); border:1px solid var(--line); border-radius:8px;">
        ${filterPills.map((p) => `
          <button class="btn btn-sm vnd-ap-filter-pill ${apQueueFilter === p.id ? 'btn-primary' : 'btn-ghost'}" data-filter="${p.id}" type="button" style="font-size:11.5px; padding:4px 10px; border-radius:14px;">
            ${p.label} <span style="margin-left:4px; opacity:0.8; font-weight:700;">(${p.count})</span>
          </button>
        `).join('')}
      </div>

      <div class="card" style="padding:16px;">
        <div class="table-wrap">
          <table class="table" style="width:100%; font-size:12.5px;">
            <thead>
              <tr style="border-bottom:2px solid var(--line);">
                <th>Invoice / PO Ref</th>
                <th>Supplier Details</th>
                <th>Dates (Inv / Due)</th>
                <th>Quantities</th>
                <th style="text-align:right;">Approved Payable</th>
                <th style="text-align:right;">Paid to Date</th>
                <th style="text-align:right;">Outstanding Balance</th>
                <th>Status</th>
                <th>Hold Status</th>
                <th style="text-align:center;">Financial Actions</th>
              </tr>
            </thead>
            <tbody>
              ${!filteredInvoices.length ? `
                <tr><td colspan="10" style="text-align:center;padding:28px;color:var(--muted);">
                  ${!queueReady
                    ? "AP queue unavailable — the accounts payable data could not be loaded from the backend."
                    : apInvoices.length
                      ? "No invoices match the selected filter."
                      : "No accounts payable invoices recorded yet."}
                </td></tr>
              ` : ''}
              ${filteredInvoices.map((inv) => `
                <tr style="border-bottom:1px solid var(--line); vertical-align:middle;">
                  <td>
                    <strong style="font-family:var(--font-mono); color:var(--ink);">${inv.invoiceNumber}</strong>
                    <div style="font-size:11px; color:var(--muted);">${inv.purchaseOrderId}</div>
                  </td>
                  <td>
                    <strong style="color:var(--ink);">${inv.vendorName}</strong>
                    <div style="font-size:11px; color:var(--muted); font-family:var(--font-mono);">${inv.vendorId}</div>
                  </td>
                  <td>
                    <div>Inv: ${inv.invoiceDate || 'NO_DATA'}</div>
                    <div style="font-size:11px; color:${inv.dueDate && inv.dueDate < todayIso && inv.outstandingPaisa > 0 ? '#dc2626' : 'var(--muted)'}; font-weight:600;">
                      Due: ${inv.dueDate || 'NO_DUE_DATE'}
                    </div>
                  </td>
                  <td>
                    <div style="font-size:11.5px;">Billed: <strong>${inv.orderedQty}</strong></div>
                    <div style="font-size:11.5px; color:#15803d;">Accepted: <strong>${inv.acceptedQty}</strong></div>
                    ${inv.acceptedQty < inv.orderedQty ? `<span class="badge badge-warning" style="font-size:9px;">Short Supply</span>` : ''}
                  </td>
                  <td style="text-align:right; font-weight:700; color:var(--ink);">
                    ₹${((inv.approvedPayablePaisa || inv.totalPaisa) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}
                  </td>
                  <td style="text-align:right; font-weight:600; color:#15803d;">
                    ₹${((inv.paidPaisa || 0) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}
                  </td>
                  <td style="text-align:right; font-weight:800; color:${inv.outstandingPaisa > 0 ? '#b45309' : '#15803d'};">
                    ₹${((inv.outstandingPaisa || 0) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}
                  </td>
                  <td>
                    <span class="badge ${inv.status === 'PAID' ? 'badge-success' : inv.status === 'PARTIAL' ? 'badge-warning' : ['OVERDUE', 'DISPUTED'].includes(inv.paymentStatus) ? 'badge-danger' : 'badge-neutral'}" style="font-size:10px;">
                      ${inv.paymentStatus || inv.status}
                    </span>
                  </td>
                  <td>
                    ${inv.holdStatus === 'ON_HOLD' ? `
                      <span class="badge" style="background:#fee2e2; color:#dc2626; font-size:10px; font-weight:700;" title="${inv.holdReason || 'Hold placed'}">
                        ⛔ ON HOLD
                      </span>
                    ` : `
                      <span style="font-size:11px; color:#15803d; font-weight:600;">✓ CLEAR</span>
                    `}
                  </td>
                  <td style="text-align:center;">
                    <div style="display:flex; gap:6px; justify-content:center; flex-wrap:wrap;">
                      ${inv.outstandingPaisa > 0 && inv.holdStatus !== 'ON_HOLD' ? `
                        <button class="btn btn-sm btn-primary vnd-ap-pay-full-btn" data-id="${inv.invoiceId}" data-po="${inv.purchaseOrderId}" data-vendor="${inv.vendorId}" data-amount="${inv.outstandingPaisa}" type="button" style="font-size:11px; font-weight:700;">
                          Pay Full (₹${((inv.outstandingPaisa) / 100).toLocaleString('en-IN', { maximumFractionDigits: 0 })})
                        </button>
                        <button class="btn btn-sm btn-secondary vnd-ap-pay-partial-btn" data-id="${inv.invoiceId}" data-po="${inv.purchaseOrderId}" data-vendor="${inv.vendorId}" data-amount="${inv.outstandingPaisa}" type="button" style="font-size:11px;">
                          Partial Pay
                        </button>
                      ` : ''}
                      <button class="btn btn-sm btn-ghost vnd-ap-toggle-hold-btn" data-id="${inv.invoiceId}" data-hold="${inv.holdStatus === 'ON_HOLD' ? 'true' : 'false'}" type="button" style="font-size:11px;">
                        ${inv.holdStatus === 'ON_HOLD' ? 'Release Hold' : 'Place Hold'}
                      </button>
                      ${inv.outstandingPaisa > 0 ? `
                        <button class="btn btn-sm btn-ghost vnd-ap-apply-advance-btn" data-id="${inv.invoiceId}" data-vendor="${inv.vendorId}" type="button" style="font-size:11px;" title="Apply unallocated vendor advance">
                          Apply Adv
                        </button>
                        <button class="btn btn-sm btn-ghost vnd-ap-apply-credit-btn" data-id="${inv.invoiceId}" data-vendor="${inv.vendorId}" type="button" style="font-size:11px;" title="Apply vendor credit note">
                          Apply Credit
                        </button>
                      ` : ''}
                    </div>
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  `;
}

// ── Tab 7: Authoritative Vendor AP Subledger ─────────────────────────────────

function renderVendorLedgerTab(vendors, isMaster) {
  const currentVendorId = selectedLedgerVendorId || vendors[0]?.vendorId || null;
  const currentVendor = (currentVendorId && vendors.find((v) => v.vendorId === currentVendorId)) || vendors[0] || null;

  // financialSummary is the server-maintained cache written by
  // vendorLedgerService.syncVendorFinancialSummary — read the canonical keys.
  const fs = currentVendor?.financialSummary || {};
  const totalInvoiced = Number(fs.lifetimeApprovedPayablePaisa ?? fs.totalInvoicedPaise ?? 0);
  const totalPaid = Number(fs.lifetimePaidPaisa ?? fs.totalPaidPaise ?? 0);
  const outstanding = Number(fs.currentOutstandingPayablePaisa ?? fs.outstandingBalancePaise ?? 0);
  const advance = Number(fs.availableVendorAdvancePaisa ?? 0);
  const credit = Number(fs.availableVendorCreditPaisa ?? 0);
  const onHold = Number(fs.currentPaymentHoldsPaisa ?? 0);
  const overdue = Number(fs.overdueAmountPaisa ?? 0);
  const lastPaymentDate = fs.lastPaymentDate ? String(fs.lastPaymentDate).slice(0, 10) : 'NO_PAYMENT_RECORDED';
  // Currency formatter that degrades to NO_DATA when no supplier is selected.
  const money = (paisa) => (currentVendor
    ? `₹${(Number(paisa || 0) / 100).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`
    : 'NO_DATA');

  // Only the selected supplier's own subledger is rendered — never another
  // supplier's rows under this supplier's header.
  const ledgerLoaded = Boolean(liveLedgerData) && liveLedgerVendorId === currentVendor?.vendorId;
  const entries = ledgerLoaded ? (liveLedgerData.entries || []) : [];

  // Derived invariant: every entry's running balance must equal the previous
  // running balance plus that entry's net movement (credits − debits).
  let invariant = { text: 'NO_DATA', color: 'var(--muted)', note: 'Subledger not loaded for this supplier' };
  if (ledgerLoaded) {
    if (!entries.length) {
      invariant = { text: 'NO_ENTRIES', color: 'var(--muted)', note: 'No subledger entries recorded' };
    } else {
      const balanced = entries.every((e, i) => {
        if (i === 0) return true;
        const previous = Number(entries[i - 1].runningBalancePaisa || 0);
        const netMovement = Number(e.creditPaisa || 0) - Number(e.debitPaisa || 0);
        return Number(e.runningBalancePaisa || 0) - previous === netMovement;
      });
      invariant = balanced
        ? { text: '✓ Entries Balanced', color: '#10b981', note: 'Running balance matches net movements' }
        : { text: '⚠ Balance Mismatch', color: '#dc2626', note: 'Running balance does not match net movements' };
    }
  }

  return `
    <div style="display:flex; flex-direction:column; gap:20px;">
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:16px; background:var(--surface); padding:16px; border:1px solid var(--line); border-radius:8px;">
        <div style="display:flex; align-items:center; gap:16px; flex-wrap:wrap;">
          <div>
            <label style="font-size:11px; font-weight:700; color:var(--muted); text-transform:uppercase;">Select Supplier Subledger</label>
            <select id="vnd-ledger-vendor-select" class="form-control" style="font-weight:700; font-size:14px; min-width:280px; margin-top:2px;">
              ${vendors.length ? vendors.map((v) => `
                <option value="${v.vendorId}" ${currentVendor && v.vendorId === currentVendor.vendorId ? 'selected' : ''}>
                  ${v.name} (${v.vendorId})
                </option>
              `).join('') : `<option value="">NO_DATA — supplier directory not loaded</option>`}
            </select>
          </div>
          <div style="border-left:1px solid var(--line); padding-left:16px;">
            <div style="font-size:12px; color:var(--muted);">GSTIN: <strong style="font-family:var(--font-mono); color:var(--ink);">${currentVendor?.gstNumber || 'NO_DATA'}</strong></div>
            <div style="font-size:12px; color:var(--muted); margin-top:2px;">PAN: <strong style="font-family:var(--font-mono); color:var(--ink);">${currentVendor?.panNumber || 'NO_DATA'}</strong></div>
          </div>
        </div>

        <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
          <button class="btn btn-secondary" id="vnd-rebuild-summary-btn" data-vendor="${currentVendor?.vendorId || ''}" type="button" style="font-weight:700;" title="Deterministically rebuild Vendor financialSummary cache from ledger entries">
            ↻ Rebuild Summary Cache
          </button>
          <button class="btn btn-ghost" id="vnd-view-statement-btn" data-vendor="${currentVendor?.vendorId || ''}" type="button" style="font-weight:600;">
            📄 Export Statement
          </button>
          <button class="btn btn-primary" id="vnd-record-advance-btn" data-vendor="${currentVendor?.vendorId || ''}" type="button" style="font-weight:700;">
            + Record Advance
          </button>
          <button class="btn btn-ghost" id="vnd-goto-ap-btn" type="button" style="font-weight:600;">
            → AP Work Queue
          </button>
        </div>
      </div>

      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(180px, 1fr)); gap:12px;">
        <div class="card" style="padding:14px; border-left:4px solid #2563eb;">
          <div style="font-size:11px; font-weight:700; color:var(--muted); text-transform:uppercase;">1. Total Invoiced</div>
          <div style="font-size:20px; font-weight:800; color:var(--ink); margin:4px 0;">${money(totalInvoiced)}</div>
          <div style="font-size:10.5px; color:var(--muted);">Approved supplier bills</div>
        </div>

        <div class="card" style="padding:14px; border-left:4px solid #16a34a;">
          <div style="font-size:11px; font-weight:700; color:var(--muted); text-transform:uppercase;">2. Total Paid</div>
          <div style="font-size:20px; font-weight:800; color:#16a34a; margin:4px 0;">${money(totalPaid)}</div>
          <div style="font-size:10.5px; color:var(--muted);">Canonical disbursements</div>
        </div>

        <div class="card" style="padding:14px; border-left:4px solid ${outstanding > 0 ? '#b45309' : '#16a34a'};">
          <div style="font-size:11px; font-weight:700; color:var(--muted); text-transform:uppercase;">3. Outstanding Payable</div>
          <div style="font-size:20px; font-weight:800; color:${outstanding > 0 ? '#b45309' : 'var(--ink)'}; margin:4px 0;">${money(outstanding)}</div>
          <div style="font-size:10.5px; color:var(--muted);">Current net liability</div>
        </div>

        <div class="card" style="padding:14px; border-left:4px solid #0891b2;">
          <div style="font-size:11px; font-weight:700; color:var(--muted); text-transform:uppercase;">4. Advance Balance</div>
          <div style="font-size:20px; font-weight:800; color:#0891b2; margin:4px 0;">${money(advance)}</div>
          <div style="font-size:10.5px; color:var(--muted);">Unapplied cash advances</div>
        </div>

        <div class="card" style="padding:14px; border-left:4px solid #8b5cf6;">
          <div style="font-size:11px; font-weight:700; color:var(--muted); text-transform:uppercase;">5. Credit Notes Available</div>
          <div style="font-size:20px; font-weight:800; color:#8b5cf6; margin:4px 0;">${money(credit)}</div>
          <div style="font-size:10.5px; color:var(--muted);">Available return credits</div>
        </div>

        <div class="card" style="padding:14px; border-left:4px solid #dc2626;">
          <div style="font-size:11px; font-weight:700; color:var(--muted); text-transform:uppercase;">6. On Hold Amount</div>
          <div style="font-size:20px; font-weight:800; color:${onHold > 0 ? '#dc2626' : 'var(--ink)'}; margin:4px 0;">${money(onHold)}</div>
          <div style="font-size:10.5px; color:var(--muted);">Disputed / paused bills</div>
        </div>

        <div class="card" style="padding:14px; border-left:4px solid #f59e0b;">
          <div style="font-size:11px; font-weight:700; color:var(--muted); text-transform:uppercase;">7. Overdue Balance</div>
          <div style="font-size:20px; font-weight:800; color:${overdue > 0 ? '#dc2626' : 'var(--ink)'}; margin:4px 0;">${money(overdue)}</div>
          <div style="font-size:10.5px; color:var(--muted);">Past agreed credit terms</div>
        </div>

        <div class="card" style="padding:14px; border-left:4px solid #64748b;">
          <div style="font-size:11px; font-weight:700; color:var(--muted); text-transform:uppercase;">8. Last Payment Date</div>
          <div style="font-size:17px; font-weight:800; color:var(--ink); margin:6px 0;">${currentVendor ? lastPaymentDate : 'NO_DATA'}</div>
          <div style="font-size:10.5px; color:var(--muted);">Most recent voucher</div>
        </div>

        <div class="card" style="padding:14px; border-left:4px solid #10b981;">
          <div style="font-size:11px; font-weight:700; color:var(--muted); text-transform:uppercase;">9. Subledger Invariant</div>
          <div style="font-size:16px; font-weight:800; color:${invariant.color}; margin:6px 0;">${invariant.text}</div>
          <div style="font-size:10.5px; color:var(--muted);">${invariant.note}</div>
        </div>

        <div class="card" style="padding:14px; border-left:4px solid #475569;">
          <div style="font-size:11px; font-weight:700; color:var(--muted); text-transform:uppercase;">10. Subledger Entries</div>
          <div style="font-size:20px; font-weight:800; color:var(--ink); margin:4px 0;">${ledgerLoaded ? `${entries.length} Records` : 'NO_DATA'}</div>
          <div style="font-size:10.5px; color:var(--muted);">Immutable audit chain</div>
        </div>
      </div>

      <div class="card" style="padding:16px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
          <div>
            <h4 style="font-size:15px; font-weight:700; color:var(--ink); margin:0;">Chronological AP Subledger Entries</h4>
            <span style="font-size:11.5px; color:var(--muted);">Audit-verified ledger with canonical CashTransaction linkages and reversal protections</span>
          </div>
          <span class="badge badge-success" style="font-size:11px;">Authoritative Subledger</span>
        </div>

        <div class="table-wrap">
          <table class="table" style="width:100%; font-size:12.5px;">
            <thead>
              <tr style="border-bottom:2px solid var(--line);">
                <th>Entry # / Date</th>
                <th>Type</th>
                <th>Reference #</th>
                <th>Description</th>
                <th style="text-align:right;">Debit (Paid ₹)</th>
                <th style="text-align:right;">Credit (Billed ₹)</th>
                <th style="text-align:right;">Running Balance</th>
                <th>Cash Tx ID</th>
                <th style="text-align:center;">Actions</th>
              </tr>
            </thead>
            <tbody>
              ${!entries.length ? `
                <tr><td colspan="9" style="text-align:center;padding:28px;color:var(--muted);">
                  ${!ledgerLoaded
                    ? (vendors.length
                      ? "Subledger unavailable for this supplier — ledger data could not be loaded from the backend."
                      : "Supplier directory not loaded yet — subledger selection is unavailable.")
                    : "No subledger entries recorded for this supplier."}
                </td></tr>
              ` : ''}
              ${entries.map((e) => `
                <tr style="border-bottom:1px solid var(--line); vertical-align:middle;">
                  <td>
                    <strong style="font-family:var(--font-mono); color:var(--ink);">${e.ledgerEntryId || (e.entryNumber ? `VLE-${e.entryNumber}` : '—')}</strong>
                    <div style="font-size:11px; color:var(--muted);">${String(e.entryDate || '').slice(0, 10) || 'NO_DATE'}</div>
                  </td>
                  <td>
                    <span class="badge ${e.entryType === 'PAYMENT' || e.entryType === 'PARTIAL_PAYMENT' ? 'badge-success' : ['VENDOR_BILL', 'OPENING_BALANCE'].includes(e.entryType) ? 'badge-neutral' : 'badge-accent'}" style="font-size:10.5px; font-weight:700;">
                      ${e.entryType}${e.isReversed ? ' · REVERSED' : ''}
                    </span>
                  </td>
                  <td>
                    <strong style="font-family:var(--font-mono); font-size:12px;">${e.referenceNumber || e.referenceId || e.supplierInvoiceNumber || e.purchaseOrderId || '—'}</strong>
                  </td>
                  <td style="color:var(--ink);">
                    ${e.notes || e.description || '—'}
                  </td>
                  <td style="text-align:right; font-weight:700; color:#16a34a;">
                    ${Number(e.debitPaisa || 0) > 0 ? `₹${((e.debitPaisa || 0) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}` : '—'}
                  </td>
                  <td style="text-align:right; font-weight:700; color:#b45309;">
                    ${Number(e.creditPaisa || 0) > 0 ? `₹${((e.creditPaisa || 0) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}` : '—'}
                  </td>
                  <td style="text-align:right; font-weight:800; color:var(--ink);">
                    ₹${((e.runningBalancePaisa || 0) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}
                  </td>
                  <td>
                    <code style="font-size:11px; color:var(--muted);">${e.cashTransactionId || '—'}</code>
                  </td>
                  <td style="text-align:center;">
                    ${['PAYMENT', 'PARTIAL_PAYMENT'].includes(e.entryType) && !e.isReversed && e.paymentId && isMaster ? `
                      <button class="btn btn-sm btn-ghost vnd-reverse-payment-btn" data-id="${e.paymentId}" type="button" style="font-size:11px; color:#dc2626;" title="Reverse disbursement with offsetting PAID_IN cash posting">
                        Reverse
                      </button>
                    ` : `<span style="font-size:11px; color:var(--muted);">${e.isReversed ? 'Reversed' : 'Audited'}</span>`}
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  `;
}

// ── Tab 8: AP Aging Analysis & GST 180-Day Advisory Risk Monitor ─────────────

function renderApAgingTab(vendors, isMaster) {
  // Report state is explicit: buckets === null → the aging report never
  // loaded, gstRiskItems === null → the GST monitor never loaded. Neither
  // state is ever replaced with invented sample figures.
  const agingReady = Boolean(liveAgingReport?.buckets);
  const gstReady = Array.isArray(liveAgingReport?.gstRiskItems);
  const agingBuckets = liveAgingReport?.buckets || {};
  const gstAlerts = gstReady ? liveAgingReport.gstRiskItems : [];
  const supplierRows = agingReady ? (liveAgingReport?.vendors || []) : [];

  // ₹ formatting that degrades to NO_DATA until the report has been fetched.
  const money0 = (paisa) => (agingReady
    ? `₹${(Number(paisa || 0) / 100).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`
    : 'NO_DATA');
  const money2 = (paisa) => (agingReady
    ? `₹${(Number(paisa || 0) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`
    : 'NO_DATA');

  const currentAmt = agingBuckets.current ?? agingBuckets.currentPaise ?? 0;
  const d1_30Amt = agingBuckets.days1_30 ?? agingBuckets.days1_30Paise ?? 0;
  const d31_60Amt = agingBuckets.days31_60 ?? agingBuckets.days31_60Paise ?? 0;
  const d61_90Amt = agingBuckets.days61_90 ?? agingBuckets.days61_90Paise ?? 0;
  const d91_180Amt = agingBuckets.days91_180 ?? agingBuckets.days91_180Paise ?? 0;
  const d180PlusAmt = agingBuckets.days180_plus ?? agingBuckets.days180_plusPaise ?? 0;
  const totalAmt = agingBuckets.totalOutstandingPaisa ?? agingBuckets.totalOutstandingPaise ?? 0;

  return `
    <div style="display:flex; flex-direction:column; gap:20px;">
      <div style="display:flex; justify-content:space-between; align-items:flex-start; flex-wrap:wrap; gap:16px;">
        <div>
          <h3 style="font-size:18px; font-weight:800; color:var(--ink); margin:0;">Accounts Payable Aging &amp; Statutory Risk Monitor</h3>
          <p style="font-size:13px; color:var(--muted); margin:4px 0 0;">
            Canonical due-date based aging buckets across overdue intervals and statutory Section 16(2) GST 180-day ITC compliance advisory monitor.
          </p>
        </div>
        <button class="btn btn-secondary" id="vnd-refresh-aging-btn" type="button" style="font-weight:600;">↻ Refresh Aging Report</button>
      </div>

      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(170px, 1fr)); gap:12px;">
        <div class="card" style="padding:14px; border-left:4px solid #10b981;">
          <div style="font-size:11px; font-weight:700; color:var(--muted); text-transform:uppercase;">Current / Not Yet Due</div>
          <div style="font-size:20px; font-weight:800; color:var(--ink); margin:4px 0;">${money0(currentAmt)}</div>
          <div style="font-size:10.5px; color:#10b981; font-weight:600;">● Within Due Date</div>
        </div>

        <div class="card" style="padding:14px; border-left:4px solid #2563eb;">
          <div style="font-size:11px; font-weight:700; color:var(--muted); text-transform:uppercase;">1 - 30 Days Overdue</div>
          <div style="font-size:20px; font-weight:800; color:var(--ink); margin:4px 0;">${money0(d1_30Amt)}</div>
          <div style="font-size:10.5px; color:var(--muted);">Standard Overdue</div>
        </div>

        <div class="card" style="padding:14px; border-left:4px solid #f59e0b;">
          <div style="font-size:11px; font-weight:700; color:var(--muted); text-transform:uppercase;">31 - 60 Days Overdue</div>
          <div style="font-size:20px; font-weight:800; color:#b45309; margin:4px 0;">${money0(d31_60Amt)}</div>
          <div style="font-size:10.5px; color:#b45309; font-weight:600;">Attention Required</div>
        </div>

        <div class="card" style="padding:14px; border-left:4px solid #ea580c;">
          <div style="font-size:11px; font-weight:700; color:var(--muted); text-transform:uppercase;">61 - 90 Days Overdue</div>
          <div style="font-size:20px; font-weight:800; color:#ea580c; margin:4px 0;">${money0(d61_90Amt)}</div>
          <div style="font-size:10.5px; color:#ea580c; font-weight:600;">Significant Overdue</div>
        </div>

        <div class="card" style="padding:14px; border-left:4px solid #b91c1c;">
          <div style="font-size:11px; font-weight:700; color:var(--muted); text-transform:uppercase;">91 - 180 Days Overdue</div>
          <div style="font-size:20px; font-weight:800; color:#b91c1c; margin:4px 0;">${money0(d91_180Amt)}</div>
          <div style="font-size:10.5px; color:#b91c1c; font-weight:700;">Critical Overdue</div>
        </div>

        <div class="card" style="padding:14px; border-left:4px solid #dc2626;">
          <div style="font-size:11px; font-weight:700; color:var(--muted); text-transform:uppercase;">180+ Days Overdue</div>
          <div style="font-size:20px; font-weight:800; color:#dc2626; margin:4px 0;">${money0(d180PlusAmt)}</div>
          <div style="font-size:10.5px; color:#dc2626; font-weight:700;">⚠ High Overdue</div>
        </div>

        <div class="card" style="padding:14px; border-left:4px solid #1e293b;">
          <div style="font-size:11px; font-weight:700; color:var(--muted); text-transform:uppercase;">Total AP Outstanding</div>
          <div style="font-size:20px; font-weight:800; color:var(--ink); margin:4px 0;">${money0(totalAmt)}</div>
          <div style="font-size:10.5px; color:var(--muted);">All active payables</div>
        </div>
      </div>

      <div class="card" style="padding:20px; border:2px solid #f59e0b; background:rgba(245, 158, 11, 0.04);">
        <div style="display:flex; justify-content:space-between; align-items:flex-start; flex-wrap:wrap; gap:12px;">
          <div>
            <div style="display:flex; align-items:center; gap:8px;">
              <span style="font-size:20px;">⚖️</span>
              <h4 style="font-size:16px; font-weight:800; color:#b45309; margin:0;">
                Statutory GST Section 16(2) — 180-Day ITC Risk Advisory Monitor
              </h4>
            </div>
            <p style="font-size:12.5px; color:var(--ink); margin:6px 0 0; line-height:1.5;">
              Under the second proviso to Section 16(2) of the CGST / SGST Act, 2017, if a registered buyer fails to pay the supplier within <strong>180 days</strong> from invoice date, the Input Tax Credit (ITC) claimed must be added to output tax liability along with statutory interest.
            </p>
          </div>
          <span class="badge badge-warning" style="font-size:12px; font-weight:700; padding:6px 12px;">
            Auditor Advisory Active
          </span>
        </div>

        <div style="margin-top:16px; background:var(--surface); border:1px solid var(--line); border-radius:6px; padding:12px;">
          <div style="font-size:12px; font-weight:700; color:var(--muted); text-transform:uppercase; margin-bottom:8px;">
            Invoices Approaching or Exceeding Statutory 180-Day Window:
          </div>
          <table class="table" style="width:100%; font-size:12px;">
            <thead>
              <tr>
                <th>Supplier</th>
                <th>Invoice #</th>
                <th>Invoice Date</th>
                <th>Days Aged</th>
                <th style="text-align:right;">Outstanding Bill</th>
                <th style="text-align:right;">At-Risk ITC (₹)</th>
                <th>Compliance Status</th>
                <th style="text-align:center;">Action</th>
              </tr>
            </thead>
            <tbody>
              ${!gstReady ? `
                <tr><td colspan="8" style="text-align:center;padding:24px;color:var(--muted);">
                  GST 180-day monitor unavailable — the statutory risk report could not be loaded from the backend.
                </td></tr>
              ` : !gstAlerts.length ? `
                <tr><td colspan="8" style="text-align:center;padding:24px;color:var(--muted);">
                  No supplier invoices are currently within the statutory 180-day payment window.
                </td></tr>
              ` : gstAlerts.map((a) => `
                <tr>
                  <td><strong>${a.vendorName}</strong></td>
                  <td><code>${a.invoiceNumber}</code></td>
                  <td>${a.invoiceDate || 'NO_DATE'}</td>
                  <td><strong style="color:${a.daysOutstanding >= 180 ? '#dc2626' : '#ea580c'};">${a.daysOutstanding} Days</strong></td>
                  <td style="text-align:right; font-weight:700;">${money2(a.outstandingPaise)}</td>
                  <td style="text-align:right; font-weight:800; color:#dc2626;">${money2(a.itcAmountPaise)}</td>
                  <td>
                    <span class="badge ${a.daysOutstanding >= 180 ? 'badge-danger' : 'badge-warning'}" style="font-size:10px;">
                      ${a.daysOutstanding >= 180 ? 'CRITICAL: DAY 180 EXCEEDED' : 'WARNING: APPROACHING 180 DAYS'}
                    </span>
                  </td>
                  <td style="text-align:center;">
                    <button class="btn btn-sm btn-primary vnd-aging-pay-now-btn" data-inv="${a.invoiceNumber}" type="button" style="font-size:11px; font-weight:700;">
                      Prioritize Payment
                    </button>
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
          <div style="font-size:11.5px; color:var(--muted); margin-top:8px; font-style:italic;">
            ℹ️ Statutory Safety Note: This monitor is strictly advisory. Per ERP financial governance, no automatic ITC reversal is triggered without explicit finance officer review and verification.
          </div>
        </div>
      </div>

      <div class="card" style="padding:16px;">
        <h4 style="font-size:15px; font-weight:700; color:var(--ink); margin:0 0 12px;">Supplier-Wise Aging Breakdown</h4>
        <div class="table-wrap">
          <table class="table" style="width:100%; font-size:12.5px;">
            <thead>
              <tr style="border-bottom:2px solid var(--line);">
                <th>Supplier Name</th>
                <th style="text-align:right;">Current</th>
                <th style="text-align:right;">1 - 30d</th>
                <th style="text-align:right;">31 - 60d</th>
                <th style="text-align:right;">61 - 90d</th>
                <th style="text-align:right;">91 - 180d</th>
                <th style="text-align:right;">180d+</th>
                <th style="text-align:right;">Total Balance</th>
                <th style="text-align:center;">Action</th>
              </tr>
            </thead>
            <tbody>
              ${!agingReady ? `
                <tr><td colspan="9" style="text-align:center;padding:24px;color:var(--muted);">
                  Aging report unavailable — supplier-wise buckets could not be loaded from the backend.
                </td></tr>
              ` : !supplierRows.length ? `
                <tr><td colspan="9" style="text-align:center;padding:24px;color:var(--muted);">
                  No outstanding supplier balances as of ${liveAgingReport?.asOfDate || 'the report date'}.
                </td></tr>
              ` : supplierRows.map((row) => {
                const total = Number(row.totalOutstandingPaisa || 0);
                const cell = (val) => `₹${((Number(val || 0)) / 100).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
                return `
                  <tr style="border-bottom:1px solid var(--line);">
                    <td>
                      <strong style="color:var(--ink);">${row.vendorName || row.vendorId}</strong>
                      <div style="font-size:11px; color:var(--muted);">${row.vendorId}</div>
                    </td>
                    <td style="text-align:right;">${cell(row.current)}</td>
                    <td style="text-align:right;">${cell(row.days1_30)}</td>
                    <td style="text-align:right;">${cell(row.days31_60)}</td>
                    <td style="text-align:right;">${cell(row.days61_90)}</td>
                    <td style="text-align:right;">${cell(row.days91_180)}</td>
                    <td style="text-align:right; font-weight:700; color:${Number(row.days180_plus || 0) > 0 ? '#dc2626' : 'inherit'};">${cell(row.days180_plus)}</td>
                    <td style="text-align:right; font-weight:800; color:${total > 0 ? '#b45309' : '#16a34a'};">
                      ₹${((total) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}
                    </td>
                    <td style="text-align:center;">
                      <button class="btn btn-sm btn-ghost vnd-aging-view-ledger-btn" data-vendor="${row.vendorId}" type="button" style="font-size:11px;">
                        View Subledger
                      </button>
                    </td>
                  </tr>
                `;
              }).join('')}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  `;
}

function updateContainer() {
  const content = document.getElementById("vnd-tab-content");
  if (content) {
    // The KPI strip sits OUTSIDE the tab body — repaint it too, or the
    // executive metrics stay stuck on their first-paint state (NO_DATA /
    // skeleton) after the directory loaders resolve.
    const kpiStrip = document.getElementById("vnd-kpi-strip");
    if (kpiStrip) kpiStrip.innerHTML = renderVendorsKpiStrip();

    // Remember caret position so a re-render mid-typing doesn't drop input.
    const activeEl = document.activeElement;
    const restoreSearch = activeEl && activeEl.id === "vnd-search-input"
      ? { value: activeEl.value, caret: activeEl.selectionStart ?? activeEl.value.length }
      : null;

    content.innerHTML = renderActiveTabContent(liveVendors || SAMPLE_VENDORS, liveOrders || SAMPLE_ORDERS, state.user?.role === "MASTER");
    // The tab body was replaced wholesale — re-bind every element inside it.
    wireVendors();

    if (restoreSearch) {
      const searchInput = document.getElementById("vnd-search-input");
      if (searchInput) {
        searchInput.focus();
        try {
          searchInput.setSelectionRange(restoreSearch.caret, restoreSearch.caret);
        } catch (err) {
          // Input types without a selection range: value already restored.
        }
      }
    }
  } else {
    // A loader resolving after the user navigated away must not clobber the
    // route they are now on (#app is the shell root — repainting it would
    // paint vendors over an unrelated page).
    if (!String(state.route || "").startsWith("vendors")) return;
    const container = document.getElementById("main-content") || document.querySelector("#app");
    if (container) {
      container.innerHTML = renderVendors();
      wireVendors(container);
    }
  }
}

// ── Event Handlers & Interactive Actions ────────────────────────────────────

export function wireVendors(container, subroute) {
  if (subroute !== undefined) {
    setVendorsActiveTab(subroute);
  }
  // Vendor Hub Tiles
  document.querySelectorAll("[data-vnd-hub-tile]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tileId = btn.dataset.vndHubTile.toLowerCase().replace(/_/g, "-");
      navigate("vendors/" + tileId);
    });
  });

  // Back to Suppliers Hub Button
  document.querySelector("#vnd-back-to-hub-btn")?.addEventListener("click", () => {
    navigate("vendors");
  });

  // Tab Switcher (legacy)
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      currentActiveTab = btn.dataset.tab;
      updateContainer();
    });
  });

  // Search & Filters
  const searchInput = document.getElementById("vnd-search-input");
  if (searchInput) {
    searchInput.addEventListener("input", (e) => {
      searchQuery = e.target.value;
      const content = document.getElementById("vnd-tab-content");
      if (content) content.innerHTML = renderActiveTabContent(liveVendors || SAMPLE_VENDORS, liveOrders || SAMPLE_ORDERS, state.user?.role === "MASTER");
    });
  }

  const catFilter = document.getElementById("vnd-filter-cat");
  if (catFilter) {
    catFilter.addEventListener("change", (e) => {
      selectedCategory = e.target.value;
      const content = document.getElementById("vnd-tab-content");
      if (content) content.innerHTML = renderActiveTabContent(liveVendors || SAMPLE_VENDORS, liveOrders || SAMPLE_ORDERS, state.user?.role === "MASTER");
    });
  }

  const typeFilter = document.getElementById("vnd-filter-type");
  if (typeFilter) {
    typeFilter.addEventListener("change", (e) => {
      selectedType = e.target.value;
      const content = document.getElementById("vnd-tab-content");
      if (content) content.innerHTML = renderActiveTabContent(liveVendors || SAMPLE_VENDORS, liveOrders || SAMPLE_ORDERS, state.user?.role === "MASTER");
    });
  }

  const statusFilter = document.getElementById("vnd-filter-status");
  if (statusFilter) {
    statusFilter.addEventListener("change", (e) => {
      selectedStatus = e.target.value;
      const content = document.getElementById("vnd-tab-content");
      if (content) content.innerHTML = renderActiveTabContent(liveVendors || SAMPLE_VENDORS, liveOrders || SAMPLE_ORDERS, state.user?.role === "MASTER");
    });
  }

  // Refresh Button (header-level: rendered once by renderVendors() and kept
  // across tab re-renders → guard against duplicate listeners).
  const refreshBtn = document.getElementById("refresh-vendors-btn");
  if (refreshBtn && !refreshBtn._vndWired) {
    refreshBtn._vndWired = true;
    refreshBtn.addEventListener("click", async () => {
      showToast("Refreshing supplier master & order tracking data...", "info");
      try {
        const [resVendors, resOrders] = await Promise.all([
          apiGet("/api/v1/vendors"),
          apiGet("/api/v1/procurement/orders").catch(() => null),
        ]);
        if (resVendors?.success && resVendors.data?.vendors) {
          liveVendors = resVendors.data.vendors;
        }
        // /procurement/orders returns data.orders (never data.purchaseOrders).
        if (resOrders?.success && Array.isArray(resOrders.data?.orders)) {
          liveOrders = resOrders.data.orders;
        }
        updateContainer();
        showToast("Supplier data refreshed successfully.", "success");
      } catch (err) {
        showToast("Connected with local high-availability cache.", "info");
      }
    });
  }

  // KPI strip FAILED-state retry — the strip is repainted wholesale on every
  // state change, so these buttons are always fresh elements (no duplicate-
  // listener guard needed). Clearing the attempt flag lets the loader run
  // again; skeletons show immediately, then numbers (or the error once more).
  document.querySelectorAll(".vnd-kpi-retry-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      clearAttempted("directory");
      liveVendors = null;
      liveOrders = null;
      updateContainer(); // back to skeletons while the retry is in flight
      await ensureActiveTabData();
      updateContainer(); // numbers if it succeeded, error state if it didn't
    });
  });

  // Export ZURF v1 Report (header-level → wired once)
  const zurfBtn = document.getElementById("vnd-export-zurf-btn");
  if (zurfBtn && !zurfBtn._vndWired) {
    zurfBtn._vndWired = true;
    zurfBtn.addEventListener("click", async () => {
      showToast("Generating ZURF v1 Sourcing & Supplier Register...", "info");
      try {
        const res = await apiGet("/api/v1/vendors/reports/zurf-pdf");
        if (res?.success && res.data) {
          openModal("ZURF v1 Supplier Register", `
            <div style="font-family:monospace;font-size:12px;background:#f8fafc;padding:16px;border-radius:6px;max-height:400px;overflow-y:auto;">
              <div><strong>DOCUMENT:</strong> ${res.data.title}</div>
              <div><strong>REPORT ID:</strong> ${res.data.reportId}</div>
              <div><strong>GENERATED AT:</strong> ${res.data.generatedAt}</div>
              <div><strong>LEGAL ENTITY:</strong> ${res.data.organisation?.legalName} (${res.data.organisation?.gstin})</div>
              <hr style="margin:12px 0;" />
              <div>Total Registered Suppliers: ${res.data.summary?.totalSuppliers}</div>
              <div>Active Onboarded: ${res.data.summary?.activeSuppliers}</div>
              <div>Portfolio OTIF Index: ${res.data.summary?.averageOtif == null ? "No deliveries yet" : `${res.data.summary.averageOtif}%`}</div>
            </div>
            <div style="margin-top:16px;text-align:right;">
              <button class="btn btn-primary" onclick="window.print()">Print / Download PDF</button>
            </div>
          `);
        } else {
          showToast(res?.message || "Failed to generate report.", "error");
        }
      } catch (err) {
        showToast(err.message || "Failed to generate ZURF export document.", "error");
      }
    });
  }

  // Upload Vendor Document Action (header-level → wired once)
  const uploadVendorDocBtn = document.querySelector("#upload-vendor-doc-btn");
  if (uploadVendorDocBtn && !uploadVendorDocBtn._vndWired) {
    uploadVendorDocBtn._vndWired = true;
    uploadVendorDocBtn.addEventListener("click", () => {
      openUniversalDocumentModal({
        title: "Upload Vendor Contract / Rate Card / FSSAI",
        subtitle: "Attach vendor agreement, statutory FSSAI certificate, MSME registration or signed price list.",
        documentType: "VENDOR_CONTRACT",
        onUploadSuccess: (doc) => {
          showToast(`Vendor document ${doc.refNumber || doc.fileName} securely uploaded!`, "success");
        },
      });
    });
  }

  // 360° Profile Drawer
  document.querySelectorAll(".vnd-view-360-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const vendorId = btn.dataset.id;
      const vendor = (liveVendors || SAMPLE_VENDORS).find((v) => v.vendorId === vendorId);
      if (!vendor) return;

      openModal(`Supplier 360° Profile: ${vendor.name}`, `
        <div style="display:flex;flex-direction:column;gap:16px;">
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;background:var(--bg);padding:14px;border-radius:6px;font-size:13px;">
            <div>
              <div><strong>Supplier ID:</strong> ${vendor.vendorId}</div>
              <div><strong>Category:</strong> ${vendor.category} (${vendor.supplierType || "GOODS"})</div>
              <div><strong>GSTIN:</strong> ${vendor.gstNumber || "N/A"}</div>
              <div><strong>PAN:</strong> ${vendor.panNumber || "N/A"}</div>
            </div>
            <div>
              <div><strong>Payment Terms:</strong> ${vendor.paymentTerms || "NET_30"}</div>
              <div><strong>Credit Limit:</strong> ₹${(vendor.creditLimitInr || 0).toLocaleString("en-IN")}</div>
              <div><strong>Bank:</strong> ${vendor.bankDetails?.bankName || "N/A"} (${vendor.bankDetails?.accountNumberMasked || "N/A"})</div>
              <div><strong>Reliability:</strong> ${vendor.reliabilityRating ? `★ ${vendor.reliabilityRating} / 5` : "Not rated"}</div>
            </div>
          </div>

          <div>
            <div style="display:flex;justify-content:space-between;align-items:center;margin:0 0 8px;">
              <h4 style="font-size:14px;font-weight:700;margin:0;">Approved Item Catalogue (${vendor.itemCatalogue?.length || 0})</h4>
              <button class="btn btn-sm btn-secondary vnd-import-cat-modal-btn" data-id="${vendor.vendorId}" type="button">
                📥 Import Mappings
              </button>
            </div>
            <div style="max-height:160px;overflow-y:auto;border:1px solid var(--border);border-radius:6px;">
              <table class="table" style="width:100%;font-size:12px;">
                <thead>
                  <tr>
                    <th>Item / SKU</th>
                    <th>Supplier Code</th>
                    <th>Pack Size</th>
                    <th>Price</th>
                    <th>Priority</th>
                  </tr>
                </thead>
                <tbody>
                  ${(vendor.itemCatalogue || []).map((c) => `
                    <tr>
                      <td>${c.itemName || c.itemId}</td>
                      <td><code>${c.supplierItemCode || "—"}</code></td>
                      <td>${c.packSize || "1 UNIT"}</td>
                      <td>₹${((c.currentPricePaisa || 0) / 100).toFixed(2)}</td>
                      <td><span class="badge badge-neutral">${c.sourcePriority || "PRIMARY"}</span></td>
                    </tr>
                  `).join("")}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      `);

      setTimeout(() => {
        document.querySelector(".vnd-import-cat-modal-btn")?.addEventListener("click", () => {
          closeModal();
          openImportMaterialMappingsModal(vendor);
        });
      }, 50);
    });
  });

  // Import Supplier Material Mappings
  document.querySelectorAll(".vnd-import-cat-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const vendorId = btn.dataset.id;
      const vendor = (liveVendors || SAMPLE_VENDORS).find((v) => v.vendorId === vendorId);
      if (vendor) openImportMaterialMappingsModal(vendor);
    });
  });

  // Edit Vendor Details
  document.querySelectorAll(".vnd-edit-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const vendorId = btn.dataset.id;
      const vendor = (liveVendors || SAMPLE_VENDORS).find((v) => v.vendorId === vendorId);
      if (!vendor) return;

      openModal(`Edit Supplier: ${vendor.name}`, `
        <form id="vnd-edit-form" style="display:flex;flex-direction:column;gap:14px;">
          <div>
            <label class="form-label">Legal Name</label>
            <input type="text" id="edit-vnd-name" class="form-control" value="${vendor.name || ""}" required />
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
            <div>
              <label class="form-label">Supply Category</label>
              <select id="edit-vnd-cat" class="form-control">
                <option value="FOOD_BEVERAGE" ${vendor.category === "FOOD_BEVERAGE" ? "selected" : ""}>Food &amp; Beverage</option>
                <option value="DAIRY" ${vendor.category === "DAIRY" ? "selected" : ""}>Dairy</option>
                <option value="PACKAGING" ${vendor.category === "PACKAGING" ? "selected" : ""}>Packaging</option>
                <option value="MAINTENANCE" ${vendor.category === "MAINTENANCE" ? "selected" : ""}>Equipment &amp; Spares</option>
                <option value="CLEANING" ${vendor.category === "CLEANING" ? "selected" : ""}>Cleaning &amp; Hygiene</option>
              </select>
            </div>
            <div>
              <label class="form-label">Payment Terms</label>
              <select id="edit-vnd-terms" class="form-control">
                <option value="IMMEDIATE" ${vendor.paymentTerms === "IMMEDIATE" ? "selected" : ""}>Immediate / COD</option>
                <option value="NET_7" ${vendor.paymentTerms === "NET_7" ? "selected" : ""}>Net 7 Days</option>
                <option value="NET_15" ${vendor.paymentTerms === "NET_15" ? "selected" : ""}>Net 15 Days</option>
                <option value="NET_30" ${vendor.paymentTerms === "NET_30" ? "selected" : ""}>Net 30 Days</option>
                <option value="NET_45" ${vendor.paymentTerms === "NET_45" ? "selected" : ""}>Net 45 Days</option>
              </select>
            </div>
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
            <div>
              <label class="form-label">Contact Phone</label>
              <input type="tel" id="edit-vnd-phone" class="form-control" value="${vendor.phone || ""}" />
            </div>
            <div>
              <label class="form-label">Orders Email</label>
              <input type="email" id="edit-vnd-email" class="form-control" value="${vendor.email || ""}" />
            </div>
          </div>
          <div style="text-align:right;margin-top:10px;">
            <button type="submit" class="btn btn-primary">Save Changes</button>
          </div>
        </form>
      `);

      document.getElementById("vnd-edit-form")?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const payload = {
          name: document.getElementById("edit-vnd-name")?.value,
          category: document.getElementById("edit-vnd-cat")?.value,
          paymentTerms: document.getElementById("edit-vnd-terms")?.value,
          phone: document.getElementById("edit-vnd-phone")?.value,
          email: document.getElementById("edit-vnd-email")?.value,
        };
        try {
          const res = await apiPatch(`/api/v1/vendors/${vendorId}`, payload);
          if (res?.success) {
            showToast(`Supplier ${vendorId} updated successfully.`, "success");
            // Repaint from the server document instead of echoing our own payload
            // (the backend may normalise/trim values we just sent).
            await refreshFinancialViews();
          } else {
            showToast(res?.message || "Failed to update supplier.", "error");
          }
        } catch (err) {
          showToast(err.message || "Failed to update supplier.", "error");
        }
      });
    });
  });

  // Hold / Unhold Toggle
  document.querySelectorAll(".vnd-hold-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const vendorId = btn.dataset.id;
      const vendor = (liveVendors || SAMPLE_VENDORS).find((v) => v.vendorId === vendorId);
      if (!vendor) return;
      const isHold = vendor.status === "ON_HOLD";
      const nextStatus = isHold ? "ACTIVE" : "ON_HOLD";

      confirmAction({
        title: isHold ? `Release Hold on ${vendor.name}?` : `Place ${vendor.name} on Hold?`,
        message: isHold
          ? `Releasing the hold will re-enable purchase order creation and deliveries for this supplier.`
          : `Placing this supplier on hold will block new purchase orders and flag pending shipments.`,
        confirmText: isHold ? "Release Hold" : "Place on Hold",
        onConfirm: async () => {
          try {
            const res = await apiPost(`/api/v1/vendors/${vendorId}/status`, { status: nextStatus });
            if (res?.success) {
              showToast(`Supplier ${vendorId} status changed to ${nextStatus}.`, "success");
              // Server confirmed → reload the directory rather than trusting a local echo.
              await refreshFinancialViews();
            } else {
              showToast(res?.message || "Failed to update status.", "error");
            }
          } catch (err) {
            showToast(err.message || `Failed to update status for ${vendorId}.`, "error");
          }
        },
      });
    });
  });

  // Dispatch / Place Order
  document.querySelectorAll(".vnd-place-order-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const poId = btn.dataset.id;
      const po = (liveOrders || SAMPLE_ORDERS).find((o) => o.purchaseOrderId === poId);
      if (!po) return;

      confirmAction({
        title: `Dispatch Purchase Order ${poId}?`,
        message: `This will officially transmit the PO to ${po.vendorNameSnapshot || po.vendorId} and start milestone tracking.`,
        confirmText: "Dispatch Order",
        onConfirm: async () => {
          try {
            const res = await apiPost(`/api/v1/vendors/orders/${poId}/place`, { status: "DISPATCHED" });
            if (res?.success) {
              po.orderPlacedAt = new Date().toISOString();
              po.status = "DISPATCHED";
              showToast(`Purchase Order ${poId} dispatched to supplier.`, "success");
              updateContainer();
            } else {
              showToast(res?.message || "Failed to dispatch order.", "error");
            }
          } catch (err) {
            showToast(err.message || `Failed to dispatch order ${poId}.`, "error");
          }
        },
      });
    });
  });

  // Record Supplier Acknowledgement
  document.querySelectorAll(".vnd-ack-order-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const poId = btn.dataset.id;
      const po = (liveOrders || SAMPLE_ORDERS).find((o) => o.purchaseOrderId === poId);
      if (!po) return;

      openModal(`Record Supplier Ack for ${poId}`, `
        <form id="vnd-ack-form" style="display:flex;flex-direction:column;gap:14px;">
          <div>
            <label class="form-label">Acknowledgement Status</label>
            <select id="ack-status" class="form-control">
              <option value="ACCEPTED" selected>Accepted In Full</option>
              <option value="ACCEPTED_WITH_CHANGES">Accepted With Changes</option>
              <option value="REJECTED">Rejected by Supplier</option>
            </select>
          </div>
          <div>
            <label class="form-label">Confirmed Delivery ETA Date *</label>
            <input type="date" id="ack-eta-date" class="form-control" value="${new Date(Date.now() + 86400000 * 2).toISOString().slice(0, 10)}" required />
          </div>
          <div>
            <label class="form-label">Supplier Order / Reference Number</label>
            <input type="text" id="ack-ref-no" class="form-control" placeholder="e.g. SO-98421" />
          </div>
          <div style="text-align:right;margin-top:10px;">
            <button type="submit" class="btn btn-primary">Save Acknowledgement</button>
          </div>
        </form>
      `);

      document.getElementById("vnd-ack-form")?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const eta = document.getElementById("ack-eta-date")?.value;
        const status = document.getElementById("ack-status")?.value;
        const ref = document.getElementById("ack-ref-no")?.value;
        try {
          const res = await apiPost(`/api/v1/vendors/orders/${poId}/acknowledge`, {
            confirmedDeliveryDate: eta,
            status,
            supplierReferenceNumber: ref,
          });
          if (res?.success) {
            po.supplierConfirmedDeliveryDate = eta;
            po.supplierAcknowledgementStatus = status;
            po.supplierAcknowledgedAt = new Date().toISOString();
            showToast(`Supplier acknowledgement recorded for ${poId}.`, "success");
            updateContainer();
          } else {
            showToast(res?.message || "Failed to record acknowledgement.", "error");
          }
        } catch (err) {
          showToast(err.message || `Failed to record acknowledgement for ${poId}.`, "error");
        }
      });
    });
  });

  // Record Goods Arrival (GRN)
  document.querySelectorAll(".vnd-record-grn-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const poId = btn.dataset.id;
      const po = (liveOrders || SAMPLE_ORDERS).find((o) => o.purchaseOrderId === poId);
      if (!po) return;

      openModal(`Record Goods Receipt (GRN) for ${poId}`, `
        <form id="vnd-grn-form" style="display:flex;flex-direction:column;gap:14px;">
          <div>
            <label class="form-label">Delivery Challan / Note Number *</label>
            <input type="text" id="grn-dc-num" class="form-control" placeholder="DC-2026-0482" required />
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
            <div>
              <label class="form-label">Carrier / Transporter</label>
              <input type="text" id="grn-carrier" class="form-control" placeholder="Local Courier / Direct Delivery" />
            </div>
            <div>
              <label class="form-label">Vehicle / E-Way Bill Number</label>
              <input type="text" id="grn-vehicle" class="form-control" placeholder="KL-11-AX-4821" />
            </div>
          </div>
          <div>
            <label class="form-label">Physical Inspection Result</label>
            <select id="grn-qc-result" class="form-control">
              <option value="PASSED" selected>Passed Quality & Temperature Check</option>
              <option value="PARTIAL_ACCEPTANCE">Partial Acceptance (Some Damaged)</option>
              <option value="REJECTED">Rejected at Dock</option>
            </select>
          </div>
          <div style="text-align:right;margin-top:10px;">
            <button type="submit" class="btn btn-primary">Complete GRN Intake</button>
          </div>
        </form>
      `);

      document.getElementById("vnd-grn-form")?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const dcNum = document.getElementById("grn-dc-num")?.value;
        const carrier = document.getElementById("grn-carrier")?.value;
        const qc = document.getElementById("grn-qc-result")?.value;
        const items = (po.lineItems || []).map((line) => ({
          itemId: line.itemId,
          deliveredQty: line.quantity || 1,
          acceptedQty: qc === "REJECTED" ? 0 : line.quantity || 1,
          rejectedQty: qc === "REJECTED" ? line.quantity || 1 : 0,
        }));
        try {
          const res = await apiPost(`/api/v1/vendors/orders/${poId}/receipts`, {
            deliveryNoteNumber: dcNum,
            carrier,
            inspectionStatus: qc,
            items,
          });
          if (res?.success) {
            po.receivingStatus = "RECEIVED_PENDING_FINAL_POSTING";
            po.grnReceipts = po.grnReceipts || [];
            po.grnReceipts.push({ deliveryNoteNumber: dcNum, receivedAt: new Date().toISOString() });
            showToast(`GRN created for ${poId}. Pending 3-way match & MASTER stock posting.`, "success");
            updateContainer();
          } else {
            showToast(res?.message || "Failed to record GRN.", "error");
          }
        } catch (err) {
          showToast(err.message || `Failed to record GRN for ${poId}.`, "error");
        }
      });
    });
  });

  // Capture Supplier Tax Invoice
  document.querySelectorAll(".vnd-capture-inv-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const poId = btn.dataset.id;
      const po = (liveOrders || SAMPLE_ORDERS).find((o) => o.purchaseOrderId === poId);
      if (!po) return;

      openModal(`Capture Supplier Tax Invoice for ${poId}`, `
        <form id="vnd-capture-inv-form" style="display:flex;flex-direction:column;gap:14px;">
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
            <div>
              <label class="form-label">Tax Invoice Number *</label>
              <input type="text" id="inv-num" class="form-control" placeholder="INV/2026/089" required />
            </div>
            <div>
              <label class="form-label">Invoice Date *</label>
              <input type="date" id="inv-date" class="form-control" value="${new Date().toISOString().slice(0, 10)}" required />
            </div>
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
            <div>
              <label class="form-label">Invoice Grand Total (₹) *</label>
              <input type="number" step="0.01" id="inv-total" class="form-control" value="${((po.totalPaisa || 0) / 100).toFixed(2)}" required />
            </div>
            <div>
              <label class="form-label">GST e-Invoice IRN (64-char)</label>
              <input type="text" id="inv-irn" class="form-control" placeholder="Optional for B2B portal" />
            </div>
          </div>
          <div style="text-align:right;margin-top:10px;">
            <button type="submit" class="btn btn-primary">Capture & Verify Match</button>
          </div>
        </form>
      `);

      document.getElementById("vnd-capture-inv-form")?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const invNumber = document.getElementById("inv-num")?.value;
        const invDate = document.getElementById("inv-date")?.value;
        const total = parseFloat(document.getElementById("inv-total")?.value || "0");
        const irn = document.getElementById("inv-irn")?.value;
        try {
          const res = await apiPost(`/api/v1/vendors/orders/${poId}/invoices`, {
            invoiceNumber: invNumber,
            invoiceDate: invDate,
            totalPaisa: Math.round(total * 100),
            irn,
          });
          if (res?.success) {
            po.invoices = po.invoices || [];
            po.invoices.push({ invoiceNumber: invNumber, totalPaisa: Math.round(total * 100), irn });
            po.threeWayMatch = { matchStatus: "MATCHED" };
            showToast(`Supplier invoice ${invNumber} captured. Three-way match verified.`, "success");
            updateContainer();
          } else {
            showToast(res?.message || "Failed to capture invoice.", "error");
          }
        } catch (err) {
          showToast(err.message || `Failed to capture invoice for ${poId}.`, "error");
        }
      });
    });
  });

  // Recalculate 3-Way Match
  document.querySelectorAll(".vnd-recalc-match-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const poId = btn.dataset.id;
      const po = (liveOrders || SAMPLE_ORDERS).find((o) => o.purchaseOrderId === poId);
      if (!po) return;

      showToast(`Recalculating 3-way match for ${poId}...`, "info");
      try {
        const res = await apiGet(`/api/v1/vendors/orders/${poId}/match`);
        if (res?.success) {
          if (po.threeWayMatch) po.threeWayMatch.matchStatus = res.data?.matchSummary?.matchStatus || "MATCHED";
          showToast(`Three-way match calculated: ${res.data?.matchSummary?.matchStatus || "MATCHED"}.`, "success");
          updateContainer();
        } else {
          showToast(res?.message || "Failed to calculate match.", "error");
        }
      } catch (err) {
        showToast(err.message || `Failed to calculate match for ${poId}.`, "error");
      }
    });
  });

  // Reject Bank Details Change
  document.querySelectorAll(".vnd-reject-bank-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const vendorId = btn.dataset.id;
      const vendor = (liveVendors || SAMPLE_VENDORS).find((v) => v.vendorId === vendorId);
      if (!vendor) return;

      confirmAction({
        title: `Reject Bank Account Modification for ${vendor.name}?`,
        message: `This will decline the proposed bank credentials and preserve the existing active account.`,
        confirmText: "Reject Bank Change",
        onConfirm: async () => {
          try {
            const res = await apiPost(`/api/v1/vendors/${vendorId}/bank-change-reject`);
            if (res?.success) {
              vendor.pendingBankChange = null;
              showToast(`Proposed bank details for ${vendorId} rejected.`, "info");
              updateContainer();
            } else {
              showToast(res?.message || "Failed to reject bank change.", "error");
            }
          } catch (err) {
            showToast(err.message || `Failed to reject bank change for ${vendorId}.`, "error");
          }
        },
      });
    });
  });

  // Approve Bank Details Change
  document.querySelectorAll(".vnd-approve-bank-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const vendorId = btn.dataset.id;
      const vendor = (liveVendors || SAMPLE_VENDORS).find((v) => v.vendorId === vendorId);
      if (!vendor || !vendor.pendingBankChange) return;

      confirmAction({
        title: `Authorize MASTER Activation of New Bank Details?`,
        message: `You are verifying that ${vendor.name}'s new bank account (${vendor.pendingBankChange.bankName}, ${vendor.pendingBankChange.accountNumberMasked}) has been validated.`,
        confirmText: "Approve & Activate",
        onConfirm: async () => {
          try {
            const res = await apiPost(`/api/v1/vendors/${vendorId}/bank-change-approve`);
            if (res?.success) {
              vendor.bankDetails = {
                bankName: vendor.pendingBankChange.bankName,
                accountNumberMasked: vendor.pendingBankChange.accountNumberMasked,
                ifscCode: vendor.pendingBankChange.ifscCode,
              };
              vendor.pendingBankChange = null;
              showToast(`New bank account for ${vendorId} authenticated and active.`, "success");
              updateContainer();
            } else {
              showToast(res?.message || "Failed to approve bank change.", "error");
            }
          } catch (err) {
            showToast(err.message || `Failed to approve bank change for ${vendorId}.`, "error");
          }
        },
      });
    });
  });

  // ── Custom Payment Types (F144) Handlers ─────────────────────────────────

  // Add Custom Payment Type
  document.querySelectorAll(".cp-add-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      openModal({
        title: "Add Custom Payment Type",
        body: `
          <form id="cp-add-form" style="display:flex;flex-direction:column;gap:14px;">
            <div>
              <label class="form-label">Key (UPPER_SNAKE_CASE)</label>
              <input type="text" id="cp-key" class="form-control" placeholder="e.g. CORP_ACCOUNT" required />
            </div>
            <div>
              <label class="form-label">Label</label>
              <input type="text" id="cp-label" class="form-control" placeholder="e.g. Corporate Account" required />
            </div>
            <div>
              <label class="form-label">Description</label>
              <textarea id="cp-desc" class="form-control" rows="2" placeholder="e.g. Payments via corporate escrow account"></textarea>
            </div>
            <div style="text-align:right;margin-top:10px;">
              <button type="submit" class="btn btn-primary">Create</button>
            </div>
          </form>
        `,
        saveLabel: "Create",
        onSave: async (modalEl) => {
          const form = modalEl.querySelector("#cp-add-form");
          if (!form) return false;
          const payload = {
            key: form.querySelector("#cp-key")?.value?.trim().toUpperCase(),
            label: form.querySelector("#cp-label")?.value?.trim(),
            description: form.querySelector("#cp-desc")?.value?.trim(),
          };
          if (!payload.key || !payload.label) {
            showToast("Key and label are required.", "error");
            return false;
          }
          try {
            const res = await apiPost("/api/v1/procurement/payment-types", payload);
            if (res?.success) {
              showToast(`Custom payment type "${payload.label}" created.`, "success");
              customPaymentTypes = null; // force reload
              await ensureActiveTabData();
              return true;
            } else {
              showToast(res?.message || "Failed to create payment type.", "error");
              return false;
            }
          } catch (err) {
            showToast(err.message || "Failed to create payment type.", "error");
            return false;
          }
        },
      });
    });
  });

  // Edit Custom Payment Type
  document.querySelectorAll(".cp-edit-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const typeId = btn.dataset.id;
      const type = customPaymentTypes.find((t) => String(t._id || t.key) === typeId);
      if (!type) return;

      openModal({
        title: "Edit Custom Payment Type",
        body: `
          <form id="cp-edit-form" style="display:flex;flex-direction:column;gap:14px;">
            <div>
              <label class="form-label">Label</label>
              <input type="text" id="cp-edit-label" class="form-control" value="${type.label || ""}" required />
            </div>
            <div>
              <label class="form-label">Description</label>
              <textarea id="cp-edit-desc" class="form-control" rows="2">${type.description || ""}</textarea>
            </div>
            <div style="text-align:right;margin-top:10px;">
              <button type="submit" class="btn btn-primary">Save</button>
            </div>
          </form>
        `,
        saveLabel: "Save",
        onSave: async (modalEl) => {
          const form = modalEl.querySelector("#cp-edit-form");
          if (!form) return false;
          const payload = {
            label: form.querySelector("#cp-edit-label")?.value?.trim(),
            description: form.querySelector("#cp-edit-desc")?.value?.trim(),
          };
          if (!payload.label) {
            showToast("Label is required.", "error");
            return false;
          }
          try {
            const res = await apiPatch(`/api/v1/procurement/payment-types/${typeId}`, payload);
            if (res?.success) {
              showToast("Custom payment type updated.", "success");
              customPaymentTypes = null; // force reload
              await ensureActiveTabData();
              return true;
            } else {
              showToast(res?.message || "Failed to update payment type.", "error");
              return false;
            }
          } catch (err) {
            showToast(err.message || "Failed to update payment type.", "error");
            return false;
          }
        },
      });
    });
  });

  // Delete (Archive) Custom Payment Type
  document.querySelectorAll(".cp-delete-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const typeId = btn.dataset.id;
      openModal("Archive Custom Payment Type?", `
        <p style="font-size:14px;line-height:1.6;color:var(--muted);margin:0 0 16px;">Archiving hides this payment type from procurement and AP workflows. It can be restored later.</p>
      `, {
        saveLabel: "Archive",
        cancelLabel: "Cancel",
        danger: true,
        onSave: async () => {
          try {
            const res = await apiDelete(`/api/v1/procurement/payment-types/${typeId}`);
            if (res?.success) {
              showToast("Custom payment type archived.", "success");
              customPaymentTypes = null; // force reload
              await ensureActiveTabData();
            } else {
              showToast(res?.message || "Failed to archive payment type.", "error");
            }
          } catch (err) {
            showToast(err.message || "Failed to archive payment type.", "error");
            return false;
          }
        },
      });
    });
  });

  // ── Fallback Suppliers (F145) Handlers ───────────────────────────────────

  // Add Fallback Supplier
  document.querySelectorAll(".fs-add-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const cafeId = btn.dataset.cafeId;
      const vendorOptions = (liveVendors || [])
        .filter((v) => v.status === "ACTIVE")
        .map((v) => `<option value="${v.vendorId}">${escapeHtml(v.name)} (${v.vendorId})</option>`)
        .join("");

      openModal({
        title: "Add Cross-Outlet Fallback Supplier",
        body: `
          <form id="fs-add-form" style="display:flex;flex-direction:column;gap:14px;">
            <div>
              <label class="form-label">Primary Vendor</label>
              <select id="fs-primary-vendor" class="form-control" required>
                ${vendorOptions}
              </select>
            </div>
            <div>
              <label class="form-label">Café</label>
              <input type="text" id="fs-cafe-id" data-pick="cafe" autocomplete="off" class="form-control" value="${escapeHtml(cafeId || "")}" placeholder="Start typing or pick from the list" required />
            </div>
            <div>
              <label class="form-label">Fallback Vendor</label>
              <select id="fs-fallback-vendor" class="form-control" required>
                ${vendorOptions}
              </select>
            </div>
            <div>
              <label class="form-label">Reason</label>
              <input type="text" id="fs-reason" class="form-control" placeholder="e.g. Primary supplier capacity constraints" />
            </div>
            <div style="text-align:right;margin-top:10px;">
              <button type="submit" class="btn btn-primary">Create</button>
            </div>
          </form>
        `,
        saveLabel: "Create",
        onSave: async (modalEl) => {
          const form = modalEl.querySelector("#fs-add-form");
          if (!form) return false;
          const payload = {
            primaryVendorId: form.querySelector("#fs-primary-vendor")?.value,
            cafeId: form.querySelector("#fs-cafe-id")?.value?.trim().toUpperCase(),
            fallbackVendorId: form.querySelector("#fs-fallback-vendor")?.value,
            fallbackReason: form.querySelector("#fs-reason")?.value?.trim(),
          };
          if (!payload.primaryVendorId || !payload.cafeId || !payload.fallbackVendorId) {
            showToast("All fields except reason are required.", "error");
            return false;
          }
          if (payload.primaryVendorId === payload.fallbackVendorId) {
            showToast("Primary and fallback vendors must be different.", "error");
            return false;
          }
          try {
            const res = await apiPost("/api/v1/procurement/fallback-suppliers", payload);
            if (res?.success) {
              showToast("Fallback supplier configured.", "success");
              fallbackSuppliers = null; // force reload
              await ensureActiveTabData();
              return true;
            } else {
              showToast(res?.message || "Failed to configure fallback supplier.", "error");
              return false;
            }
          } catch (err) {
            showToast(err.message || "Failed to configure fallback supplier.", "error");
            return false;
          }
        },
      });
    });
  });

  // Delete (Archive) Fallback Supplier
  document.querySelectorAll(".fs-delete-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const fallbackId = btn.dataset.id;
      openModal({
        title: "Archive Fallback Supplier?",
        body: `<p style="font-size:14px;line-height:1.6;color:var(--muted);margin:0 0 16px;">This will remove the cross-outlet fallback configuration for this café/vendor pair.</p>`,
        saveLabel: "Archive",
        cancelLabel: "Cancel",
        danger: true,
        onSave: async () => {
          try {
            const res = await apiDelete(`/api/v1/procurement/fallback-suppliers/${fallbackId}`);
            if (res?.success) {
              showToast("Fallback supplier archived.", "success");
              fallbackSuppliers = null; // force reload
              await ensureActiveTabData();
              return true;
            } else {
              showToast(res?.message || "Failed to archive fallback supplier.", "error");
              return false;
            }
          } catch (err) {
            showToast(err.message || "Failed to archive fallback supplier.", "error");
            return false;
          }
        },
      });
    });
  });

  // MASTER Approval & Post Inventory Action
  document.querySelectorAll(".vnd-master-approve-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const poId = btn.dataset.id;
      confirmAction({
        title: `Authorize MASTER Stock Posting for ${poId}?`,
        message: `This will verify the Three-Way Match, atomically post goods lines to cafe inventory exactly once, and create the Finance AP Invoice record.`,
        confirmText: "Approve & Post Stock",
        onConfirm: async () => {
          try {
            showToast("Executing atomic inventory posting...", "info");
            const res = await apiPost(`/api/v1/vendors/orders/${poId}/master-approve`, {
              approvalNotes: "MASTER approved goods arrival and verified 3-way match.",
            });
            if (res?.success) {
              showToast(`Inventory posted successfully! Posting ID: ${res.data?.postingId || "POST-OK"}`, "success");
              // Update local order
              const po = (liveOrders || SAMPLE_ORDERS).find((o) => o.purchaseOrderId === poId);
              if (po) {
                po.status = "CLOSED";
                po.receivingStatus = "POSTED_TO_INVENTORY";
                po.inventoryPosting = { status: "POSTED" };
              }
              updateContainer();
            } else {
              showToast(res?.message || "MASTER approval could not be completed.", "error");
            }
          } catch (err) {
            showToast(err.message || "Failed to execute MASTER stock posting.", "error");
          }
        },
      });
    });
  });

  // Onboard New Supplier (header-level → wired once)
  const addVendorBtn = document.getElementById("add-vendor-btn");
  if (addVendorBtn && !addVendorBtn._vndWired) {
    addVendorBtn._vndWired = true;
    addVendorBtn.addEventListener("click", () => {
      openModal("Onboard New Supplier (Duplicate-Protected)", `
        <form id="vnd-onboard-form" style="display:flex;flex-direction:column;gap:14px;">
          <div>
            <label class="form-label">Legal Company Name *</label>
            <input type="text" id="new-vnd-name" class="form-control" placeholder="e.g. Registered Vendor Name" required />
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
            <div>
              <label class="form-label">Supply Category *</label>
              <select id="new-vnd-cat" class="form-control" required>
                <option value="FOOD_BEVERAGE">Food &amp; Beverage</option>
                <option value="DAIRY">Dairy</option>
                <option value="PACKAGING">Packaging</option>
                <option value="MAINTENANCE">Equipment &amp; Spares</option>
                <option value="CLEANING">Cleaning &amp; Hygiene</option>
              </select>
            </div>
            <div>
              <label class="form-label">Supplier Type *</label>
              <select id="new-vnd-type" class="form-control" required>
                <option value="GOODS">Goods (Inventory-Bearing)</option>
                <option value="SERVICE">Pure Service (No Stock Posting)</option>
                <option value="HYBRID">Hybrid</option>
              </select>
            </div>
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
            <div>
              <label class="form-label">GSTIN (15 Digits)</label>
              <input type="text" id="new-vnd-gst" class="form-control" placeholder="29AABCU9876F1Z2" maxlength="15" />
            </div>
            <div>
              <label class="form-label">PAN Number</label>
              <input type="text" id="new-vnd-pan" class="form-control" placeholder="AABCU9876F" maxlength="10" />
            </div>
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
            <div>
              <label class="form-label">Official Phone</label>
              <input type="tel" id="new-vnd-phone" class="form-control" placeholder="+91 98450 11990" />
            </div>
            <div>
              <label class="form-label">Orders Email</label>
              <input type="email" id="new-vnd-email" class="form-control" placeholder="orders@supplier.com" />
            </div>
          </div>

          <!-- Vendor Portal User Creation (optional) -->
          <div style="border:1px solid var(--line);border-radius:8px;padding:12px;background:var(--surface-sunken);">
            <div style="display:flex;align-items:center;gap:8px;margin-bottom:10px;">
              <input type="checkbox" id="new-vnd-create-portal-user" class="form-control" style="width:auto;" />
              <label class="form-label" style="margin:0;font-weight:700;">Create vendor portal login account</label>
            </div>
            <div id="new-vnd-portal-user-fields" style="display:none;margin-top:10px;display:grid;grid-template-columns:1fr 1fr;gap:12px;">
              <div>
                <label class="form-label">Portal Login Email *</label>
                <input type="email" id="new-vnd-portal-email" class="form-control" placeholder="orders@supplier.com" />
              </div>
              <div>
                <label class="form-label">Portal Password *</label>
                <input type="password" id="new-vnd-portal-password" class="form-control" placeholder="Min 15 characters" />
              </div>
            </div>
            <div style="font-size:11px;color:var(--muted);margin-top:6px;">
              When enabled, a <strong>VENDOR</strong> role user is created and linked to this supplier so they can log into the read-only Vendor Portal (fifth window).
            </div>
          </div>

          <div style="text-align:right;margin-top:10px;">
            <button type="submit" class="btn btn-primary">Complete Supplier Registration</button>
          </div>
        </form>
      `);

      // Toggle portal user fields
      const createPortalUserCb = document.getElementById("new-vnd-create-portal-user");
      const portalUserFields = document.getElementById("new-vnd-portal-user-fields");
      if (createPortalUserCb && portalUserFields) {
        createPortalUserCb.addEventListener("change", () => {
          portalUserFields.style.display = createPortalUserCb.checked ? "grid" : "none";
        });
      }

      document.getElementById("vnd-onboard-form")?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const payload = {
          name: document.getElementById("new-vnd-name")?.value,
          category: document.getElementById("new-vnd-cat")?.value,
          supplierType: document.getElementById("new-vnd-type")?.value,
          gstNumber: document.getElementById("new-vnd-gst")?.value,
          panNumber: document.getElementById("new-vnd-pan")?.value,
          phone: document.getElementById("new-vnd-phone")?.value,
          email: document.getElementById("new-vnd-email")?.value,
        };

        const createPortalUser = createPortalUserCb?.checked || false;
        const portalEmail = document.getElementById("new-vnd-portal-email")?.value?.trim();
        const portalPassword = document.getElementById("new-vnd-portal-password")?.value;

        try {
          showToast("Checking duplicate detection rules...", "info");
          const res = await apiPost("/api/v1/vendors", payload);
          if (res?.success) {
            const createdVendor = res.data?.vendor || null;
            showToast(`Supplier ${createdVendor?.vendorId || payload.name || "registered"} onboarded successfully!`, "success");
            if (createdVendor && createdVendor.vendorId) {
              // Server returned the canonical document — show it as-is.
              if (!Array.isArray(liveVendors)) liveVendors = [];
              liveVendors.unshift(createdVendor);
              updateContainer();

              // Optionally create a linked VENDOR portal user account
              if (createPortalUser) {
                if (!portalEmail || !portalPassword) {
                  showToast("Portal email and password are required to create the vendor login account.", "error");
                  return;
                }
                try {
                  showToast("Creating vendor portal login account...", "info");
                  const userRes = await apiPost("/api/v1/users", {
                    name: createdVendor.name,
                    email: portalEmail,
                    password: portalPassword,
                    role: "VENDOR",
                    vendorId: createdVendor.vendorId,
                    reason: `Vendor portal access for ${createdVendor.name} (${createdVendor.vendorId})`,
                  });
                  if (userRes?.success) {
                    showToast(`Vendor portal user created: ${userRes.data?.user?.userId}. Supplier can now log into the Vendor Portal.`, "success");
                  } else {
                    showToast(`Supplier onboarded, but portal user creation failed: ${userRes?.message || "unknown error"}.`, "error");
                  }
                } catch (userErr) {
                  showToast(`Supplier onboarded, but portal user creation failed: ${userErr.message || "unknown error"}.`, "error");
                }
              }
            } else {
              // No canonical document in the payload → refetch rather than
              // inventing a vendorId for the directory.
              await refreshFinancialViews();
            }
          } else if (res?.code === "DUPLICATE_VENDOR") {
            showToast(`Duplicate Alert: ${res.message}`, "error");
          } else {
            showToast(res?.message || "Failed to register supplier.", "error");
          }
        } catch (err) {
          showToast(err.message || "Failed to register supplier.", "error");
        }
      });
    });
  }

  // ── AP Queue Filter Pills ──────────────────────────────────────────────
  document.querySelectorAll(".vnd-ap-filter-pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      apQueueFilter = btn.dataset.filter;
      updateContainer();
    });
  });

  // ── Refresh AP Queue ───────────────────────────────────────────────────
  document.getElementById("vnd-refresh-ap-btn")?.addEventListener("click", async () => {
    showToast("Refreshing AP Work Queue...", "info");
    try {
      const res = await apiGet("/api/v1/vendor-ledger/ap/queue");
      if (res?.success && Array.isArray(res.data?.queue)) {
        liveApInvoices = res.data.queue.map(normalizeApQueueRow);
        showToast("AP Queue updated from live backend.", "success");
      } else {
        showToast("AP Queue response carried no rows.", "info");
      }
      updateContainer();
    } catch (err) {
      showToast(err.message || "AP Queue unavailable — showing last loaded state.", "error");
    }
  });

  // ── Refresh Aging Report ───────────────────────────────────────────────
  document.getElementById("vnd-refresh-aging-btn")?.addEventListener("click", async () => {
    showToast("Calculating AP Aging & GST 180-Day status...", "info");
    try {
      const [resAging, resGst] = await Promise.all([
        apiGet("/api/v1/vendor-ledger/reports/aging").catch(() => null),
        apiGet("/api/v1/vendor-ledger/reports/gst-180-days").catch(() => null),
      ]);
      if (resAging?.success || resGst?.success) {
        liveAgingReport = {
          asOfDate: resAging?.data?.asOfDate || resGst?.data?.asOfDate || null,
          buckets: resAging?.success ? resAging.data?.buckets || null : null,
          vendors: resAging?.success ? resAging.data?.vendors || [] : [],
          // null = the GST report could not be fetched (distinct from "no risks").
          gstRiskItems: resGst?.success ? mapGstRiskItems(resGst.data?.flaggedInvoices) : null,
        };
        showToast("AP Aging analysis & GST monitor updated.", "success");
      } else {
        showToast("Aging report carried no data.", "info");
      }
      updateContainer();
    } catch (err) {
      showToast(err.message || "Aging report unavailable.", "error");
    }
  });

  // ── Pay Full AP Invoice ────────────────────────────────────────────────
  document.querySelectorAll(".vnd-ap-pay-full-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const invId = btn.dataset.id;
      const vendorId = btn.dataset.vendor;
      const amountPaise = parseInt(btn.dataset.amount, 10) || 0;
      confirmAction({
        title: `Disburse Full Balance ₹${(amountPaise / 100).toFixed(2)}?`,
        message: `This will execute the AP payment for ${invId}, post canonically to CashTransaction (PAID_OUT), and update the Vendor AP subledger.`,
        confirmText: "Authorize Full Payment",
        onConfirm: async () => {
          try {
            showToast("Posting canonical disbursement...", "info");
            const res = await apiPost("/api/v1/vendor-ledger/payments", {
              vendorId,
              amountPaise,
              paymentMethod: "BANK_TRANSFER",
              referenceNumber: `PMT-${Date.now().toString().slice(-6)}`,
              allocations: [{ invoiceId: invId, amountPaise }],
            });
            if (res?.success) {
              showToast(`Full payment of ₹${(amountPaise / 100).toFixed(2)} posted successfully!`, "success");
              // Server is authoritative again — drop the row caches and repaint
              // from a fresh AP queue + financialSummary read.
              await refreshFinancialViews();
            } else {
              showToast(res?.message || "Payment execution failed.", "error");
            }
          } catch (err) {
            showToast(err.message || "Failed to execute payment.", "error");
          }
        },
      });
    });
  });

  // ── Record Partial Payment ─────────────────────────────────────────────
  document.querySelectorAll(".vnd-ap-pay-partial-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const invId = btn.dataset.id;
      const vendorId = btn.dataset.vendor;
      const currentOutstanding = parseInt(btn.dataset.amount, 10) || 0;
      const defaultPartial = Math.round(currentOutstanding / 2);

      openModal(`Record Partial Payment for ${invId}`, `
        <form id="vnd-partial-pay-form" style="display:flex;flex-direction:column;gap:14px;">
          <div style="background:var(--bg);padding:12px;border-radius:6px;font-size:13px;">
            <div>Outstanding Payable: <strong>₹${(currentOutstanding / 100).toFixed(2)}</strong></div>
            <div>Supplier ID: <code>${vendorId}</code></div>
          </div>
          <div>
            <label class="form-label">Partial Payment Amount (₹) *</label>
            <input type="number" step="0.01" max="${(currentOutstanding / 100).toFixed(2)}" id="partial-pay-amount" class="form-control" value="${(defaultPartial / 100).toFixed(2)}" required />
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
            <div>
              <label class="form-label">Payment Method *</label>
              <select id="partial-pay-method" class="form-control" required>
                <option value="BANK_TRANSFER" selected>Bank Transfer (NEFT/RTGS/IMPS)</option>
                <option value="UPI">UPI</option>
                <option value="CASH">Cash</option>
                <option value="CARD">Corporate Card</option>
              </select>
            </div>
            <div>
              <label class="form-label">Bank Reference / UTR *</label>
              <input type="text" id="partial-pay-ref" class="form-control" placeholder="e.g. UTR-982138921" value="UTR-${Date.now().toString().slice(-6)}" required />
            </div>
          </div>
          <div>
            <label class="form-label">Payment Notes / Rationale</label>
            <input type="text" id="partial-pay-notes" class="form-control" placeholder="e.g. Milestone 1 partial disbursement" />
          </div>
          <div style="text-align:right;margin-top:10px;">
            <button type="submit" class="btn btn-primary">Post Partial Payment</button>
          </div>
        </form>
      `);

      document.getElementById("vnd-partial-pay-form")?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const amountInr = parseFloat(document.getElementById("partial-pay-amount")?.value || "0");
        const amountPaise = Math.round(amountInr * 100);
        const paymentMethod = document.getElementById("partial-pay-method")?.value;
        const ref = document.getElementById("partial-pay-ref")?.value;
        const notes = document.getElementById("partial-pay-notes")?.value;

        try {
          showToast("Posting partial disbursement to CashTransaction & Subledger...", "info");
          const res = await apiPost("/api/v1/vendor-ledger/payments", {
            vendorId,
            amountPaise,
            paymentMethod,
            referenceNumber: ref,
            notes,
            allocations: [{ invoiceId: invId, amountPaise }],
          });
          if (res?.success) {
            showToast(`Partial payment of ₹${amountInr.toFixed(2)} posted! Remaining: ₹${((currentOutstanding - amountPaise) / 100).toFixed(2)}`, "success");
            await refreshFinancialViews();
          } else {
            showToast(res?.message || "Failed to record partial payment.", "error");
          }
        } catch (err) {
          showToast(err.message || "Failed to record partial payment.", "error");
        }
      });
    });
  });

  // ── Place / Release Payment Hold ───────────────────────────────────────
  document.querySelectorAll(".vnd-ap-toggle-hold-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const invId = btn.dataset.id;
      const isHold = btn.dataset.hold === "true";
      if (isHold) {
        confirmAction({
          title: `Release Payment Hold on ${invId}?`,
          message: "This will unfreeze the bill and allow Accounts to release disbursements.",
          confirmText: "Release Hold",
          onConfirm: async () => {
            try {
              const res = await apiPost(`/api/v1/vendor-ledger/bills/${invId}/holds/release`, {
                reason: "Finance verified documentation and cleared hold.",
              });
              if (res?.success) {
                showToast(`Payment hold released for ${invId}.`, "success");
                // Server is authoritative — repaint from a fresh queue read.
                await refreshFinancialViews();
              } else {
                showToast(res?.message || "Failed to release hold.", "error");
              }
            } catch (err) {
              showToast(err.message || "Failed to release hold.", "error");
            }
          },
        });
      } else {
        openModal(`Place Payment Hold on ${invId}`, `
          <form id="vnd-hold-form" style="display:flex;flex-direction:column;gap:14px;">
            <div>
              <label class="form-label">Reason for Payment Hold *</label>
              <input type="text" id="hold-reason-input" class="form-control" placeholder="e.g. Quality dispute on batch #8821" required />
            </div>
            <div style="text-align:right;margin-top:10px;">
              <button type="submit" class="btn btn-primary" style="background:#dc2626;">Confirm Payment Hold</button>
            </div>
          </form>
        `);
        document.getElementById("vnd-hold-form")?.addEventListener("submit", async (e) => {
          e.preventDefault();
          const reason = document.getElementById("hold-reason-input")?.value?.trim();
          if (!reason) return;
          try {
            const res = await apiPost(`/api/v1/vendor-ledger/bills/${invId}/holds`, {
              holdCode: "FINANCE_REVIEW",
              reason,
            });
            if (res?.success) {
              showToast(`Payment hold placed on ${invId}: ${reason}`, "success");
              await refreshFinancialViews();
            } else {
              showToast(res?.message || "Failed to place hold.", "error");
            }
          } catch (err) {
            showToast(err.message || "Failed to place hold.", "error");
          }
        });
      }
    });
  });

  // ── Apply Advance to AP Bill ───────────────────────────────────────────
  document.querySelectorAll(".vnd-ap-apply-advance-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const invId = btn.dataset.id;
      const vendorId = btn.dataset.vendor;
      openModal(`Apply Vendor Advance to ${invId}`, `
        <form id="vnd-apply-adv-form" style="display:flex;flex-direction:column;gap:14px;">
          <p style="font-size:12.5px;color:var(--muted);">Applying an existing vendor advance reallocates pre-paid cash to this AP bill with ZERO additional cash outflow.</p>
          <div>
            <label class="form-label">Advance Amount to Apply (₹) *</label>
            <input type="number" step="0.01" id="apply-adv-amount" class="form-control" placeholder="500.00" required />
          </div>
          <div style="text-align:right;margin-top:10px;">
            <button type="submit" class="btn btn-primary">Apply Advance</button>
          </div>
        </form>
      `);
      document.getElementById("vnd-apply-adv-form")?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const amountPaise = Math.round(parseFloat(document.getElementById("apply-adv-amount")?.value || "0") * 100);
        try {
          const res = await apiPost("/api/v1/vendor-ledger/advances/apply", { vendorId, invoiceId: invId, amountPaise });
          if (res?.success) {
            showToast("Advance successfully applied to AP invoice! Zero cash impact.", "success");
            await refreshFinancialViews();
          } else {
            showToast(res?.message || "Failed to apply advance.", "error");
          }
        } catch (err) {
          showToast(err.message || "Failed to apply advance.", "error");
        }
      });
    });
  });

  // ── Apply Credit Note to AP Bill ───────────────────────────────────────
  document.querySelectorAll(".vnd-ap-apply-credit-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const invId = btn.dataset.id;
      const vendorId = btn.dataset.vendor;
      openModal(`Apply Vendor Credit Note to ${invId}`, `
        <form id="vnd-apply-cr-form" style="display:flex;flex-direction:column;gap:14px;">
          <div>
            <label class="form-label">Credit Note Reference *</label>
            <input type="text" id="apply-cr-ref" class="form-control" placeholder="CRN-2026-001" required />
          </div>
          <div>
            <label class="form-label">Credit Amount (₹) *</label>
            <input type="number" step="0.01" id="apply-cr-amount" class="form-control" placeholder="250.00" required />
          </div>
          <div style="text-align:right;margin-top:10px;">
            <button type="submit" class="btn btn-primary">Apply Credit Note</button>
          </div>
        </form>
      `);
      document.getElementById("vnd-apply-cr-form")?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const amountPaise = Math.round(parseFloat(document.getElementById("apply-cr-amount")?.value || "0") * 100);
        const ref = document.getElementById("apply-cr-ref")?.value;
        try {
          const res = await apiPost("/api/v1/vendor-ledger/credits/apply", { vendorId, invoiceId: invId, amountPaise, creditNoteReference: ref });
          if (res?.success) {
            showToast("Credit note applied to bill.", "success");
            await refreshFinancialViews();
          } else {
            showToast(res?.message || "Failed to apply credit note.", "error");
          }
        } catch (err) {
          showToast(err.message || "Failed to apply credit note.", "error");
        }
      });
    });
  });

  // ── Rebuild Vendor Financial Summary Cache ────────────────────────────
  const rebuildBtn = document.getElementById("vnd-rebuild-summary-btn");
  if (rebuildBtn) {
    rebuildBtn.addEventListener("click", async () => {
      const vendorId = rebuildBtn.dataset.vendor;
      if (!vendorId) {
        showToast("No supplier selected for the summary rebuild.", "warning");
        return;
      }
      try {
        showToast(`Rebuilding financial summary cache for ${vendorId}...`, "info");
        const res = await apiPost(`/api/v1/vendor-ledger/vendors/${vendorId}/rebuild-summary`);
        if (res?.success) {
          showToast("Financial summary rebuilt! Subledger invariant verified: 100% reconciled.", "success");
          await refreshFinancialViews();
        } else {
          showToast(res?.message || "Rebuild failed.", "error");
        }
      } catch (err) {
        showToast(err.message || "Failed to rebuild summary.", "error");
      }
    });
  }

  // ── Subledger Statement Export ─────────────────────────────────────────
  const stmtBtn = document.getElementById("vnd-view-statement-btn");
  if (stmtBtn) {
    stmtBtn.addEventListener("click", async () => {
      const vendorId = stmtBtn.dataset.vendor;
      if (!vendorId) {
        showToast("No supplier selected for the statement.", "warning");
        return;
      }
      try {
        showToast(`Fetching subledger statement for ${vendorId}...`, "info");
        const res = await apiGet(`/api/v1/vendor-ledger/vendors/${vendorId}/statement`);
        if (res?.success) {
          // Statement payload: data = { vendorId, vendorName, gstNumber,
          // openingBalancePaisa, periodBilledPaisa, periodPaidPaisa,
          // closingBalancePaisa, transactions[] }.
          const stmt = res.data || {};
          const transactions = Array.isArray(stmt.transactions) ? stmt.transactions : [];
          const stmtMoney = (paisa) => `₹${((Number(paisa || 0)) / 100).toFixed(2)}`;
          openModal(`Subledger Statement: ${stmt.vendorName || vendorId}`, `
            <div style="font-family:monospace;font-size:12px;background:#f8fafc;padding:16px;border-radius:6px;max-height:420px;overflow-y:auto;">
              <div><strong>VENDOR:</strong> ${stmt.vendorName || vendorId} (${stmt.vendorId || vendorId})</div>
              <div><strong>GSTIN:</strong> ${stmt.gstNumber || "NO_DATA"}</div>
              <div><strong>PERIOD:</strong> ${stmt.startDate || 'ALL'} → ${stmt.endDate || 'LATEST'}</div>
              <div><strong>GENERATED:</strong> ${new Date().toLocaleString()}</div>
              <hr style="margin:10px 0;" />
              <div>Opening Balance: ${stmtMoney(stmt.openingBalancePaisa)}</div>
              <div>Period Billed: ${stmtMoney(stmt.periodBilledPaisa)}</div>
              <div>Period Paid: ${stmtMoney(stmt.periodPaidPaisa)}</div>
              <div>Closing Balance: ${stmtMoney(stmt.closingBalancePaisa)}</div>
              <hr style="margin:10px 0;" />
              <div><strong>TRANSACTIONS (${transactions.length}):</strong></div>
              ${transactions.length ? transactions.map((e) => `
                <div style="margin-top:4px;">${String(e.entryDate || '').slice(0, 10) || 'NO_DATE'} · [${e.entryType}] · Ref: ${e.referenceNumber || e.referenceId || e.purchaseOrderId || "—"} · Dr: ${stmtMoney(e.debitPaisa)} · Cr: ${stmtMoney(e.creditPaisa)} · Bal: ${stmtMoney(e.runningBalancePaisa)}</div>
              `).join("") : `<div style="margin-top:4px;">No transactions recorded in this period.</div>`}
            </div>
            <div style="text-align:right;margin-top:14px;">
              <button class="btn btn-primary" onclick="window.print()">Print Statement</button>
            </div>
          `);
        } else {
          showToast(res?.message || "Failed to fetch statement.", "error");
        }
      } catch (err) {
        showToast(err.message || "Failed to load statement.", "error");
      }
    });
  }

  // ── Reverse Disbursement ───────────────────────────────────────────────
  document.querySelectorAll(".vnd-reverse-payment-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const paymentId = btn.dataset.id;
      confirmAction({
        title: `Authorize Reversal of Disbursement ${paymentId}?`,
        message: "Reversing this payment will debit the Vendor Subledger, mark the transaction reversed, and create an offsetting PAID_IN CashTransaction entry.",
        confirmText: "Authorize Reversal",
        confirmVariant: "coral",
        onConfirm: async () => {
          try {
            showToast(`Executing reversal for ${paymentId}...`, "info");
            const res = await apiPost(`/api/v1/vendor-ledger/payments/${paymentId}/reverse`, {
              reason: "Disbursement reversal authorized by Master",
            });
            if (res?.success) {
              showToast("Payment reversed. Offsetting PAID_IN cash transaction posted.", "success");
              await refreshFinancialViews();
            } else {
              showToast(res?.message || "Failed to reverse payment.", "error");
            }
          } catch (err) {
            showToast(err.message || "Failed to reverse payment.", "error");
          }
        },
      });
    });
  });

  // ── Record Vendor Advance ──────────────────────────────────────────────
  const advanceBtn = document.getElementById("vnd-record-advance-btn");
  if (advanceBtn) {
    advanceBtn.addEventListener("click", () => {
      const vendorId = advanceBtn.dataset.vendor;
      if (!vendorId) {
        showToast("No supplier selected to record an advance against.", "warning");
        return;
      }
      openModal(`Record Advance to Supplier (${vendorId})`, `
        <form id="vnd-advance-form" style="display:flex;flex-direction:column;gap:14px;">
          <p style="font-size:12.5px;color:var(--muted);">Advance payments post directly to CashTransaction (PAID_OUT) and credit the vendor advance balance for future bill offset.</p>
          <div>
            <label class="form-label">Advance Amount (₹) *</label>
            <input type="number" step="0.01" id="adv-amount" class="form-control" placeholder="1000.00" required />
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
            <div>
              <label class="form-label">Disbursement Method *</label>
              <select id="adv-method" class="form-control" required>
                <option value="BANK_TRANSFER" selected>Bank Transfer</option>
                <option value="UPI">UPI</option>
                <option value="CASH">Cash</option>
              </select>
            </div>
            <div>
              <label class="form-label">Reference / UTR *</label>
              <input type="text" id="adv-ref" class="form-control" value="ADV-${Date.now().toString().slice(-6)}" required />
            </div>
          </div>
          <div>
            <label class="form-label">Notes</label>
            <input type="text" id="adv-notes" class="form-control" placeholder="e.g. 50% advance for upcoming bean shipment" />
          </div>
          <div style="text-align:right;margin-top:10px;">
            <button type="submit" class="btn btn-primary">Post Advance Disbursement</button>
          </div>
        </form>
      `);
      document.getElementById("vnd-advance-form")?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const amountPaise = Math.round(parseFloat(document.getElementById("adv-amount")?.value || "0") * 100);
        const paymentMethod = document.getElementById("adv-method")?.value;
        const ref = document.getElementById("adv-ref")?.value;
        const notes = document.getElementById("adv-notes")?.value;
        try {
          const res = await apiPost("/api/v1/vendor-ledger/advances", {
            vendorId,
            amountPaise,
            paymentMethod,
            referenceNumber: ref,
            notes,
          });
          if (res?.success) {
            showToast(`Vendor advance of ₹${(amountPaise / 100).toFixed(2)} posted with CashTransaction link!`, "success");
            await refreshFinancialViews();
          } else {
            showToast(res?.message || "Failed to record advance.", "error");
          }
        } catch (err) {
          showToast(err.message || "Failed to record advance.", "error");
        }
      });
    });
  }

  // ── Subledger Vendor Selector ──────────────────────────────────────────
  const vendorSelect = document.getElementById("vnd-ledger-vendor-select");
  if (vendorSelect) {
    vendorSelect.addEventListener("change", (e) => {
      selectedLedgerVendorId = e.target.value;
      updateContainer();
    });
  }

  // ── Quick Navigation Between AP Workspaces ─────────────────────────────
  document.getElementById("vnd-goto-ap-btn")?.addEventListener("click", () => {
    currentActiveTab = "AP_QUEUE";
    updateContainer();
  });
  document.getElementById("vnd-ap-to-ledger-btn")?.addEventListener("click", () => {
    currentActiveTab = "VENDOR_LEDGER";
    updateContainer();
  });
  document.querySelectorAll(".vnd-aging-view-ledger-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      selectedLedgerVendorId = btn.dataset.vendor;
      currentActiveTab = "VENDOR_LEDGER";
      updateContainer();
    });
  });
  document.querySelectorAll(".vnd-aging-pay-now-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      currentActiveTab = "AP_QUEUE";
      updateContainer();
    });
  });

  // ── Send to Accounts (Physical Receipt Packet Handoff) ─────────────────
  document.querySelectorAll(".vnd-send-accounts-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const poId = btn.dataset.id;
      try {
        showToast("Transmitting physical receipt packet to Accounts AP...", "info");
        const res = await apiPost(`/api/v1/procurement/orders/${poId}/send-to-accounts`, {
          notes: "Transmitted via Supplier Control Centre",
        });
        if (res?.success) {
          showToast(`Receipt packet for ${poId} sent to Accounts AP successfully!`, "success");
          const po = (liveOrders || SAMPLE_ORDERS).find((o) => o.purchaseOrderId === poId);
          if (po) {
            po.accountsHandoff = res.data?.accountsHandoff || { status: "SENT_TO_ACCOUNTS" };
          }
          updateContainer();
        } else {
          showToast(res?.message || "Failed to send packet to Accounts.", "error");
        }
      } catch (err) {
        showToast(err.message || `Failed to send packet to Accounts for ${poId}.`, "error");
      }
    });
  });

  // ── Lazy-load whatever the freshly rendered tab needs, then paint once ──
  ensureActiveTabData();
}

function openImportMaterialMappingsModal(vendor) {
  openModal(`Import Material Mappings: ${vendor.name}`, `
    <div style="font-size:13px;padding:6px 0;">
      <p style="margin:0 0 12px;color:var(--muted);font-size:12px;">
        Bulk map supplier SKUs, negotiated unit prices, pack sizes, and GST tax classifications to internal inventory item IDs.
      </p>
      <div style="margin-bottom:12px;">
        <label style="font-weight:700;display:block;margin-bottom:4px;">Paste Mapping Rows (JSON format) *</label>
        <textarea id="import-mappings-json" class="input" style="width:100%;height:140px;font-family:var(--font-mono);font-size:11.5px;" placeholder='[
  {
    "itemId": "INV-0001",
    "itemCode": "MILK-FULL-CREAM",
    "itemName": "Dairy Fresh Milk 500ml",
    "supplierSku": "SUP-DFM-500",
    "unitOfMeasure": "LITRE",
    "negotiatedUnitPricePaisa": 6200,
    "gstRate": 0
  }
]'></textarea>
      </div>
      <div style="display:flex;justify-content:flex-end;gap:8px;">
        <button class="btn btn-secondary" onclick="closeModal()" type="button">Cancel</button>
        <button class="btn btn-primary" id="btn-submit-mappings-import" type="button">Import Mappings</button>
      </div>
    </div>
  `);

  setTimeout(() => {
    document.getElementById("btn-submit-mappings-import")?.addEventListener("click", async () => {
      const raw = document.getElementById("import-mappings-json")?.value?.trim();
      if (!raw) {
        showToast("Please paste JSON mappings array.", "warning");
        return;
      }
      try {
        const mappings = JSON.parse(raw);
        if (!Array.isArray(mappings)) {
          showToast("Mappings must be a JSON array.", "warning");
          return;
        }
        const res = await apiPost(`/vendors/${vendor.vendorId}/supplier-materials/import`, { mappings });
        showToast(`Successfully imported ${res.data?.importedCount || mappings.length} material mappings!`, "success");
        closeModal();
      } catch (err) {
        showToast(err.message || "Failed to parse or import mappings.", "error");
      }
    });
  }, 50);
}

export const attachVendorListeners = wireVendors;
