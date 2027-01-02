// PAGE: Sales & Cash Book
// Master and café admin: open the till, record cash in and out, move cash to the
// safe or the bank, count the drawer and close the till. Owner: read only.
// The till itself (RegisterSession on the server) is the one source for float,
// sales, movements and expected cash. This page never works them out on its own.

import { exportDomTable } from "../../utils/exportFile.js";
import { showToast, skeleton } from "../../components.js";
import { apiGet, apiPost } from "../../apiClient.js";
import { state } from "../../state.js";
import { escapeHtml } from "../../utils/html.js";

// ─── Constants ────────────────────────────────────────────────────────────────
const DENOMS = [2000, 500, 200, 100, 50, 20, 10, 5, 2, 1];

const TX_TYPES = [
  { value: "OPENING_BALANCE",   label: "Opening Balance",        dir: "IN" },
  { value: "CASH_IN",           label: "Cash In (General)",       dir: "IN" },
  { value: "PAID_IN",           label: "Paid In / Top-up",       dir: "IN" },
  { value: "CASH_TRANSFER_IN",  label: "Cash Transfer (In)",     dir: "IN" },
  { value: "CASH_OUT",          label: "Cash Out (General)",      dir: "OUT" },
  { value: "PAID_OUT",          label: "Paid Out / Petty Expense",dir: "OUT" },
  { value: "BANK_DEPOSIT",      label: "Bank Deposit",           dir: "OUT" },
  { value: "CASH_TRANSFER_OUT", label: "Cash Transfer (Out)",    dir: "OUT" },
  { value: "CLOSING_ADJUSTMENT",label: "Closing Adjustment",  dir: "BOTH" },
];

const CATEGORIES = [
  "OPENING_FLOAT",
  "SAFE_DROP",
  "BANK_DEPOSIT",
  "PETTY_CASH_EXPENSE",
  "MILK_PURCHASE",
  "ICE_PURCHASE",
  "VEGETABLES_LOCAL",
  "FLOAT_TOPUP",
  "STAFF_ADVANCE",
  "DRAWER_DISCREPANCY",
  "CUSTOMER_REFUND",
  "OTHER_EXPENSE",
  "SALES_COLLECTION",
];

const PAYMENT_METHODS = ["CASH", "UPI", "CARD", "BANK_TRANSFER", "WALLET", "CREDIT"];

// ─── Module State ─────────────────────────────────────────────────────────────
let _root = null;
let _activeTab = "ledger"; // 'ledger' | 'drawer' | 'movements' | 'tender' | 'eod' | 'history'
let _denomCounts = { 2000: 0, 500: 0, 200: 0, 100: 0, 50: 0, 20: 0, 10: 0, 5: 0, 2: 0, 1: 0 };
let _transactions = [];
let _selectedCafe = "";
let _selectedDate = "";
let _searchFilter = "";
let _typeFilter = "ALL";
let _directionFilter = "ALL";
let _page = 1;
let _totalPages = 1;
let _loading = false;

let _sessions = [];        // tills of the selected day, plus any still open
let _history = [];         // recent tills of this café
let _custody = null;       // cash in the till, in the safe and on the way to the bank
let _openTickets = null;   // unfinished bills; null when not known
let _loadError = "";
let _closing = { card: false, signOff: false, note: "" };

const EMPTY_TILL = {
  sessionId: "", status: "NOT_STARTED", registerId: "", cashierName: "", businessDate: "",
  openingFloat: 0, cashSales: 0, upiSales: 0, cardSales: 0, otherSales: 0, totalSales: 0,
  totalPaidIn: 0, totalPaidOut: 0, totalSafeDrops: 0, totalBankDeposits: 0, expectedCash: 0, countedCash: null, variance: null,
};
let _sessionInfo = { ...EMPTY_TILL };

/** Turns a till record from the server into the figures this page shows, in rupees. */
function describeTill(session) {
  if (!session) return { ...EMPTY_TILL };
  const sumOf = (...types) => (session.cashEvents || [])
    .filter((e) => types.includes(e.eventType))
    .filter((e) => e.eventType !== "BANK_DEPOSIT" || e.sourceCustody === "REGISTER")
    .reduce((sum, e) => sum + (Number(e.amountPaisa) || 0), 0) / 100;
  const rupees = (paisa) => (Number(paisa) || 0) / 100;
  const cashSales = sumOf("CASH_SALE");
  const upiSales = rupees(session.totalUpiSalesPaisa);
  const cardSales = rupees(session.totalCardSalesPaisa);
  const totalSales = rupees(session.totalSalesPaisa);
  return {
    sessionId: session.registerSessionId,
    status: session.status,
    registerId: session.registerId || "",
    cashierName: session.cashierName || session.cashierUserId || "",
    businessDate: session.businessDate || "",
    openingFloat: rupees(session.openingFloatPaisa),
    cashSales, upiSales, cardSales, totalSales,
    otherSales: Math.max(0, totalSales - cashSales - upiSales - cardSales),
    totalPaidIn: sumOf("CASH_IN", "RECEIVABLE_COLLECTION", "ADVANCE_DEPOSIT"),
    totalPaidOut: sumOf("CASH_OUT", "CASH_REFUND", "ADVANCE_REFUND"),
    totalSafeDrops: sumOf("SAFE_DROP"),
    totalBankDeposits: sumOf("BANK_DEPOSIT"),
    expectedCash: rupees(session.expectedCashPaisa),
    countedCash: session.countedCashPaisa == null ? null : rupees(session.countedCashPaisa),
    variance: session.status === "CLOSED" ? rupees(session.cashVariancePaisa) : null,
  };
}

const TILL_STATUS = { OPEN: "TILL OPEN", CLOSED: "TILL CLOSED", NOT_STARTED: "TILL NOT OPENED" };
function tillIsOpen() { return _sessionInfo.status === "OPEN"; }
function words(value) { return String(value || "").replaceAll("_", " ").toLowerCase().replace(/^./, (c) => c.toUpperCase()); }
function typeLabel(value) { return TX_TYPES.find((t) => t.value === value)?.label || words(value); }

// A half-finished count survives a page change or a refresh on this computer.
function countKey() { return `zamorin_till_count_${_sessionInfo.sessionId}`; }
function saveCount() {
  if (!tillIsOpen()) return;
  try { localStorage.setItem(countKey(), JSON.stringify(_denomCounts)); } catch { /* storage is full or off */ }
}
function restoreCount() {
  DENOMS.forEach((d) => { _denomCounts[d] = 0; });
  if (!tillIsOpen()) return;
  try { Object.assign(_denomCounts, JSON.parse(localStorage.getItem(countKey()) || "{}")); } catch { /* nothing saved */ }
}
function forgetCount() {
  try { localStorage.removeItem(countKey()); } catch { /* nothing saved */ }
}

// ─── Formatting Helpers ───────────────────────────────────────────────────────
function fmtInr(amount) {
  if (amount === null || amount === undefined || isNaN(amount)) return "₹0.00";
  const num = Number(amount);
  const isNegative = num < 0;
  const absNum = Math.abs(num);
  const parts = absNum.toFixed(2).split(".");
  let intPart = parts[0];
  const decPart = parts[1];

  let lastThree = intPart.substring(intPart.length - 3);
  const otherNumbers = intPart.substring(0, intPart.length - 3);
  if (otherNumbers !== "") {
    lastThree = "," + lastThree;
  }
  const formatted = otherNumbers.replace(/\B(?=(\d{2})+(?!\d))/g, ",") + lastThree;
  return (isNegative ? "-₹" : "₹") + formatted + (decPart !== "00" ? "." + decPart : "");
}

function fmtDate(isoStr) {
  if (!isoStr) return "—";
  try {
    return new Intl.DateTimeFormat("en-IN", {
      timeZone: "Asia/Kolkata",
      day: "2-digit", month: "short", year: "numeric",
    }).format(new Date(isoStr));
  } catch { return isoStr; }
}

function fmtTime(isoStr) {
  if (!isoStr) return "—";
  try {
    return new Intl.DateTimeFormat("en-IN", {
      timeZone: "Asia/Kolkata",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: true,
    }).format(new Date(isoStr));
  } catch { return isoStr; }
}

function getIstDate(offset = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(d);
}

function currentRole() { return (state.role || "").toLowerCase(); }
function isMaster()     { return currentRole() === "master"; }
function isOwner()      { return currentRole() === "owner"; }
function isCafeAdmin()  { return currentRole() === "cafe_admin"; }
function isPrimary()    { return isMaster() && !!(state.auth?.user?.isPrimaryMaster || state.user?.isPrimaryMaster); }
function canWrite()     { return isMaster() || isCafeAdmin(); }
function canReverse()   { return isMaster(); }

function getAssignedCafes() {
  const u = state.auth?.user || state.user || {};
  return u.assignedCafes || state.assignedCafes || [];
}

function getDefaultCafe() {
  const u = state.auth?.user || state.user || {};
  return u.primaryCafeId || u.assignedCafeIds?.[0] || state.currentCafeId || "";
}

function countTotal() {
  return DENOMS.reduce((sum, d) => sum + (Number(_denomCounts[d]) || 0) * d, 0);
}

function calculateExpectedCash() {
  return _sessionInfo.expectedCash;
}

function calculateVariance() {
  return countTotal() - calculateExpectedCash();
}

function directionBadge(dir) {
  if (dir === "IN")  return `<span class="z-pill z-pill-mint" style="font-size:10.5px;">↓ INFLOW</span>`;
  if (dir === "OUT") return `<span class="z-pill z-pill-coral" style="font-size:10.5px;">↑ OUTFLOW</span>`;
  return `<span class="z-pill z-pill-info" style="font-size:10.5px;">↔ ADJUST</span>`;
}

function statusBadge(status) {
  const map = {
    POSTED:   "z-pill-mint",
    REVERSED: "z-pill-coral",
    PENDING:  "z-pill-amber",
    OPEN:     "z-pill-mint",
    CLOSED:   "z-pill-dark",
  };
  const cls = map[status] || "z-pill-dark";
  return `<span class="z-pill ${cls}" style="font-size:10.5px;">${words(status || "POSTED")}</span>`;
}

// ─── Main Render Shell ────────────────────────────────────────────────────────
export function renderCashBook() {
  const defaultCafe = _selectedCafe || getDefaultCafe();
  _selectedCafe = defaultCafe;
  if (!_selectedDate) _selectedDate = getIstDate();

  const cafes = getAssignedCafes();
  const cafeOptions = cafes
    .map(c => `<option value="${c.cafeId}" ${_selectedCafe === c.cafeId ? "selected" : ""}>${c.name || c.cafeId} (${c.cafeId})</option>`)
    .join("");

  return `
    <div class="page-enter" style="max-width:1400px; margin:0 auto; padding-bottom:60px;">
      
      <!-- ── 1. Page Header & Operational Command Bar ──────────────────────── -->
      <div style="display:flex; justify-content:space-between; align-items:flex-start; flex-wrap:wrap; gap:16px; margin-bottom:18px; border-bottom:1px solid var(--line); padding-bottom:16px;">
        <div>
          <div style="display:flex; align-items:center; gap:10px; margin-bottom:4px; flex-wrap:wrap;">
            <h1 class="page-title" style="font-size:24px; font-weight:800; margin:0; color:var(--ink); letter-spacing:-0.3px;">Sales &amp; Cash Book</h1>
          </div>
          <p style="font-size:13px; color:var(--muted); margin:0;">
            Open the till, record cash in and out, move cash to the safe or bank, and close the day.
          </p>
        </div>

        <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
          ${canWrite() ? `
            ${tillIsOpen() ? "" : `<button class="z-btn z-btn-primary z-btn-sm" id="btn-open-session" type="button" style="font-weight:600;">
              Open Till
            </button>`}
            <button class="z-btn z-btn-secondary z-btn-sm" id="btn-quick-entry" type="button" style="font-weight:600;">
              Record Movement
            </button>
            <button class="z-btn z-btn-secondary z-btn-sm" id="btn-safe-drop" type="button" style="font-weight:600;">
              Safe Drop
            </button>
            <button class="z-btn z-btn-primary z-btn-sm" id="btn-close-session" type="button" style="font-weight:700;" ${tillIsOpen() ? "" : "disabled"}>
              Close Till &amp; Reconcile
            </button>
          ` : `
            <span class="z-pill z-pill-info" style="font-size:11px;">READ ONLY</span>
          `}
          <button class="z-btn z-btn-ghost z-btn-sm" id="btn-export-eod" type="button">
            Print
          </button>
          <button class="z-btn z-btn-ghost z-btn-sm" id="btn-refresh" type="button">
            ↻ Refresh
          </button>
        </div>
      </div>

      ${_loadError ? `<div role="alert" class="z-card" style="padding:12px 16px; margin-bottom:18px; color:var(--danger);">${escapeHtml(_loadError)}</div>` : ""}

      <!-- ── 2. Session Context & Scope Bar ────────────────────────────────── -->
      <div class="z-card" style="padding:14px 18px; margin-bottom:18px; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:14px; background:var(--surface);">
        <div style="display:flex; align-items:center; gap:14px; flex-wrap:wrap;">
          <div style="display:flex; align-items:center; gap:6px;">
            <label style="font-size:12px; color:var(--muted); font-weight:700; text-transform:uppercase; letter-spacing:0.4px;">Café:</label>
            <select id="scb-cafe-select" class="z-input z-select select-sm" style="font-size:12.5px; font-weight:600; min-width:200px;">
              ${cafeOptions}
            </select>
          </div>

          <div style="display:flex; align-items:center; gap:6px;">
            <label style="font-size:12px; color:var(--muted); font-weight:700; text-transform:uppercase; letter-spacing:0.4px;">Date:</label>
            <input type="date" id="scb-date-input" class="z-input input-sm" value="${_selectedDate}" style="font-size:12.5px; padding:4px 10px;" />
          </div>

        </div>

        <!-- Session Status Pill & Cashier Info -->
        <div style="display:flex; align-items:center; gap:10px; font-size:12px; flex-wrap:wrap;">
          <span style="color:var(--muted);">Till: <strong style="color:var(--ink);">${escapeHtml(_sessionInfo.registerId || '—')}</strong></span>
          <span style="color:var(--muted);">Cashier: <strong style="color:var(--ink);">${escapeHtml(_sessionInfo.cashierName || '—')}</strong></span>
          <span class="z-pill ${tillIsOpen() ? "z-pill-mint" : "z-pill-dark"}" style="font-size:11px; font-weight:700;">
            ● ${TILL_STATUS[_sessionInfo.status]}${tillIsOpen() && _sessionInfo.businessDate !== getIstDate() ? ` SINCE ${fmtDate(_sessionInfo.businessDate).toUpperCase()}` : ''}
          </span>
        </div>
      </div>

      <!-- ── 3. Session Financial KPI Strip ─────────────────────────────────── -->
      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(170px, 1fr)); gap:12px; margin-bottom:18px;">
        
        <div class="z-card" style="padding:14px 16px; background:var(--surface);">
          <div style="font-size:11px; font-weight:700; color:var(--muted); text-transform:uppercase; letter-spacing:0.4px;">Opening Float</div>
          <div style="font-size:22px; font-weight:800; color:var(--ink); margin:4px 0;" id="kpi-opening">
            ${fmtInr(_sessionInfo.openingFloat)}
          </div>
          <div style="font-size:11px; color:var(--muted);">Base drawer reserve</div>
        </div>

        <div class="z-card" style="padding:14px 16px; background:var(--surface);">
          <div style="font-size:11px; font-weight:700; color:var(--success); text-transform:uppercase; letter-spacing:0.4px;">Cash In / Sales (+)</div>
          <div style="font-size:22px; font-weight:800; color:var(--success); margin:4px 0;" id="kpi-cashin">
            ${fmtInr(_sessionInfo.cashSales + _sessionInfo.totalPaidIn)}
          </div>
          <div style="font-size:11px; color:var(--muted);">Total cash received</div>
        </div>

        <div class="z-card" style="padding:14px 16px; background:var(--surface);">
          <div style="font-size:11px; font-weight:700; color:var(--danger); text-transform:uppercase; letter-spacing:0.4px;">Cash Out / Paid (-)</div>
          <div style="font-size:22px; font-weight:800; color:var(--danger); margin:4px 0;" id="kpi-cashout">
            ${fmtInr(_sessionInfo.totalPaidOut)}
          </div>
          <div style="font-size:11px; color:var(--muted);">Petty cash, expenses and refunds</div>
        </div>

        <div class="z-card" style="padding:14px 16px; background:var(--surface);">
          <div style="font-size:11px; font-weight:700; color:var(--warning); text-transform:uppercase; letter-spacing:0.4px;">Safe Drops (-)</div>
          <div style="font-size:22px; font-weight:800; color:var(--warning); margin:4px 0;" id="kpi-safedrop">
            ${fmtInr(_sessionInfo.totalSafeDrops)}
          </div>
          <div style="font-size:11px; color:var(--muted);">In the safe now: ${fmtInr((_custody?.safePaisa || 0) / 100)}</div>
        </div>

        <div class="z-card" style="padding:14px 16px; background:var(--surface-sunken); border:2px solid var(--line-strong);">
          <div style="font-size:11px; font-weight:700; color:var(--ink); text-transform:uppercase; letter-spacing:0.4px;">Expected in Drawer</div>
          <div style="font-size:22px; font-weight:800; color:var(--ink); margin:4px 0;" id="kpi-expected">
            ${fmtInr(calculateExpectedCash())}
          </div>
          <div style="font-size:11px; color:var(--muted);">Float plus cash in, less cash out</div>
        </div>

        <div class="z-card" style="padding:14px 16px; background:var(--surface);">
          <div style="font-size:11px; font-weight:700; color:var(--muted); text-transform:uppercase; letter-spacing:0.4px;">Physical Count</div>
          <div style="font-size:22px; font-weight:800; color:var(--ink); margin:4px 0;" id="kpi-counted">
            ${fmtInr(countTotal())}
          </div>
          <div style="font-size:11px; color:var(--muted);" id="kpi-variance-status">
            ${countTotal() === 0 ? "Pending drawer count" : fmtInr(calculateVariance()) + " variance"}
          </div>
        </div>

      </div>

      <!-- ── 4. Multi-Tender Payment Strip ──────────────────────────────────── -->
      <div class="z-card" style="padding:10px 16px; margin-bottom:18px; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; background:var(--surface-sunken); font-size:12px;">
        <div style="display:flex; gap:16px; align-items:center; flex-wrap:wrap;">
          <span style="font-weight:700; color:var(--muted); text-transform:uppercase; letter-spacing:0.4px;">Payments:</span>
          <span>Cash: <strong style="color:var(--ink);">${fmtInr(_sessionInfo.cashSales)}</strong></span>
          <span>UPI / QR: <strong style="color:var(--ink);">${fmtInr(_sessionInfo.upiSales)}</strong></span>
          <span>Card (EDC): <strong style="color:var(--ink);">${fmtInr(_sessionInfo.cardSales)}</strong></span>
          <span>Other: <strong style="color:var(--ink);">${fmtInr(_sessionInfo.otherSales)}</strong></span>
        </div>
        <div>
          <span style="color:var(--muted);">Total sales on this till:</span>
          <strong style="color:var(--success); font-size:13.5px; margin-left:4px;">
            ${fmtInr(_sessionInfo.totalSales)}
          </strong>
        </div>
      </div>

      <!-- ── 5. Interactive Subnav Tabs Strip ───────────────────────────────── -->
      <div class="subnav-bar" style="display:flex; gap:6px; border-bottom:1px solid var(--line); margin-bottom:18px; overflow-x:auto; padding-bottom:4px;">
        <button class="subnav-btn ${_activeTab === "ledger" ? "active" : ""}" data-scb-tab="ledger">
          Cash Ledger Entries
        </button>
        <button class="subnav-btn ${_activeTab === "drawer" ? "active" : ""}" data-scb-tab="drawer">
          Drawer Count &amp; Reconciliation
        </button>
        <button class="subnav-btn ${_activeTab === "movements" ? "active" : ""}" data-scb-tab="movements">
          Cash Movements &amp; Safe Drops
        </button>
        <button class="subnav-btn ${_activeTab === "tender" ? "active" : ""}" data-scb-tab="tender">
          Payment Breakdown
        </button>
        <button class="subnav-btn ${_activeTab === "eod" ? "active" : ""}" data-scb-tab="eod">
          Close the Till
        </button>
        <button class="subnav-btn ${_activeTab === "history" ? "active" : ""}" data-scb-tab="history">
          Past Tills
        </button>
      </div>

      <!-- ── 6. Active Tab Content Area ─────────────────────────────────────── -->
      <div id="scb-tab-content">
        ${renderActiveTab()}
      </div>

      <!-- ── 7. Modals Root Injection Target ────────────────────────────────── -->
      <div id="scb-modal-root"></div>

    </div>
  `;
}

// ─── Active Tab Router ────────────────────────────────────────────────────────
function renderActiveTab() {
  switch (_activeTab) {
    case "ledger":
      return renderLedgerTab();
    case "drawer":
      return renderDrawerTab();
    case "movements":
      return renderMovementsTab();
    case "tender":
      return renderTenderTab();
    case "eod":
      return renderEodTab();
    case "history":
      return renderHistoryTab();
    default:
      return renderLedgerTab();
  }
}

// ─── Tab 1: Cash Ledger Entries ──────────────────────────────────────────────
function renderLedgerTab() {
  return `
    <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(min(100%, 320px), 1fr)); gap:16px; align-items:start;">
      
      <!-- Left: Full Transaction Ledger Table -->
      <div class="z-card" style="padding:16px 18px; background:var(--surface);">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px; flex-wrap:wrap; gap:10px;">
          <div>
            <h3 style="font-size:15px; font-weight:700; margin:0; color:var(--ink);">Daily Cash Ledger</h3>
            <div style="font-size:12px; color:var(--muted); margin-top:2px;">All cash in and out on the chosen day.</div>
          </div>

          <!-- Filters -->
          <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
            <input type="text" id="tx-search-input" class="z-input input-sm" placeholder="Search reference, voucher, note..." value="${escapeHtml(_searchFilter)}" style="font-size:12px; width:180px;" />
            
            <select id="tx-type-filter" class="z-input z-select select-sm" style="font-size:12px;">
              <option value="ALL" ${_typeFilter === "ALL" ? "selected" : ""}>All Types</option>
              ${TX_TYPES.map(t => `<option value="${t.value}" ${_typeFilter === t.value ? "selected" : ""}>${t.label}</option>`).join("")}
            </select>

            <select id="tx-dir-filter" class="z-input z-select select-sm" style="font-size:12px;">
              <option value="ALL" ${_directionFilter === "ALL" ? "selected" : ""}>All Directions</option>
              <option value="IN" ${_directionFilter === "IN" ? "selected" : ""}>Inflow (IN)</option>
              <option value="OUT" ${_directionFilter === "OUT" ? "selected" : ""}>Outflow (OUT)</option>
            </select>
          </div>
        </div>

        <div class="table-wrap">
          <table class="z-data-table" style="width:100%;">
            <thead>
              <tr>
                <th>Time / Tx ID</th>
                <th>Type</th>
                <th>Direction</th>
                <th>Category / Reason</th>
                <th>Method</th>
                <th style="text-align:right;">Amount (₹)</th>
                <th>Status</th>
                ${canReverse() ? `<th style="text-align:center;">Action</th>` : ""}
              </tr>
            </thead>
            <tbody id="tx-table-body">
              ${renderTransactionRows()}
            </tbody>
          </table>
        </div>

        <!-- Pagination -->
        <div style="display:flex; justify-content:space-between; align-items:center; margin-top:14px; padding-top:12px; border-top:1px solid var(--line); font-size:12px;">
          <span style="color:var(--muted);" id="tx-pagination-label">
            Page ${_page} of ${_totalPages} · Showing ${_transactions.length} entries
          </span>
          <div style="display:flex; gap:6px;">
            <button class="z-btn z-btn-outline z-btn-sm" id="btn-page-prev" ${_page <= 1 ? "disabled" : ""} type="button">‹ Prev</button>
            <button class="z-btn z-btn-outline z-btn-sm" id="btn-page-next" ${_page >= _totalPages ? "disabled" : ""} type="button">Next ›</button>
          </div>
        </div>
      </div>

      <!-- Right: Quick Movement Entry Panel -->
      <div style="display:flex; flex-direction:column; gap:16px;">
        <div class="z-card" style="padding:16px 18px; background:var(--surface);">
          <div style="font-size:14px; font-weight:700; color:var(--ink); margin-bottom:12px; display:flex; align-items:center; gap:6px;">
            <span>⚡ Quick Cash Movement</span>
          </div>

          <form id="quick-entry-form" style="display:flex; flex-direction:column; gap:10px;">
            <div>
              <label style="font-size:11.5px; font-weight:700; color:var(--muted); display:block; margin-bottom:3px;">Transaction Type</label>
              <select id="qe-type" class="z-input z-select select-sm" style="width:100%;">
                ${TX_TYPES.filter(t => !["OPENING_BALANCE", "BANK_DEPOSIT", "CLOSING_ADJUSTMENT"].includes(t.value)).map(t => `<option value="${t.value}">${t.label}</option>`).join("")}
              </select>
            </div>

            <div>
              <label style="font-size:11.5px; font-weight:700; color:var(--muted); display:block; margin-bottom:3px;">Category / Purpose</label>
              <select id="qe-category" class="z-input z-select select-sm" style="width:100%;">
                ${CATEGORIES.filter(c => !["OPENING_FLOAT", "SAFE_DROP", "BANK_DEPOSIT"].includes(c)).map(c => `<option value="${c}">${words(c)}</option>`).join("")}
              </select>
            </div>

            <div>
              <label style="font-size:11.5px; font-weight:700; color:var(--muted); display:block; margin-bottom:3px;">Amount (₹)</label>
              <input type="number" id="qe-amount" class="z-input input-sm" placeholder="0.00" min="0.01" step="0.01" required style="width:100%; font-weight:700;" />
            </div>

            <div>
              <label style="font-size:11.5px; font-weight:700; color:var(--muted); display:block; margin-bottom:3px;">Payment Method</label>
              <select id="qe-method" class="z-input z-select select-sm" style="width:100%;">
                ${PAYMENT_METHODS.map(m => `<option value="${m}">${m === "UPI" ? m : words(m)}</option>`).join("")}
              </select>
            </div>

            <div>
              <label style="font-size:11.5px; font-weight:700; color:var(--muted); display:block; margin-bottom:3px;">Voucher / Description</label>
              <input type="text" id="qe-desc" class="z-input input-sm" placeholder="Bill no, vendor name or purpose" style="width:100%;" />
            </div>

            ${canWrite() ? `
              <button type="submit" class="z-btn z-btn-primary z-btn-sm" style="margin-top:6px; width:100%; font-weight:700;">
                + Record Transaction
              </button>
            ` : `
              <div style="font-size:11px; color:var(--muted); text-align:center; padding:8px;">Only a master or café admin can record cash.</div>
            `}
          </form>
        </div>

        <!-- Quick Denomination Snapshot -->
        <div class="z-card" style="padding:14px 16px; background:var(--surface-sunken);">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
            <span style="font-size:12.5px; font-weight:700; color:var(--ink);">Till Drawer Total</span>
            
          </div>
          <div style="font-size:20px; font-weight:800; color:var(--ink);">${fmtInr(countTotal())}</div>
          <div style="font-size:11.5px; color:var(--muted); margin-top:2px;">
            Expected: <strong>${fmtInr(calculateExpectedCash())}</strong> · Variance: 
            <strong style="color:${calculateVariance() === 0 ? 'var(--success)' : 'var(--danger)'};">${fmtInr(calculateVariance())}</strong>
          </div>
          <button class="z-btn z-btn-secondary z-btn-sm" id="btn-goto-drawer" type="button" style="margin-top:10px; width:100%; font-size:11.5px;">
            Open Detailed Count Drawer
          </button>
        </div>
      </div>

    </div>
  `;
}

// ─── Tab 2: Drawer Count & Reconciliation ────────────────────────────────────
function renderDrawerTab() {
  const totalCounted = countTotal();
  const expected = calculateExpectedCash();
  const variance = totalCounted - expected;
  const isBalanced = variance === 0;

  return `
    <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(min(100%, 320px), 1fr)); gap:18px; align-items:start;">
      
      <!-- Left: Interactive Denomination Counting Grid -->
      <div class="z-card" style="padding:18px 20px; background:var(--surface);">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px;">
          <div>
            <h3 style="font-size:16px; font-weight:700; margin:0; color:var(--ink);">Physical Denomination Counter</h3>
            <div style="font-size:12px; color:var(--muted); margin-top:2px;">Enter physical note and coin counts present inside the till drawer.</div>
          </div>
          <button class="z-btn z-btn-ghost z-btn-sm" id="btn-clear-denoms" type="button">Reset Counts</button>
        </div>

        <div style="display:grid; grid-template-columns: 1fr 1fr; gap:10px;">
          ${DENOMS.map(d => {
            const count = _denomCounts[d] || 0;
            const subtotal = count * d;
            return `
              <div style="padding:8px 12px; background:var(--surface-sunken); border:1px solid var(--line); border-radius:var(--radius-sm); display:flex; justify-content:space-between; align-items:center;">
                <div>
                  <div style="font-size:13px; font-weight:700; color:var(--ink);">₹${d}</div>
                  <div style="font-size:11px; color:var(--muted);" data-subtotal>= ${fmtInr(subtotal)}</div>
                </div>
                <input 
                  type="number" 
                  class="z-input input-sm denom-input" 
                  data-denom="${d}" 
                  value="${count > 0 ? count : ''}" 
                  placeholder="0" 
                  min="0" 
                  style="width:70px; text-align:right; font-weight:700;" 
                />
              </div>
            `;
          }).join("")}
        </div>

        <div style="margin-top:16px; padding:12px 14px; background:rgba(177,125,56,0.08); border:1px solid rgba(177,125,56,0.25); border-radius:var(--radius-sm); display:flex; justify-content:space-between; align-items:center;">
          <span style="font-weight:700; color:var(--ink); font-size:14px;">Total Physical Count:</span>
          <span style="font-size:22px; font-weight:800; color:var(--ink);" id="tab-denom-total">${fmtInr(totalCounted)}</span>
        </div>
      </div>

      <!-- Right: Reconciliation Breakdown & Approval Box -->
      <div style="display:flex; flex-direction:column; gap:16px;">
        
        <div class="z-card" style="padding:18px 20px; background:var(--surface);">
          <h3 style="font-size:16px; font-weight:700; margin:0 0 14px 0; color:var(--ink);">Drawer Reconciliation Breakdown</h3>

          <div style="display:flex; flex-direction:column; gap:10px; font-size:13px;">
            <div style="display:flex; justify-content:space-between; padding-bottom:8px; border-bottom:1px solid var(--line);">
              <span style="color:var(--muted);">Opening Float:</span>
              <strong style="color:var(--ink);">${fmtInr(_sessionInfo.openingFloat)}</strong>
            </div>

            <div style="display:flex; justify-content:space-between; padding-bottom:8px; border-bottom:1px solid var(--line);">
              <span style="color:var(--muted);">Total Cash Sales (+):</span>
              <strong style="color:var(--success);">${fmtInr(_sessionInfo.cashSales)}</strong>
            </div>

            <div style="display:flex; justify-content:space-between; padding-bottom:8px; border-bottom:1px solid var(--line);">
              <span style="color:var(--muted);">Paid-In Top-ups (+):</span>
              <strong style="color:var(--success);">${fmtInr(_sessionInfo.totalPaidIn)}</strong>
            </div>

            <div style="display:flex; justify-content:space-between; padding-bottom:8px; border-bottom:1px solid var(--line);">
              <span style="color:var(--muted);">Paid-Out Petty Cash (-):</span>
              <strong style="color:var(--danger);">${fmtInr(_sessionInfo.totalPaidOut)}</strong>
            </div>

            <div style="display:flex; justify-content:space-between; padding-bottom:8px; border-bottom:1px solid var(--line);">
              <span style="color:var(--muted);">Mid-Day Safe Drops (-):</span>
              <strong style="color:var(--warning);">${fmtInr(_sessionInfo.totalSafeDrops)}</strong>
            </div>

            ${_sessionInfo.totalBankDeposits ? `<div style="display:flex; justify-content:space-between; padding-bottom:8px; border-bottom:1px solid var(--line);">
              <span style="color:var(--muted);">Banked from the till (-):</span>
              <strong style="color:var(--warning);">${fmtInr(_sessionInfo.totalBankDeposits)}</strong>
            </div>` : ""}

            <div style="display:flex; justify-content:space-between; padding:10px 0; font-size:14px; font-weight:700; border-bottom:2px solid var(--line);">
              <span style="color:var(--ink);">Expected in the till:</span>
              <span style="color:var(--ink);" id="drawer-expected">${fmtInr(expected)}</span>
            </div>

            <div style="display:flex; justify-content:space-between; padding:10px 0; font-size:14px; font-weight:700; border-bottom:2px solid var(--line);">
              <span style="color:var(--ink);">Actual Physical Count:</span>
              <span style="color:var(--ink);" id="drawer-counted">${fmtInr(totalCounted)}</span>
            </div>

            <div id="drawer-variance" style="display:flex; justify-content:space-between; align-items:center; padding:12px 14px; border-radius:var(--radius-sm); background:${isBalanced ? 'rgba(52,211,153,0.1)' : 'rgba(251,113,133,0.1)'}; border:1px solid ${isBalanced ? 'rgba(52,211,153,0.3)' : 'rgba(251,113,133,0.3)'};">
              <div>
                <div data-variance-label style="font-size:12px; font-weight:700; color:${isBalanced ? 'var(--success)' : 'var(--danger)'}; text-transform:uppercase;">
                  ${isBalanced ? 'Count matches' : (variance > 0 ? 'Cash over' : 'Cash short')}
                </div>
                
              </div>
              <div data-variance-amount style="font-size:20px; font-weight:800; color:${isBalanced ? 'var(--success)' : 'var(--danger)'};">
                ${fmtInr(variance)}
              </div>
            </div>
          </div>

          ${canWrite() ? `<div style="margin-top:16px;">
            <button class="z-btn z-btn-primary" id="btn-reconcile-confirm" type="button" style="width:100%; font-weight:700;" ${tillIsOpen() ? "" : "disabled"}>
              Continue to closing the till
            </button>
            <div style="font-size:11px; color:var(--muted); margin-top:6px;">${tillIsOpen() ? "Your count is kept on this computer until the till is closed." : "Open the till first."}</div>
          </div>` : ""}
        </div>

      </div>

    </div>
  `;
}

function countEvents(...types) {
  const current = _sessions.find((s) => s.registerSessionId === _sessionInfo.sessionId);
  return (current?.cashEvents || []).filter((e) => types.includes(e.eventType)).length;
}

// Everything except sales: those have their own screens.
function isMovement(t) {
  return t.referenceType === "REGISTER_SESSION" || t.referenceType === "BANK_DEPOSIT"
    || ["PAID_IN", "PAID_OUT", "BANK_DEPOSIT", "CASH_TRANSFER_IN", "CASH_TRANSFER_OUT"].includes(t.transactionType);
}

// ─── Tab 3: Cash Movements & Safe Drops ───────────────────────────────────────
function renderMovementsTab() {
  return `
    <div style="display:flex; flex-direction:column; gap:16px;">
      
      <div class="z-card" style="padding:16px 18px; background:var(--surface);">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px; flex-wrap:wrap; gap:10px;">
          <div>
            <h3 style="font-size:16px; font-weight:700; margin:0; color:var(--ink);">Cash Movements and Safe Drops</h3>
            <div style="font-size:12px; color:var(--muted); margin-top:2px;">Safe drops, bank deposits, petty cash and float top-ups on the chosen day.</div>
          </div>
          ${canWrite() ? `
            <div style="display:flex; gap:8px; flex-wrap:wrap;">
              <button class="z-btn z-btn-secondary z-btn-sm" id="btn-movement-safedrop" type="button">Safe Drop</button>
              <button class="z-btn z-btn-secondary z-btn-sm" id="btn-movement-bankdeposit" type="button">Bank Deposit</button>
              <button class="z-btn z-btn-secondary z-btn-sm" id="btn-movement-petty" type="button">Petty Cash</button>
              <button class="z-btn z-btn-primary z-btn-sm" id="btn-movement-topup" type="button">Float Top-up</button>
            </div>
          ` : ""}
        </div>

        <!-- Movement Summary Tiles -->
        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(200px, 1fr)); gap:12px; margin-bottom:16px;">
          <div style="padding:12px 14px; background:var(--surface-sunken); border:1px solid var(--line); border-radius:var(--radius-sm);">
            <div style="font-size:11px; font-weight:700; color:var(--muted); text-transform:uppercase;">Safe Drops</div>
            <div style="font-size:18px; font-weight:800; color:var(--ink); margin:2px 0;">${fmtInr(_sessionInfo.totalSafeDrops)}</div>
            <div style="font-size:11px; color:var(--muted);">${countEvents('SAFE_DROP')} on this till</div>
          </div>

          <div style="padding:12px 14px; background:var(--surface-sunken); border:1px solid var(--line); border-radius:var(--radius-sm);">
            <div style="font-size:11px; font-weight:700; color:var(--muted); text-transform:uppercase;">Paid Out</div>
            <div style="font-size:18px; font-weight:800; color:var(--danger); margin:2px 0;">${fmtInr(_sessionInfo.totalPaidOut)}</div>
            <div style="font-size:11px; color:var(--muted);">${countEvents('CASH_OUT', 'CASH_REFUND', 'ADVANCE_REFUND')} on this till</div>
          </div>

          <div style="padding:12px 14px; background:var(--surface-sunken); border:1px solid var(--line); border-radius:var(--radius-sm);">
            <div style="font-size:11px; font-weight:700; color:var(--muted); text-transform:uppercase;">Paid In</div>
            <div style="font-size:18px; font-weight:800; color:var(--success); margin:2px 0;">${fmtInr(_sessionInfo.totalPaidIn)}</div>
            <div style="font-size:11px; color:var(--muted);">${countEvents('CASH_IN', 'RECEIVABLE_COLLECTION', 'ADVANCE_DEPOSIT')} on this till</div>
          </div>
        </div>

        <div class="table-wrap">
          <table class="z-data-table" style="width:100%;">
            <thead>
              <tr>
                <th>Timestamp</th>
                <th>Type</th>
                <th>Category</th>
                <th>Voucher / Ref</th>
                <th>Recorded By</th>
                <th>Payment Method</th>
                <th style="text-align:right;">Amount (₹)</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              ${(() => {
                const movements = _transactions.filter(isMovement);
                if (movements.length === 0) {
                  return '<tr><td colspan="8" style="padding:24px; text-align:center; color:var(--muted); font-size:13px;">No cash movements recorded on this day.</td></tr>';
                }
                return movements.map(t => `
                    <tr>
                      <td>${fmtTime(t.recordedAt)}</td>
                      <td>${escapeHtml(t.category === "SAFE_DROP" ? "Safe Drop" : typeLabel(t.transactionType))}</td>
                      <td>${escapeHtml(words(t.category))}</td>
                      <td>${escapeHtml(t.description || t.cashTransactionId)}</td>
                      <td>${escapeHtml(t.recordedBy || "—")}</td>
                      <td>${escapeHtml(t.paymentMethod === "UPI" ? "UPI" : words(t.paymentMethod || "CASH"))}</td>
                      <td style="text-align:right; font-weight:700; color:${t.direction === "OUT" ? "var(--danger)" : "var(--success)"};">${t.direction === "OUT" ? "-" : "+"}${fmtInr(t.amount)}</td>
                      <td>${statusBadge(t.status)}</td>
                    </tr>`).join("");
              })()}
            </tbody>
          </table>
        </div>

      </div>

    </div>
  `;
}

// ─── Tab 4: Tender & Multi-Payment Breakdown ──────────────────────────────────
function renderTenderTab() {
  const channels = [
    ["Cash", "Taken at the counter", _sessionInfo.cashSales],
    ["UPI and QR", "Paid by UPI", _sessionInfo.upiSales],
    ["Cards", "Credit and debit cards", _sessionInfo.cardSales],
    ["Other", "Wallet, credit, vouchers and delivery apps", _sessionInfo.otherSales],
  ];
  return `
    <div class="z-card" style="padding:18px 20px; background:var(--surface); max-width:720px;">
      <h3 style="font-size:16px; font-weight:700; margin:0 0 4px 0; color:var(--ink);">How customers paid on this till</h3>
      <p style="font-size:12px; color:var(--muted); margin:0 0 14px;">Check the card figure against the settlement slip your card machine prints.</p>
      <div style="display:flex; flex-direction:column; gap:12px;">
        ${channels.map(([label, hint, amount]) => `
          <div style="padding:12px 14px; background:var(--surface-sunken); border:1px solid var(--line); border-radius:var(--radius-sm); display:flex; justify-content:space-between; align-items:center;">
            <div>
              <div style="font-size:13.5px; font-weight:700; color:var(--ink);">${label}</div>
              <div style="font-size:11px; color:var(--muted);">${hint}</div>
            </div>
            <div style="text-align:right;">
              <div style="font-size:15px; font-weight:800; color:var(--ink);">${fmtInr(amount)}</div>
              <div style="font-size:11px; color:var(--muted);">${_sessionInfo.totalSales > 0 ? `${((amount / _sessionInfo.totalSales) * 100).toFixed(1)}% of sales` : "No sales yet"}</div>
            </div>
          </div>`).join("")}
      </div>
    </div>
  `;
}

// ─── Tab 5: Close the till ───────────────────────────────────────────────────
function renderEodTab() {
  if (!tillIsOpen()) {
    return `<div class="z-card" style="padding:28px; text-align:center; background:var(--surface);">
      <div style="font-weight:700; color:var(--ink);">No till is open at this café.</div>
      <div style="font-size:12.5px; color:var(--muted); margin-top:4px;">${_sessionInfo.status === "CLOSED" ? `The last till of this day closed with ${fmtInr(_sessionInfo.countedCash)} counted and a difference of ${fmtInr(_sessionInfo.variance)}.` : "Open the till to start the day."}</div>
    </div>`;
  }
  const counted = countTotal();
  const variance = calculateVariance();
  const row = ({ id, done, title, text, manual }) => `
    <label style="display:flex; align-items:flex-start; gap:12px; padding:12px 14px; background:var(--surface-sunken); border:1px solid var(--line); border-radius:var(--radius-sm); ${manual ? "cursor:pointer;" : ""}">
      <input type="checkbox" ${id ? `id="${id}"` : ""} ${done ? "checked" : ""} ${manual && canWrite() ? "" : "disabled"} style="margin-top:3px; transform:scale(1.2);" />
      <div>
        <div style="font-size:13.5px; font-weight:700; color:var(--ink);">${title}</div>
        <div style="font-size:12px; color:var(--muted);">${text}</div>
      </div>
    </label>`;
  return `
    <div style="max-width:860px; margin:0 auto;">
      <div class="z-card" style="padding:22px 24px; background:var(--surface);" data-print-area>
        <h3 style="font-size:18px; font-weight:800; margin:0; color:var(--ink);">Close the till</h3>
        <div style="font-size:13px; color:var(--muted); margin:3px 0 18px;">Till ${escapeHtml(_sessionInfo.registerId)}, opened by ${escapeHtml(_sessionInfo.cashierName)} on ${fmtDate(_sessionInfo.businessDate)}.</div>

        <div style="display:flex; flex-direction:column; gap:12px;">
          ${row({ done: _openTickets === 0, title: "1. Open bills are finished", text: _openTickets === null ? "Open bills could not be checked." : _openTickets === 0 ? "No open bills." : `${_openTickets} ${_openTickets === 1 ? "bill is" : "bills are"} still open. Finish or clear them at the till.` })}
          ${row({ done: counted > 0, title: "2. Cash in the drawer is counted", text: counted > 0 ? `${fmtInr(counted)} counted, ${fmtInr(calculateExpectedCash())} expected.` : "Count the notes and coins in Drawer Count &amp; Reconciliation." })}
          ${row({ done: _sessionInfo.totalSafeDrops > 0, title: "3. Extra cash is in the safe", text: `${fmtInr(_sessionInfo.totalSafeDrops)} moved to the safe from this till.` })}
          ${row({ id: "chk-eod-edc", done: _closing.card, manual: true, title: "4. Card machine is settled", text: `Card sales on this till: ${fmtInr(_sessionInfo.cardSales)}. Tick when the slip matches.` })}
          ${row({ id: "chk-eod-signoff", done: _closing.signOff, manual: true, title: "5. Cashier and manager agree", text: "Tick when both have checked the count." })}
        </div>

        <div style="margin-top:14px;">
          <label for="eod-note" style="font-size:12px; font-weight:700; color:${counted > 0 && variance !== 0 ? "var(--danger)" : "var(--muted)"}; display:block; margin-bottom:4px;">
            ${counted > 0 && variance !== 0 ? `The count is ${fmtInr(Math.abs(variance))} ${variance > 0 ? "over" : "short"}. Say why (needed)` : "Closing note (optional)"}
          </label>
          <textarea id="eod-note" class="z-input z-textarea input-sm" style="width:100%; min-height:60px;" ${canWrite() ? "" : "disabled"}>${escapeHtml(_closing.note)}</textarea>
        </div>

        <div style="margin-top:20px; padding-top:16px; border-top:1px solid var(--line); display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap;">
          <button class="z-btn z-btn-ghost" id="btn-print-checklist" type="button">Print</button>
          ${canWrite() ? `<button class="z-btn z-btn-primary" id="btn-execute-eod-close" type="button" style="font-size:14px; padding:10px 24px; font-weight:700;">
            Close the till
          </button>` : ""}
        </div>
      </div>
    </div>
  `;
}

// ─── Tab 6: Session History & Audit Trail ─────────────────────────────────────
function renderHistoryTab() {
  return `
    <div class="z-card" style="padding:16px 18px; background:var(--surface);">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px; flex-wrap:wrap; gap:10px;">
        <div>
          <h3 style="font-size:16px; font-weight:700; margin:0; color:var(--ink);">Past Tills</h3>
          <div style="font-size:12px; color:var(--muted); margin-top:2px;">The last 30 tills at this café, with the count and any difference.</div>
        </div>
        <button class="z-btn z-btn-outline z-btn-sm" id="btn-export-history" type="button">Export</button>
      </div>

      <div class="table-wrap">
        <table class="z-data-table" style="width:100%;">
          <thead>
            <tr>
              <th>Till</th>
              <th>Date</th>
              <th>Café</th>
              <th>Cashier</th>
              <th style="text-align:right;">Opening Float</th>
              <th style="text-align:right;">Cash Sales</th>
              <th style="text-align:right;">Safe Drops</th>
              <th style="text-align:right;">Closing Count</th>
              <th style="text-align:right;">Variance</th>
              <th>Status</th>
              <th>Note</th>
            </tr>
          </thead>
          <tbody>
            ${_history.length ? _history.map(renderHistoryRow).join("") : `<tr>
              <td colspan="11" style="text-align:center; padding:32px; color:var(--muted); font-size:13px;">
                No tills have been opened at this café yet.
              </td>
            </tr>`}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

function renderHistoryRow(session) {
  const t = describeTill(session);
  const money = (v) => (v === null ? "—" : fmtInr(v));
  return `<tr>
    <td><strong>${escapeHtml(t.registerId)}</strong><div style="font-size:11px; color:var(--muted);">${escapeHtml(t.sessionId)}</div></td>
    <td>${fmtDate(t.businessDate)}</td>
    <td>${escapeHtml(session.cafeId)}</td>
    <td>${escapeHtml(t.cashierName)}</td>
    <td style="text-align:right;">${fmtInr(t.openingFloat)}</td>
    <td style="text-align:right;">${fmtInr(t.cashSales)}</td>
    <td style="text-align:right;">${fmtInr(t.totalSafeDrops)}</td>
    <td style="text-align:right;">${money(t.countedCash)}</td>
    <td style="text-align:right; font-weight:700; color:${t.variance ? "var(--danger)" : "var(--ink)"};">${money(t.variance)}</td>
    <td>${statusBadge(t.status)}</td>
    <td>${escapeHtml(session.closingDeclarationNote || "—")}</td>
  </tr>`;
}

// ─── Transaction Table Rows ───────────────────────────────────────────────────
function renderTransactionRows() {
  if (_loading) {
    return `<tr><td colspan="8" style="padding:24px 0;">${skeleton("40px")}${skeleton("40px")}${skeleton("40px")}</td></tr>`;
  }

  let filtered = _transactions;
  if (_searchFilter) {
    const q = _searchFilter.toLowerCase();
    filtered = filtered.filter(t => 
      (t.cashTransactionId || "").toLowerCase().includes(q) ||
      (t.category || "").toLowerCase().includes(q) ||
      (t.description || "").toLowerCase().includes(q)
    );
  }

  if (_typeFilter !== "ALL") {
    filtered = filtered.filter(t => t.transactionType === _typeFilter);
  }

  if (_directionFilter !== "ALL") {
    filtered = filtered.filter(t => t.direction === _directionFilter);
  }

  if (!filtered.length) {
    return `
      <tr>
        <td colspan="8" style="text-align:center; padding:48px 16px; color:var(--muted);">
          <div style="font-size:28px; margin-bottom:8px;"></div>
          <div style="font-weight:700; color:var(--ink); font-size:14px;">No cash transactions found</div>
          <div style="font-size:12px; margin-top:2px;">No records match the selected date, café and filter criteria.</div>
        </td>
      </tr>
    `;
  }

  return filtered.map(tx => `
    <tr class="table-row-hover">
      <td style="font-size:12px;">
        <div style="font-weight:700; color:var(--ink);">${tx.cashTransactionId}</div>
        <div style="color:var(--muted); font-size:11px;">${fmtTime(tx.recordedAt)}</div>
      </td>
      <td style="font-size:12px; font-weight:600;">${escapeHtml(typeLabel(tx.transactionType))}</td>
      <td>${directionBadge(tx.direction)}</td>
      <td style="font-size:12px;">
        <div style="font-weight:600; color:var(--ink);">${escapeHtml(words(tx.category) || "—")}</div>
        ${tx.description ? `<div style="color:var(--muted); font-size:11px;">${escapeHtml(tx.description)}</div>` : ""}
      </td>
      <td style="font-size:12px;">${escapeHtml(tx.paymentMethod === "UPI" ? "UPI" : words(tx.paymentMethod || "CASH"))}</td>
      <td style="text-align:right; font-weight:700; font-size:13px; color:${tx.direction === 'OUT' ? 'var(--danger)' : 'var(--success)'};">
        ${tx.direction === 'OUT' ? '-' : '+'}${fmtInr(tx.amount)}
      </td>
      <td>${statusBadge(tx.status)}</td>
      ${canReverse() ? `
        <td style="text-align:center;">
          ${tx.status !== 'REVERSED' ? `
            <button class="z-btn z-btn-ghost z-btn-xs btn-reverse-tx" data-id="${tx.cashTransactionId}" style="color:var(--danger); font-size:11px; padding:2px 6px;" title="Reverse this transaction">
              Reverse
            </button>
          ` : `<span style="font-size:11px; color:var(--muted);">Reversed</span>`}
        </td>
      ` : ""}
    </tr>
  `).join("");
}

// ─── Event Wiring & API Loading ───────────────────────────────────────────────
export async function wireCashBook(root) {
  if (!root) return;
  _root = root;
  attachEvents(root);
  loadData();
}

function switchTab(newTab) {
  _activeTab = newTab;
  if (!_root) return;
  
  const tabBtns = _root.querySelectorAll("[data-scb-tab]");
  tabBtns.forEach(btn => {
    if (btn.dataset.scbTab === newTab) {
      btn.classList.add("active");
    } else {
      btn.classList.remove("active");
    }
  });

  const tabContent = _root.querySelector("#scb-tab-content");
  if (tabContent) {
    tabContent.innerHTML = renderActiveTab();
    attachTabEvents(_root);
  }
}

async function loadData() {
  _loading = true;
  rerenderTable();

  const cafeId = _selectedCafe || getDefaultCafe();
  const businessDate = _selectedDate || getIstDate();
  const scope = cafeId ? `cafeId=${encodeURIComponent(cafeId)}` : "";
  const list = new URLSearchParams({ cafeId, businessDate, page: String(_page), limit: "50" });
  const results = await Promise.allSettled([
    apiGet(`/cash-transactions?${list}`),
    apiGet(`/bills/register/sessions?${scope}&businessDate=${businessDate}`),
    apiGet(`/bills/register/sessions?${scope}&limit=30`),
    apiGet(`/finance/cash/custody-balances?${scope}`),
    apiGet(`/bills/tickets/open?${scope}`),
  ]);
  const data = results.map((r) => (r.status === "fulfilled" && r.value?.success ? r.value.data : null));
  const [cash, day, history, custody, tickets] = data;

  _transactions = cash?.cashTransactions || [];
  _page = cash?.pagination?.page || 1;
  _totalPages = cash?.pagination?.totalPages || 1;
  _sessions = day?.sessions || [];
  _history = history?.sessions || [];
  _custody = custody;
  _openTickets = tickets ? tickets.count : null;
  const failed = results.slice(0, 2).find((r, i) => !data[i]);
  _loadError = failed ? `The cash book could not be loaded. ${failed.reason?.message || "Try Refresh."}` : "";

  const before = _sessionInfo.sessionId;
  _sessionInfo = describeTill(_sessions.find((s) => s.status === "OPEN") || _sessions[0]);
  if (before !== _sessionInfo.sessionId) {
    _closing = { card: false, signOff: false, note: "" };
    restoreCount();
  }

  _loading = false;
  repaint();
}

/** Redraws the page from what the server last said, unless a form is open on it. */
function repaint() {
  if (!_root || !_root.isConnected || !_root.querySelector("#scb-tab-content")) return;
  if (_root.querySelector("#scb-modal-overlay")) return;
  _root.innerHTML = renderCashBook();
  attachEvents(_root);
}

/** Shows what went wrong, in the server's words. */
function sayError(err, fallback) {
  showToast(err?.message || fallback, "coral");
}

/** Cash put in or taken out. Goes through the open till, so the count matches. */
async function recordMovement({ transactionType, category, amount, paymentMethod = "CASH", description = "" }) {
  const type = TX_TYPES.find((t) => t.value === transactionType);
  if (paymentMethod === "CASH") {
    if (!tillIsOpen()) throw new Error("Open the till first, so this cash is part of the day's count.");
    return apiPost("/bills/register/session/event", {
      registerSessionId: _sessionInfo.sessionId,
      eventType: type?.dir === "OUT" ? "CASH_OUT" : "CASH_IN",
      transactionType,
      category,
      amountPaisa: Math.round(amount * 100),
      reason: description,
    });
  }
  return apiPost("/cash-transactions", {
    cafeId: _selectedCafe || getDefaultCafe(), transactionType, category, amount, paymentMethod, description,
  });
}

function attachEvents(root) {
  if (!root) return;

  // Tab Switcher
  root.querySelectorAll("[data-scb-tab]").forEach(btn => {
    btn.onclick = (e) => {
      e.preventDefault();
      switchTab(btn.dataset.scbTab);
    };
  });

  // Cafe Scope Selector
  const cafeSel = root.querySelector("#scb-cafe-select");
  if (cafeSel) {
    cafeSel.onchange = (e) => {
      _selectedCafe = e.target.value;
      _page = 1;
      _sessionInfo = { ...EMPTY_TILL };
      loadData();
    };
  }

  // Date Selector
  const dateInput = root.querySelector("#scb-date-input");
  if (dateInput) {
    dateInput.onchange = (e) => {
      _selectedDate = e.target.value;
      _page = 1;
      loadData();
    };
  }

  // Refresh Button
  const btnRefresh = root.querySelector("#btn-refresh");
  if (btnRefresh) {
    btnRefresh.onclick = async () => {
      await loadData();
      if (!_loadError) showToast("Cash book refreshed.", "mint");
    };
  }

  // Header Action Triggers
  const btnOpen = root.querySelector("#btn-open-session");
  if (btnOpen) btnOpen.onclick = () => openStartSessionModal();

  const btnQuick = root.querySelector("#btn-quick-entry");
  if (btnQuick) btnQuick.onclick = () => openMovementModal();

  const btnSafe = root.querySelector("#btn-safe-drop");
  if (btnSafe) btnSafe.onclick = () => openSafeDropModal();

  const btnClose = root.querySelector("#btn-close-session");
  if (btnClose) btnClose.onclick = () => openCloseSessionModal();

  const btnExport = root.querySelector("#btn-export-eod");
  if (btnExport) btnExport.onclick = () => openExportModal();

  attachTabEvents(root);
}

function attachTabEvents(root) {
  if (!root) return;

  // Search Filter
  const searchInput = root.querySelector("#tx-search-input");
  if (searchInput) {
    searchInput.oninput = (e) => {
      _searchFilter = e.target.value;
      rerenderTable();
    };
  }

  // Type Filter
  const typeFilter = root.querySelector("#tx-type-filter");
  if (typeFilter) {
    typeFilter.onchange = (e) => {
      _typeFilter = e.target.value;
      rerenderTable();
    };
  }

  // Direction Filter
  const dirFilter = root.querySelector("#tx-dir-filter");
  if (dirFilter) {
    dirFilter.onchange = (e) => {
      _directionFilter = e.target.value;
      rerenderTable();
    };
  }

  // Pagination Prev / Next
  const btnPrev = root.querySelector("#btn-page-prev");
  if (btnPrev) {
    btnPrev.onclick = () => {
      if (_page > 1) { _page--; loadData(); }
    };
  }
  const btnNext = root.querySelector("#btn-page-next");
  if (btnNext) {
    btnNext.onclick = () => {
      if (_page < _totalPages) { _page++; loadData(); }
    };
  }

  // Quick Entry Form Submit
  const qeForm = root.querySelector("#quick-entry-form");
  if (qeForm) {
    qeForm.onsubmit = async (e) => {
      e.preventDefault();
      const type = root.querySelector("#qe-type")?.value;
      const category = root.querySelector("#qe-category")?.value;
      const amount = Number(root.querySelector("#qe-amount")?.value);
      const paymentMethod = root.querySelector("#qe-method")?.value || "CASH";
      const desc = root.querySelector("#qe-desc")?.value || "";

      if (!amount || amount <= 0) {
        showToast("Please enter a valid cash amount.", "coral");
        return;
      }

      const submit = qeForm.querySelector('button[type="submit"]');
      if (submit) submit.disabled = true;
      try {
        await recordMovement({ transactionType: type, category, amount, paymentMethod, description: desc });
        showToast("Cash movement recorded.", "mint");
        await loadData();
      } catch (err) {
        sayError(err, "The movement was not recorded.");
        if (submit) submit.disabled = false;
      }
    };
  }

  // Denomination Counting Inputs
  root.querySelectorAll(".denom-input").forEach(input => {
    input.oninput = (e) => {
      const denom = Number(e.target.dataset.denom);
      const val = Math.max(0, Math.floor(Number(e.target.value) || 0));
      _denomCounts[denom] = val;
      const subtotal = e.target.closest("div")?.querySelector("[data-subtotal]");
      if (subtotal) subtotal.textContent = `= ${fmtInr(val * denom)}`;
      saveCount();
      updateDenomDisplay(root);
    };
  });

  // Reset Counts
  const btnClearDenoms = root.querySelector("#btn-clear-denoms");
  if (btnClearDenoms) {
    btnClearDenoms.onclick = () => {
      DENOMS.forEach(d => _denomCounts[d] = 0);
      forgetCount();
      root.querySelectorAll(".denom-input").forEach(i => i.value = "");
      switchTab("drawer");
    };
  }

  // Go to drawer button from ledger tab
  const btnGotoDrawer = root.querySelector("#btn-goto-drawer");
  if (btnGotoDrawer) {
    btnGotoDrawer.onclick = () => switchTab("drawer");
  }

  const btnReconcile = root.querySelector("#btn-reconcile-confirm");
  if (btnReconcile) btnReconcile.onclick = () => switchTab("eod");

  // Cash Movements tab buttons
  const btnMoveSafe = root.querySelector("#btn-movement-safedrop");
  if (btnMoveSafe) btnMoveSafe.onclick = () => openSafeDropModal();

  const btnMoveBank = root.querySelector("#btn-movement-bankdeposit");
  if (btnMoveBank) btnMoveBank.onclick = () => openBankDepositModal();

  const btnMovePetty = root.querySelector("#btn-movement-petty");
  if (btnMovePetty) btnMovePetty.onclick = () => openMovementModal("PAID_OUT", "PETTY_CASH_EXPENSE");

  const btnMoveTopup = root.querySelector("#btn-movement-topup");
  if (btnMoveTopup) btnMoveTopup.onclick = () => openMovementModal("PAID_IN", "FLOAT_TOPUP");

  // EOD Checklist Actions
  const btnPrintCheck = root.querySelector("#btn-print-checklist");
  if (btnPrintCheck) {
    btnPrintCheck.onclick = () => {
      window.print();
    };
  }

  const cardTick = root.querySelector("#chk-eod-edc");
  if (cardTick) cardTick.onchange = () => { _closing.card = cardTick.checked; };
  const signTick = root.querySelector("#chk-eod-signoff");
  if (signTick) signTick.onchange = () => { _closing.signOff = signTick.checked; };
  const noteBox = root.querySelector("#eod-note");
  if (noteBox) noteBox.oninput = () => { _closing.note = noteBox.value; };

  const btnExecClose = root.querySelector("#btn-execute-eod-close");
  if (btnExecClose) {
    btnExecClose.onclick = async () => {
      const counted = countTotal();
      const note = _closing.note.trim();
      const expected = calculateExpectedCash();
      if (_openTickets) return showToast(`Finish the ${_openTickets} open ${_openTickets === 1 ? "bill" : "bills"} first.`, "coral");
      if (counted <= 0 && expected > 0) return showToast("Count the cash in the drawer first.", "coral");
      if (!_closing.card || !_closing.signOff) return showToast("Tick steps 4 and 5 first.", "coral");
      if (calculateVariance() !== 0 && !note) return showToast("Say why the count does not match.", "coral");
      btnExecClose.disabled = true;
      try {
        const res = await apiPost("/bills/register/session/close", {
          registerSessionId: _sessionInfo.sessionId,
          countedCashPaisa: Math.round(counted * 100),
          closingDeclarationNote: note,
          varianceReason: note,
        });
        const difference = (Number(res?.data?.cashVariancePaisa) || 0) / 100;
        showToast(difference === 0 ? "Till closed. The count matches." : `Till closed with a difference of ${fmtInr(difference)}.`, "mint");
        forgetCount();
        _activeTab = "history";
        await loadData();
      } catch (err) {
        sayError(err, "The till was not closed.");
        btnExecClose.disabled = false;
      }
    };
  }

  // History tab export
  const btnExpHistory = root.querySelector("#btn-export-history");
  if (btnExpHistory) {
    btnExpHistory.onclick = () => {
      const ok = exportDomTable(root, { title: "Past Tills" });
      showToast(ok ? "Past tills exported." : "There is nothing to export yet.", ok ? "mint" : "info");
    };
  }

  // Reverse buttons
  root.querySelectorAll(".btn-reverse-tx").forEach(btn => {
    btn.onclick = (e) => {
      const id = e.currentTarget.dataset.id;
      openReverseModal(id);
    };
  });
}

function updateDenomDisplay(root) {
  const total = countTotal();
  const exp = calculateExpectedCash();
  const v = total - exp;

  const totalEl = root.querySelector("#tab-denom-total");
  if (totalEl) totalEl.textContent = fmtInr(total);

  const drawerCounted = root.querySelector("#drawer-counted");
  if (drawerCounted) drawerCounted.textContent = fmtInr(total);
  const box = root.querySelector("#drawer-variance");
  if (box) {
    const ok = v === 0;
    box.style.background = ok ? "rgba(52,211,153,0.1)" : "rgba(251,113,133,0.1)";
    box.style.borderColor = ok ? "rgba(52,211,153,0.3)" : "rgba(251,113,133,0.3)";
    const [label, amount] = [box.querySelector("[data-variance-label]"), box.querySelector("[data-variance-amount]")];
    if (label) { label.textContent = ok ? "Count matches" : v > 0 ? "Cash over" : "Cash short"; label.style.color = ok ? "var(--success)" : "var(--danger)"; }
    if (amount) { amount.textContent = fmtInr(v); amount.style.color = ok ? "var(--success)" : "var(--danger)"; }
  }

  const kpiCounted = root.querySelector("#kpi-counted");
  if (kpiCounted) kpiCounted.textContent = fmtInr(total);

  const kpiVar = root.querySelector("#kpi-variance-status");
  if (kpiVar) kpiVar.textContent = total === 0 ? "Pending drawer count" : fmtInr(v) + " variance";
}

function rerenderTable() {
  if (!_root) return;
  const tbody = _root.querySelector("#tx-table-body");
  if (tbody) tbody.innerHTML = renderTransactionRows();

  const label = _root.querySelector("#tx-pagination-label");
  if (label) label.textContent = `Page ${_page} of ${_totalPages} · Showing ${_transactions.length} entries`;

  // Re-attach reverse buttons
  _root.querySelectorAll(".btn-reverse-tx").forEach(btn => {
    btn.onclick = (e) => {
      const id = e.currentTarget.dataset.id;
      openReverseModal(id);
    };
  });
}

// ─── Modal Workflows ──────────────────────────────────────────────────────────

/** One small form over the page. onSubmit throws to keep the form open. */
function openFormModal({ title, fields, submitLabel, onSubmit }) {
  const modalRoot = _root?.querySelector("#scb-modal-root");
  if (!modalRoot) return;
  modalRoot.innerHTML = `
    <div id="scb-modal-overlay" role="dialog" aria-modal="true" aria-label="${escapeHtml(title)}" style="position:fixed; inset:0; z-index:9999; display:flex; align-items:center; justify-content:center; padding:16px; background:rgba(0,0,0,0.65);">
      <div class="z-card" style="width:100%; max-width:460px; max-height:90vh; overflow:auto; padding:22px 24px; background:var(--surface); border-radius:var(--radius-lg);">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px;">
          <h3 style="font-size:17px; font-weight:800; margin:0; color:var(--ink);">${escapeHtml(title)}</h3>
          <button class="z-btn z-btn-ghost z-btn-sm" id="modal-close" type="button" aria-label="Close" style="font-size:16px; padding:4px 8px;">✕</button>
        </div>
        <form style="display:flex; flex-direction:column; gap:12px;">
          ${fields.map(({ id, label, html }) => `<div>
            <label for="${id}" style="font-size:12px; font-weight:700; color:var(--muted); display:block; margin-bottom:3px;">${label}</label>
            ${html}
          </div>`).join("")}
          <div style="display:flex; gap:10px; margin-top:8px;">
            <button type="button" class="z-btn z-btn-secondary" id="modal-cancel" style="flex:1;">Cancel</button>
            <button type="submit" class="z-btn z-btn-primary" style="flex:1; font-weight:700;">${submitLabel}</button>
          </div>
        </form>
      </div>
    </div>`;
  const close = () => { modalRoot.innerHTML = ""; };
  modalRoot.querySelector("#modal-close").onclick = close;
  modalRoot.querySelector("#modal-cancel").onclick = close;
  const form = modalRoot.querySelector("form");
  form.querySelector("input:not([readonly]), select")?.focus();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const submit = form.querySelector('button[type="submit"]');
    submit.disabled = true;
    try {
      await onSubmit((id) => (form.querySelector(`#${id}`)?.value || "").trim());
      close();
      await loadData();
    } catch (err) {
      sayError(err, "That was not saved.");
      submit.disabled = false;
    }
  };
}

const textField = (id, label, attrs = "") => ({ id, label, html: `<input id="${id}" class="z-input input-sm" style="width:100%;" ${attrs} />` });
const moneyField = (id, label, placeholder, min = "0.01") => textField(id, label, `type="number" inputmode="decimal" min="${min}" step="0.01" placeholder="${placeholder}" required`);

function openStartSessionModal() {
  const cafeId = _selectedCafe || getDefaultCafe();
  openFormModal({
    title: "Open the till",
    submitLabel: "Open Till",
    fields: [
      textField("modal-register", "Till name", 'type="text" value="TILL-01" maxlength="20" required'),
      moneyField("modal-float", "Cash in the drawer now (₹)", "e.g. 2000", "0"),
    ],
    onSubmit: async (value) => {
      await apiPost("/bills/register/session/open", {
        cafeId,
        registerId: value("modal-register"),
        openingFloatPaisa: Math.round(Number(value("modal-float")) * 100),
      });
      _selectedDate = getIstDate();
      showToast("Till opened.", "mint");
    },
  });
}

function needOpenTill() {
  if (tillIsOpen()) return false;
  showToast("Open the till first.", "coral");
  return true;
}

function openSafeDropModal() {
  if (needOpenTill()) return;
  openFormModal({
    title: "Move cash to the safe",
    submitLabel: "Record Safe Drop",
    fields: [
      moneyField("sd-amount", `Amount (₹), up to ${fmtInr(_sessionInfo.expectedCash)}`, "e.g. 10000"),
      textField("sd-seal", "Bag or seal number", 'type="text" maxlength="60"'),
      textField("sd-witness", "Who checked it", 'type="text" maxlength="60"'),
    ],
    onSubmit: async (value) => {
      const amount = Number(value("sd-amount"));
      await apiPost("/bills/register/session/event", {
        registerSessionId: _sessionInfo.sessionId,
        eventType: "SAFE_DROP",
        amountPaisa: Math.round(amount * 100),
        reason: [value("sd-seal") && `Bag ${value("sd-seal")}`, value("sd-witness") && `checked by ${value("sd-witness")}`].filter(Boolean).join(", ") || "Safe drop",
      });
      showToast(`${fmtInr(amount)} moved to the safe.`, "mint");
    },
  });
}

function openBankDepositModal() {
  const accounts = _custody?.depositAccounts || [];
  if (!accounts.length) {
    showToast("Add the company's bank account under Finance first.", "coral");
    return;
  }
  const requestKey = `cashbook-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const safe = (_custody?.safePaisa || 0) / 100;
  openFormModal({
    title: "Bank deposit",
    submitLabel: "Record Deposit",
    fields: [
      { id: "bd-source", label: "Cash taken from", html: `<select id="bd-source" class="z-input z-select select-sm" style="width:100%;">
        <option value="SAFE">The safe (${fmtInr(safe)})</option>
        ${tillIsOpen() ? `<option value="REGISTER" ${safe <= 0 ? "selected" : ""}>The till (${fmtInr(_sessionInfo.expectedCash)})</option>` : ""}
      </select>` },
      moneyField("bd-amount", "Amount (₹)", "e.g. 25000"),
      { id: "bd-bank", label: "Bank account", html: `<select id="bd-bank" class="z-input z-select select-sm" style="width:100%;" required>${accounts.map((a) => `<option value="${escapeHtml(a.bankAccountId)}">${escapeHtml(a.bankName)} ${escapeHtml(a.maskedAccountNumber || "")}</option>`).join("")}</select>` },
      textField("bd-challan", "Deposit slip number", 'type="text" maxlength="60" required'),
    ],
    onSubmit: async (value) => {
      const amount = Number(value("bd-amount"));
      const source = value("bd-source");
      await apiPost("/finance/cash/bank-deposit", {
        cafeId: _selectedCafe || getDefaultCafe(),
        bankAccountId: value("bd-bank"),
        amountPaisa: Math.round(amount * 100),
        sourceCustody: source,
        registerSessionId: source === "REGISTER" ? _sessionInfo.sessionId : null,
        referenceNumber: value("bd-challan"),
        idempotencyKey: requestKey,
      });
      showToast(`Bank deposit of ${fmtInr(amount)} recorded.`, "mint");
    },
  });
}

function openMovementModal(type, category) {
  if (needOpenTill()) return;
  const direct = Boolean(type);
  const types = TX_TYPES.filter((t) => ["PAID_IN", "PAID_OUT", "CASH_IN", "CASH_OUT"].includes(t.value));
  openFormModal({
    title: direct ? (type === "PAID_IN" ? "Add cash to the till" : "Pay from the till") : "Record cash in or out",
    submitLabel: "Record",
    fields: [
      ...(direct ? [] : [{ id: "mv-type", label: "In or out", html: `<select id="mv-type" class="z-input z-select select-sm" style="width:100%;">${types.map((t) => `<option value="${t.value}">${t.label}</option>`).join("")}</select>` }]),
      moneyField("mv-amount", "Amount (₹)", "0.00"),
      { id: "mv-category", label: "What for", html: `<select id="mv-category" class="z-input z-select select-sm" style="width:100%;">${CATEGORIES.filter((c) => !["OPENING_FLOAT", "SAFE_DROP", "BANK_DEPOSIT"].includes(c)).map((c) => `<option value="${c}" ${c === category ? "selected" : ""}>${words(c)}</option>`).join("")}</select>` },
      textField("mv-note", "Voucher number or note", 'type="text" maxlength="200" required'),
    ],
    onSubmit: async (value) => {
      await recordMovement({
        transactionType: type || value("mv-type"),
        category: value("mv-category"),
        amount: Number(value("mv-amount")),
        description: value("mv-note"),
      });
      showToast("Cash movement recorded.", "mint");
    },
  });
}

function openCloseSessionModal() {
  switchTab("eod");
}

function openExportModal() {
  window.print();
}

function openReverseModal(txId) {
  const modalRoot = _root?.querySelector("#scb-modal-root") || document.getElementById("scb-modal-root");
  if (!modalRoot) return;

  modalRoot.innerHTML = `
    <div id="scb-modal-overlay" style="position:fixed; inset:0; z-index:9999; display:flex; align-items:center; justify-content:center; padding:16px; background:rgba(0,0,0,0.65);">
      <div class="z-card" style="width:100%; max-width:440px; padding:22px 24px; background:var(--surface); border-radius:var(--radius-lg);">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px;">
          <h3 style="font-size:16px; font-weight:800; margin:0; color:var(--danger);">Reverse Cash Transaction</h3>
          <button class="z-btn z-btn-ghost z-btn-sm" id="modal-close" style="font-size:16px; padding:4px 8px;">✕</button>
        </div>

        <p style="font-size:12.5px; color:var(--muted); margin:0 0 12px 0;">
          You are reversing transaction <strong style="color:var(--ink);">${txId}</strong>. The entry stays in the book, marked as reversed.
        </p>

        <form id="reverse-form" style="display:flex; flex-direction:column; gap:12px;">
          <div>
            <label style="font-size:12px; font-weight:700; color:var(--muted); display:block; margin-bottom:3px;">Reversal Reason (Mandatory)</label>
            <textarea id="rev-reason" class="z-input z-textarea input-sm" placeholder="State reason for reversal (e.g. erroneous entry, duplicate bill)" required style="width:100%; min-height:70px;"></textarea>
          </div>

          <div style="display:flex; gap:10px; margin-top:6px;">
            <button type="button" class="z-btn z-btn-secondary" id="modal-cancel" style="flex:1;">Cancel</button>
            <button type="submit" class="z-btn z-btn-danger" style="flex:1; font-weight:700;">Confirm Reversal</button>
          </div>
        </form>
      </div>
    </div>
  `;

  const close = () => { modalRoot.innerHTML = ""; };
  const btnClose = modalRoot.querySelector("#modal-close");
  if (btnClose) btnClose.onclick = close;
  const btnCancel = modalRoot.querySelector("#modal-cancel");
  if (btnCancel) btnCancel.onclick = close;

  const form = modalRoot.querySelector("#reverse-form");
  if (form) {
    form.onsubmit = async (e) => {
      e.preventDefault();
      const reason = modalRoot.querySelector("#rev-reason")?.value;
      if (!reason || !reason.trim()) {
        showToast("Reversal reason is mandatory.", "coral");
        return;
      }
      const submitBtn = form.querySelector('button[type="submit"]');
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = "Reversing...";
      }
      try {
        const res = await apiPost(`/cash-transactions/${txId}/reverse`, { reason: reason.trim() });
        if (res?.success) {
          showToast("Transaction reversed successfully.", "mint");
          close();
          await loadData();
        } else {
          showToast(res?.error?.message || "Reversal failed.", "coral");
          if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.textContent = "Confirm Reversal";
          }
        }
      } catch (err) {
        showToast("Error: " + (err.message || "Reversal failed"), "coral");
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = "Confirm Reversal";
        }
      }
    };
  }
}
