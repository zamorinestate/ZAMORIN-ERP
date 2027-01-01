// =============================================================================
// PAGE: Finance & Accounts — SCR-010 Consolidated 12-Workspace Financial Hub
// General Ledger • Sales Audit • AP • AR • Cash & Bank • Tax • Budgets • Close • Statements • Integrity
// =============================================================================
import { askText } from "../../utils/dialogs.js";
import { exportGrid } from "../../utils/exportFile.js";
import { apiGet, apiPost } from "../../apiClient.js";
import { state } from "../../state.js";
import { showToast, openModal, closeModal } from "../../components.js";
import { ROLES } from "../../navigation.js";
import { navigate } from "../../router.js";
import { EXPENSE_CATEGORIES } from "./expenses.js";

let activeTab = "overview";
let liveFinanceData = null;
let cachedCafes = [];

async function loadCafesList() {
  if (cachedCafes.length) return cachedCafes;
  try {
    const res = await apiGet("/cafes");
    cachedCafes = res?.data?.cafes || res?.cafes || (Array.isArray(res?.data) ? res.data : []) || [];
  } catch (err) {
    cachedCafes = [];
  }
  return cachedCafes;
}

function renderLoadError(wrap, err) {
  const msg = String(err?.message || "Request failed.").replace(/[<>&]/g, "");
  wrap.innerHTML = `<div class="z-card" style="padding:18px;" role="alert"><strong>This data could not be loaded.</strong><p style="margin:6px 0 0;color:var(--muted);">${msg} Nothing is shown rather than showing wrong figures. Refresh to try again.</p></div>`;
}
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const rupees = (value) => Math.round(Number(value || 0) * 100);
const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
const amountOr = (paisa, text) => (paisa === null || paisa === undefined ? text : fmtInr(paisa));
const emptyRow = (columns, text) => `<tr><td colspan="${columns}" style="padding:22px; text-align:center; color:var(--muted);">${text}</td></tr>`;

/** January 2027 is FY2026-P10: the Indian financial year starts in April. */
function periodIdFor(date) {
  const [year, month] = date.split("-").map(Number);
  return month >= 4 ? `FY${year}-P${String(month - 3).padStart(2, "0")}` : `FY${year - 1}-P${String(month + 9).padStart(2, "0")}`;
}

const userIsMaster = () => String(state.user?.role || "").toLowerCase() === ROLES.MASTER;

/** Re-draws the tab that is open, after something was saved. */
function refreshTab(wrap, render) {
  render(wrap.querySelector("#fin-submodule-inner-content") || wrap);
}

function fmtInr(paisa) {
  if (paisa === null || paisa === undefined) return "₹0.00";
  const r = (Number(paisa) / 100).toFixed(2);
  const parts = r.split(".");
  let intPart = parts[0];
  const decPart = parts[1];
  const isNegative = intPart.startsWith("-");
  if (isNegative) intPart = intPart.slice(1);

  let lastThree = intPart.substring(intPart.length - 3);
  const otherNumbers = intPart.substring(0, intPart.length - 3);
  if (otherNumbers !== "") {
    lastThree = "," + lastThree;
  }
  const formatted = otherNumbers.replace(/\B(?=(\d{2})+(?!\d))/g, ",") + lastThree;
  return (isNegative ? "-₹" : "₹") + formatted + (decPart ? "." + decPart : "");
}

function fmtDate(d) {
  if (!d) return "—";
  return new Date(d).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
}

export function setFinanceActiveTab(tab) {
  const norm = (tab || "overview").toLowerCase();
  const aliasMap = {
    "gl": "gl-journals",
    "journals": "gl-journals",
    "ap": "ap-payments",
    "ar": "ar-collections",
    "tax": "tax-review",
    "close": "period-close",
    "audit": "integrity",
    "sales": "sales-audit",
    "bank": "cash-bank",
    "statement": "statements",
  };
  activeTab = aliasMap[norm] || norm || "overview";
}

export function renderFinance(subroute) {
  if (subroute !== undefined) {
    setFinanceActiveTab(subroute);
  }
  const isPrimaryMaster = Boolean(state.user?.isPrimaryMaster);
  const isOwner = state.user?.role === "OWNER" || state.role === ROLES.OWNER;

  // If on child subroute, render dedicated child shell directly
  if (activeTab && activeTab !== "overview") {
    return `
      <div class="page-enter finance-page" style="padding-bottom: 60px;">
        <div id="fin-workspace-wrap">
          <div style="display:flex; justify-content:center; padding:40px;">
            <div class="spinner"></div>
          </div>
        </div>
      </div>
    `;
  }

  return `
    <div class="page-enter finance-page" style="padding-bottom: 60px;">
      <!-- Top Title Header -->
      <div class="page-header" style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom: 24px; flex-wrap:wrap; gap:16px;">
        <div>
          <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
            <h1 class="page-title" style="font-size:26px; font-weight:700; color:var(--ink); margin:0;">Finance &amp; Accounts</h1>
            <span class="z-badge" style="background:rgba(180,83,9,0.12); color:#b45309; font-weight:600; font-size:12px; padding:4px 10px; border-radius:12px;">SCR-010 FIN</span>
            ${
              isPrimaryMaster
                ? '<span class="z-badge" style="background:rgba(201,154,92,0.2); color:#c99a5c; font-weight:800; font-size:11px; padding:4px 8px; border-radius:12px;">PRIMARY MASTER</span>'
                : isOwner
                ? '<span class="z-badge z-badge-accent" style="font-size:11px; padding:4px 8px; font-weight:700; border-radius:12px;">OWNER GOVERNANCE</span>'
                : '<span class="z-badge z-badge-neutral" style="font-size:11px; padding:4px 8px; font-weight:700; border-radius:12px;">FINANCIAL OPERATIONS</span>'
            }
          </div>
          <p class="page-subtitle" style="font-size:14px; color:var(--muted); margin:4px 0 0;">General ledger, sales audit, accounts payable, receivables, bank reconciliation, GST review, and certified financial statements.</p>
        </div>
        <div style="display:flex; gap:10px; align-items:center; flex-wrap:wrap;">
          <button id="btn-refresh-finance" class="z-btn z-btn-secondary" style="display:flex; align-items:center; gap:6px; font-weight:600;">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M23 4v6h-6M1 20v-6h6"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>
            Sync Ledgers
          </button>
        </div>
      </div>

      <!-- Main Workspace Container -->
      <div id="fin-workspace-wrap">
        <div style="display:flex; justify-content:center; padding:40px;">
          <div class="spinner"></div>
        </div>
      </div>
    </div>
  `;
}

export async function wireFinance(root, subroute) {
  if (subroute !== undefined) {
    activeTab = subroute || "overview";
  }
  const workspaceWrap = root.querySelector("#fin-workspace-wrap");
  const refreshBtn = root.querySelector("#btn-refresh-finance");

  if (refreshBtn) {
    refreshBtn.addEventListener("click", async () => {
      if (activeTab === "overview") await loadFinanceOverview(workspaceWrap);
      else renderCurrentWorkspace(workspaceWrap);
    });
  }

  renderCurrentWorkspace(workspaceWrap);
  if (activeTab === "overview") {
    loadFinanceOverview(workspaceWrap);
  }
}

// ── Default Authoritative Datasets ──────────────────────────────────────────
const DEFAULT_FINANCE_DATA = {
  kpis: {
    revenueMtdPaisa: 0,
    expensesMtdPaisa: 0,
    grossProfitMtdPaisa: 0,
    netOperatingResultMtdPaisa: 0,
    totalBankBalancePaisa: 0,
    payablesOutstandingPaisa: 0,
    dueThisWeekPaisa: 0,
  },
  controlStrip: {
    payablesDueCount: 0,
    salesAuditExceptionsCount: 0,
    marketplaceExceptionsCount: 0,
    journalsPendingCount: 0,
    gstReviewCount: 0,
  },
  cafeBreakdown: [],
};

let DEFAULT_STORE_DAYS = [];
let DEFAULT_JOURNALS = [];
let DEFAULT_AP_INVOICES = [];
let DEFAULT_RECEIVABLES = [];
let DEFAULT_MARKETPLACE_SETTLEMENTS = [];
let DEFAULT_BANK_ACCOUNTS = [];
let DEFAULT_BUDGETS = [];

let DEFAULT_INTEGRITY_DATA = {
  status: "HEALTHY",
  checksEvaluated: 0,
  issuesFound: 0,
  issues: [],
};

async function loadFinanceOverview(wrap) {
  try {
    const res = await apiGet("/finance/overview");
    if (res && res.kpis) {
      liveFinanceData = res;
    } else {
      liveFinanceData = DEFAULT_FINANCE_DATA;
    }
    renderCurrentWorkspace(wrap);
  } catch (err) {
    return renderLoadError(wrap, err);
  }
}

function renderCurrentWorkspace(wrap) {
  if (!wrap) return;

  if (activeTab === "overview") {
    renderOverviewTab(wrap);
    return;
  }

  const isPrimaryMaster = Boolean(state.user?.isPrimaryMaster);

  const submodules = {
    "sales-audit": {
      title: "Sales Audit & Revenue",
      icon: "🧾",
      desc: "Real-time POS finalized checks, tax outputs, discounts, voids and net retained revenue.",
      actionsHtml: `<button class="z-btn z-btn-sm z-btn-secondary" id="btn-child-sync-sales" type="button">Refresh</button>`
    },
    "gl-journals": {
      title: "General Ledger & Journals",
      icon: "📜",
      desc: "Double-entry Chart of Accounts, manual journal entries and debit/credit ledger balance.",
      actionsHtml: `<button class="z-btn z-btn-sm z-btn-primary" id="btn-child-new-journal" type="button">+ New Journal Entry</button>`
    },
    "ap-payments": {
      title: "Accounts Payable",
      icon: "💸",
      desc: "Vendor invoices, GRN 3-way matching, payment scheduling and aged payables.",
      actionsHtml: `<button class="z-btn z-btn-sm z-btn-primary" id="btn-child-new-ap-bill" type="button">+ Record AP Bill</button>`
    },
    "ar-collections": {
      title: "Accounts Receivable",
      icon: "📥",
      desc: "B2B catering invoices, corporate accounts, receivables aging and credit notes.",
      actionsHtml: `<button class="z-btn z-btn-sm z-btn-primary" id="btn-child-new-ar-inv" type="button">+ Record AR Collection</button>`
    },
    "marketplaces": {
      title: "Marketplace Settlements",
      icon: "🛵",
      desc: "Swiggy and Zomato order settlements, commission deduction audits and bank payouts.",
      actionsHtml: `<button class="z-btn z-btn-sm z-btn-secondary" id="btn-child-fetch-settlements" type="button">+ Enter Payout Statement</button>`
    },
    "cash-bank": {
      title: "Cash & Bank Reconciled",
      icon: "🏦",
      desc: "Physical cash drawer balancing, bank statement feeds and automated reconciliation.",
      actionsHtml: `<button class="z-btn z-btn-sm z-btn-primary" id="btn-child-new-bank-acct" type="button">+ Add Bank Account</button>`
    },
    "budgets": {
      title: "Budgets & Forecasts",
      icon: "📊",
      desc: "Departmental budget allocations, burn rates, variance analysis and CAPEX controls.",
      actionsHtml: `<button class="z-btn z-btn-sm z-btn-primary" id="btn-child-new-budget" type="button">+ Allocate Budget</button>`
    },
    "tax-review": {
      title: "Tax Review (GST/TDS)",
      icon: "🏛️",
      desc: "5% Composite GST, CGST/SGST ledger, GSTR-3B audit and TDS deduction summaries.",
      actionsHtml: ""
    },
    "period-close": {
      title: "Period Close Workflow",
      icon: "🔒",
      desc: "Month-end closing checklist, depreciation runs, revenue cut-off and period locks.",
      actionsHtml: ""
    },
    "statements": {
      title: "Financial Statements",
      icon: "📑",
      desc: "Profit and loss, and balance sheet, from the records in the app.",
      actionsHtml: `<button class="z-btn z-btn-sm z-btn-secondary" id="btn-child-export-stmts" type="button">Export Statements (XLSX)</button>`
    },
    "integrity": {
      title: "Finance Integrity Audit",
      icon: "🛡️",
      desc: "Ledger balance invariance, negative cash checks and financial sanity audits.",
      actionsHtml: `<button class="z-btn z-btn-sm z-btn-secondary" id="btn-child-run-fin-audit" type="button">Run Audit Verification</button>`
    },
  };

  const cur = submodules[activeTab] || { title: "Submodule", icon: "📁", desc: "", actionsHtml: "" };

  wrap.innerHTML = `
    <div style="display:flex; flex-direction:column; gap:16px;">
      <div class="z-card" style="padding:14px 18px;background:var(--surface);border:1px solid var(--line);border-radius:var(--radius-md, 10px);">
        <div style="display:flex; justify-content:space-between; align-items:flex-start; flex-wrap:wrap; gap:12px;">
          <div>
            <div style="display:flex; align-items:center; gap:8px; margin-bottom:4px; font-size:12.5px; color:var(--muted);">
              <button id="fin-back-to-hub-btn" data-back-to-hub="true" data-finance-back-to-hub="true" class="btn-back-nav" type="button">
                <span class="back-icon">←</span>
                <span>Finance &amp; Accounts</span>
              </button>
              <span>/</span>
              <span style="color:var(--ink); font-weight:600;">${cur.title}</span>
            </div>
            <h1 style="font-size:22px; font-weight:800; color:var(--ink); margin:0; display:flex; align-items:center; gap:8px;">
              <span>${cur.icon}</span> <span>${cur.title}</span>
            </h1>
            <p style="font-size:12.5px; color:var(--muted); margin:4px 0 0 0;">${cur.desc}</p>
          </div>
          ${cur.actionsHtml ? `<div style="display:flex; gap:8px; align-items:center;">${cur.actionsHtml}</div>` : ''}
        </div>
      </div>
      <div id="fin-submodule-inner-content"></div>
    </div>
  `;

  wrap.querySelector("#fin-back-to-hub-btn")?.addEventListener("click", () => {
    navigate("finance");
  });

  // Wire Top-Right Header Actions
  wrap.querySelector("#btn-child-sync-sales")?.addEventListener("click", () => refreshTab(wrap, renderSalesAuditTab));

  wrap.querySelector("#btn-child-new-journal")?.addEventListener("click", () => {
    openNewJournalModal(wrap);
  });

  wrap.querySelector("#btn-child-new-ap-bill")?.addEventListener("click", () => {
    openNewAPBillModal(wrap);
  });

  wrap.querySelector("#btn-child-new-ar-inv")?.addEventListener("click", () => {
    openNewARCollectionModal(wrap);
  });

  wrap.querySelector("#btn-child-fetch-settlements")?.addEventListener("click", () => openPayoutModal(wrap));

  wrap.querySelector("#btn-child-new-bank-acct")?.addEventListener("click", () => {
    openAddBankAccountModal(wrap);
  });

  wrap.querySelector("#btn-child-new-budget")?.addEventListener("click", () => {
    openAllocateBudgetModal(wrap);
  });

  wrap.querySelector("#btn-child-export-stmts")?.addEventListener("click", exportStatements);

  wrap.querySelector("#btn-child-run-fin-audit")?.addEventListener("click", () => refreshTab(wrap, renderIntegrityTab));

  const inner = wrap.querySelector("#fin-submodule-inner-content");
  switch (activeTab) {
    case "sales-audit": renderSalesAuditTab(inner); break;
    case "gl-journals": renderJournalsTab(inner); break;
    case "ap-payments": renderAPTab(inner); break;
    case "ar-collections": renderARTab(inner); break;
    case "marketplaces": renderMarketplacesTab(inner); break;
    case "cash-bank": renderCashBankTab(inner); break;
    case "budgets": renderBudgetsTab(inner); break;
    case "tax-review": renderTaxTab(inner); break;
    case "period-close": renderPeriodCloseTab(inner); break;
    case "statements": renderStatementsTab(inner); break;
    case "integrity": renderIntegrityTab(inner); break;
    default: renderOverviewTab(inner);
  }
}

// ── 1. Overview & Command Centre ─────────────────────────────────────────────
function renderOverviewTab(wrap) {
  const kpis = liveFinanceData?.kpis || DEFAULT_FINANCE_DATA.kpis;
  const cs = liveFinanceData?.controlStrip || DEFAULT_FINANCE_DATA.controlStrip;
  const cafes = liveFinanceData?.cafeBreakdown || DEFAULT_FINANCE_DATA.cafeBreakdown;
  const isCafeAdmin = state.user?.role === "CAFE_ADMIN" || state.role === ROLES.CAFE_ADMIN;

  const finTiles = [
    { id: "sales-audit", icon: "🧾", title: "Sales Audit & Revenue", subtitle: "Gross-to-net sales bridge & check audit", badge: "Live Sales", badgeType: "accent" },
    ...(!isCafeAdmin ? [
      { id: "gl-journals", icon: "📜", title: "General Ledger & Journals", subtitle: "Chart of Accounts & manual postings", badge: "Double-Entry", badgeType: "success" },
    ] : []),
    { id: "ap-payments", icon: "💸", title: "Accounts Payable", subtitle: "Vendor bills, scheduled runs & payment aging", badge: "AP Ledger", badgeType: "" },
    { id: "ar-collections", icon: "📥", title: "Accounts Receivable", subtitle: "B2B client invoices, aging & credit notes", badge: "AR Ledger", badgeType: "" },
    { id: "marketplaces", icon: "🛵", title: "Marketplace Settlements", subtitle: "Swiggy & Zomato commissions & payouts", badge: "Aggregators", badgeType: "" },
    ...(!isCafeAdmin ? [
      { id: "cash-bank", icon: "🏦", title: "Cash & Bank Reconciled", subtitle: "Bank statement feeds & drawer balancing", badge: "", badgeType: "" },
    ] : []),
    { id: "budgets", icon: "📊", title: "Budgets & Forecasts", subtitle: "Monthly budget caps & OpEx variance analysis", badge: "", badgeType: "" },
    ...(!isCafeAdmin ? [
      { id: "tax-review", icon: "🏛️", title: "Tax Review (GST/TDS)", subtitle: "5% Composite GST output & GSTR filings", badge: "5% GST", badgeType: "success" },
      { id: "period-close", icon: "🔒", title: "Period Close Workflow", subtitle: "Monthly checklist, cut-offs & ledger locks", badge: "", badgeType: "" },
      { id: "statements", icon: "📑", title: "Financial Statements", subtitle: "P&L Statement, Balance Sheet & Cash Flow", badge: "", badgeType: "" },
      { id: "integrity", icon: "🛡️", title: "Finance Integrity Audit", subtitle: "Ledger invariance & balanced trial check", badge: "", badgeType: "" },
    ] : []),
  ];

  wrap.innerHTML = `
    <div style="display:flex; flex-direction:column; gap:24px;">
      <!-- Control Centre Button Hub Section -->
      <div class="module-hub-section">
        <h3 class="module-hub-section-title">Financial Control &amp; Ledger Workspaces</h3>
        <div class="module-tile-grid">
          ${finTiles.map((t) => `
            <button class="module-hub-tile" data-fin-hub-tile="${t.id}" type="button">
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

      <!-- Top KPI Grid -->
      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(200px, 1fr)); gap:14px;">
        <div class="z-kpi-card z-card" style="padding:16px;">
          <div class="kpi-label" style="font-size:11.5px; color:var(--muted); font-weight:600; text-transform:uppercase;">Revenue (MTD)</div>
          <div class="kpi-value" style="font-size:22px; font-weight:800; color:var(--color-accent-mint-bright); margin:4px 0;">${fmtInr(kpis.revenueMtdPaisa)}</div>
          <div style="font-size:12px; color:var(--muted);">Paid bills, after refunds</div>
        </div>
        <div class="z-kpi-card z-card" style="padding:16px;">
          <div class="kpi-label" style="font-size:11.5px; color:var(--muted); font-weight:600; text-transform:uppercase;">Operating Expenses</div>
          <div class="kpi-value" style="font-size:22px; font-weight:800; color:var(--ink); margin:4px 0;">${fmtInr(kpis.expensesMtdPaisa)}</div>
          <div style="font-size:12px; color:var(--muted);">Approved expenses</div>
        </div>
        <div class="z-kpi-card z-card" style="padding:16px;">
          <div class="kpi-label" style="font-size:11.5px; color:var(--muted); font-weight:600; text-transform:uppercase;">Gross Profit (MTD)</div>
          <div class="kpi-value" style="font-size:22px; font-weight:800; color:var(--color-accent-mint-bright); margin:4px 0;">${amountOr(kpis.grossProfitMtdPaisa, "Not known")}</div>
          <div style="font-size:12px; color:var(--muted);">${kpis.grossProfitMtdPaisa === null ? "Needs recipe costs" : "Sales less cost of goods"}</div>
        </div>
        <div class="z-kpi-card z-card" style="padding:16px;">
          <div class="kpi-label" style="font-size:11.5px; color:var(--muted); font-weight:600; text-transform:uppercase;">Net Operating Result</div>
          <div class="kpi-value" style="font-size:22px; font-weight:800; color:var(--color-accent-gold-bright); margin:4px 0;">${fmtInr(kpis.netOperatingResultMtdPaisa)}</div>
          <div style="font-size:12px; color:var(--muted);">Net Earnings</div>
        </div>
        <div class="z-kpi-card z-card" style="padding:16px;">
          <div class="kpi-label" style="font-size:11.5px; color:var(--muted); font-weight:600; text-transform:uppercase;">Cash &amp; Bank Available</div>
          <div class="kpi-value" style="font-size:22px; font-weight:800; color:var(--ink); margin:4px 0;">${fmtInr(kpis.totalBankBalancePaisa)}</div>
          <div style="font-size:12px; color:var(--muted);">Book Liquidity</div>
        </div>
        <div class="z-kpi-card z-card" style="padding:16px;">
          <div class="kpi-label" style="font-size:11.5px; color:var(--muted); font-weight:600; text-transform:uppercase;">Payables Outstanding</div>
          <div class="kpi-value" style="font-size:22px; font-weight:800; color:var(--danger); margin:4px 0;">${fmtInr(kpis.payablesOutstandingPaisa)}</div>
          <div style="font-size:12px; color:var(--muted);">Due this week: ${fmtInr(kpis.dueThisWeekPaisa)}</div>
        </div>
      </div>

      <!-- Secondary Actionable Control Strip & Exception Queue -->
      <div class="z-card" style="padding:18px 20px; border-radius:var(--radius-lg, 12px); border:1px solid var(--line); background:var(--surface); box-shadow:var(--shadow-xs);">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px; flex-wrap:wrap; gap:10px;">
          <div style="display:flex; align-items:center; gap:10px;">
            <div style="width:30px; height:30px; border-radius:8px; background:rgba(217,119,6,0.14); color:var(--color-accent-gold-bright, #f59e0b); display:flex; align-items:center; justify-content:center; font-size:15px; font-weight:700;">
              ⚡
            </div>
            <div>
              <div style="font-size:13.5px; font-weight:700; color:var(--ink); letter-spacing:0.2px;">Financial Control Strip &amp; Exception Queue</div>
              <div style="font-size:11.5px; color:var(--muted); margin-top:1px;">Active exceptions, settlement bottlenecks &amp; compliance flags requiring action</div>
            </div>
          </div>
        </div>

        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(180px, 1fr)); gap:10px;">
          <button class="fin-action-pill ${cs.payablesDueCount > 0 ? "is-pending" : "is-clear"}" data-fin-action-tab="ap-payments" type="button" style="width:100%; text-align:left;">
            <div style="display:flex; justify-content:space-between; align-items:center; width:100%; margin-bottom:4px;">
              <span style="font-size:14px;">💸</span>
              <span class="z-badge ${cs.payablesDueCount > 0 ? "z-badge-danger" : "z-badge-success"}" style="font-size:10.5px; font-weight:700;">${cs.payablesDueCount} DUE</span>
            </div>
            <div style="font-size:12.5px; font-weight:700; color:var(--ink);">Payables Run</div>
            <div style="font-size:11px; color:var(--muted); margin-top:2px;">Scheduled vendor invoices</div>
          </button>

          <button class="fin-action-pill ${cs.salesAuditExceptionsCount > 0 ? "is-pending" : "is-clear"}" data-fin-action-tab="sales-audit" type="button" style="width:100%; text-align:left;">
            <div style="display:flex; justify-content:space-between; align-items:center; width:100%; margin-bottom:4px;">
              <span style="font-size:14px;">🧾</span>
              <span class="z-badge ${cs.salesAuditExceptionsCount > 0 ? "z-badge-warning" : "z-badge-success"}" style="font-size:10.5px; font-weight:700;">${cs.salesAuditExceptionsCount} FLAG</span>
            </div>
            <div style="font-size:12.5px; font-weight:700; color:var(--ink);">Sales Audit</div>
            <div style="font-size:11px; color:var(--muted); margin-top:2px;">Till cash variance review</div>
          </button>

          <button class="fin-action-pill ${cs.marketplaceExceptionsCount > 0 ? "is-pending" : "is-clear"}" data-fin-action-tab="marketplaces" type="button" style="width:100%; text-align:left;">
            <div style="display:flex; justify-content:space-between; align-items:center; width:100%; margin-bottom:4px;">
              <span style="font-size:14px;">🛵</span>
              <span class="z-badge ${cs.marketplaceExceptionsCount > 0 ? "z-badge-warning" : "z-badge-success"}" style="font-size:10.5px; font-weight:700;">${cs.marketplaceExceptionsCount} BATCHES</span>
            </div>
            <div style="font-size:12.5px; font-weight:700; color:var(--ink);">Marketplace Payouts</div>
            <div style="font-size:11px; color:var(--muted); margin-top:2px;">Swiggy / Zomato deductions</div>
          </button>

          <button class="fin-action-pill ${cs.journalsPendingCount > 0 ? "is-pending" : "is-clear"}" data-fin-action-tab="gl-journals" type="button" style="width:100%; text-align:left;">
            <div style="display:flex; justify-content:space-between; align-items:center; width:100%; margin-bottom:4px;">
              <span style="font-size:14px;">📜</span>
              <span class="z-badge ${cs.journalsPendingCount > 0 ? "z-badge-accent" : "z-badge-success"}" style="font-size:10.5px; font-weight:700;">${cs.journalsPendingCount} DRAFTS</span>
            </div>
            <div style="font-size:12.5px; font-weight:700; color:var(--ink);">Journal Postings</div>
            <div style="font-size:11px; color:var(--muted); margin-top:2px;">Maker-Checker approval</div>
          </button>

          <button class="fin-action-pill ${cs.gstReviewCount > 0 ? "is-pending" : "is-clear"}" data-fin-action-tab="tax-review" type="button" style="width:100%; text-align:left;">
            <div style="display:flex; justify-content:space-between; align-items:center; width:100%; margin-bottom:4px;">
              <span style="font-size:14px;">🏛️</span>
              
            </div>
            <div style="font-size:12.5px; font-weight:700; color:var(--ink);">Tax Review</div>
            <div style="font-size:11px; color:var(--muted); margin-top:2px;">5% GST filing schedule</div>
          </button>

          <button class="fin-action-pill ${cs.closeBlockersCount > 0 ? "is-pending" : "is-clear"}" data-fin-action-tab="period-close" type="button" style="width:100%; text-align:left;">
            <div style="display:flex; justify-content:space-between; align-items:center; width:100%; margin-bottom:4px;">
              <span style="font-size:14px;">🔒</span>
              <span class="z-badge ${cs.closeBlockersCount > 0 ? "z-badge-warning" : "z-badge-success"}" style="font-size:10.5px; font-weight:700;">${cs.closeBlockersCount || 0} OPEN TILLS</span>
            </div>
            <div style="font-size:12.5px; font-weight:700; color:var(--ink);">Period Close</div>
            <div style="font-size:11px; color:var(--muted); margin-top:2px;">Month-end checklist</div>
          </button>
        </div>
      </div>

      <!-- Café Performance Summary Grid -->
      <div>
        <h3 style="font-size:16px; font-weight:700; color:var(--ink); margin:0 0 12px;">Café Operating Financial Performance</h3>
        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(320px, 1fr)); gap:16px;">
          ${cafes.map((c) => `
            <div class="z-card" style="padding:18px;">
              <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:12px;">
                <div>
                  <h4 style="font-size:15px; font-weight:700; margin:0; color:var(--ink);">${c.name}</h4>
                  <span style="font-size:12px; color:var(--muted);">${c.cafeId}</span>
                </div>
                <span class="z-badge z-badge-success">${c.settlementStatus}</span>
              </div>
              <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px; font-size:13px;">
                <div>
                  <span style="color:var(--muted);">Revenue MTD:</span>
                  <div style="font-weight:700; color:var(--ink);">${fmtInr(c.revenueMtdPaisa)}</div>
                </div>
                <div>
                  <span style="color:var(--muted);">Operating Cost:</span>
                  <div style="font-weight:700; color:var(--danger);">${fmtInr(c.expensesMtdPaisa)}</div>
                </div>
                <div>
                  <span style="color:var(--muted);">Gross Margin:</span>
                  <div style="font-weight:700; color:var(--color-accent-mint-bright);">${amountOr(c.grossProfitPaisa, "Not known")}</div>
                </div>
                <div>
                  <span style="color:var(--muted);">AP Payables:</span>
                  <div style="font-weight:700; color:var(--ink);">${fmtInr(c.payablesPaisa)}</div>
                </div>
              </div>
            </div>
          `).join("")}
        </div>
      </div>
    </div>
  `;

  // Wire Finance Hub Tiles
  wrap.querySelectorAll("[data-fin-hub-tile]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tileId = btn.dataset.finHubTile;
      navigate("finance/" + tileId);
    });
  });

  // Wire Control Strip action buttons
  wrap.querySelectorAll("[data-fin-action-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetTab = btn.dataset.finActionTab;
      navigate("finance/" + targetTab);
    });
  });
}

// ── 2. Sales Audit & Revenue Assurance ───────────────────────────────────────
async function renderSalesAuditTab(wrap) {
  let storeDays = DEFAULT_STORE_DAYS;
  try {
    const res = await apiGet("/finance/sales-audit");
    if (res && res.storeDays && res.storeDays.length > 0) {
      storeDays = res.storeDays;
    }
  } catch (err) {
    return renderLoadError(wrap, err);
  }

  wrap.innerHTML = `
    <div class="z-card" style="padding:20px;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; flex-wrap:wrap; gap:12px;">
        <div>
          <h3 style="font-size:16px; font-weight:700; margin:0; color:var(--ink);">Store Day Sales Audit &amp; Revenue Assurance</h3>
          <p style="font-size:13px; color:var(--muted); margin:2px 0 0;">Daily POS event certification, tender reconciliation, and cash over/short registry.</p>
        </div>
      </div>

      <div style="overflow-x:auto;">
        <table class="z-data-table" style="width:100%; border-collapse:collapse; font-size:13px;">
          <thead>
            <tr style="text-align:left; border-bottom:1px solid var(--border-color);">
              <th style="padding:10px;">Store Day ID</th>
              <th style="padding:10px;">Date &amp; Café</th>
              <th style="padding:10px;">POS / Finance Events</th>
              <th style="padding:10px;">Gross Sales</th>
              <th style="padding:10px;">Net Sales</th>
              <th style="padding:10px;">Cash Variance</th>
              <th style="padding:10px;">Audit Status</th>
              <th style="padding:10px; text-align:right;">Actions</th>
            </tr>
          </thead>
          <tbody>
            ${storeDays.map((s) => `
              <tr style="border-bottom:1px solid rgba(255,255,255,0.05);">
                <td style="padding:10px; font-weight:700; font-family:monospace;">${s.storeDayId}</td>
                <td style="padding:10px;">${s.businessDate} (${s.cafeId})</td>
                <td style="padding:10px;">${s.posEventCount} / ${s.financeEventCount}</td>
                <td style="padding:10px;">${fmtInr(s.grossSalesPaisa)}</td>
                <td style="padding:10px; font-weight:700; color:var(--color-accent-mint-bright);">${fmtInr(s.netSalesPaisa)}</td>
                <td style="padding:10px; font-weight:700; color:${s.cashVariancePaisa === 0 ? "var(--ink)" : "var(--danger)"};">${fmtInr(s.cashVariancePaisa)}</td>
                <td style="padding:10px;"><span class="z-badge ${s.status === "FINANCE_CLEARED" ? "z-badge-success" : s.status === "AUDIT_REQUIRED" ? "z-badge-danger" : "z-badge-warning"}">${s.status}</span></td>
                <td style="padding:10px; text-align:right;">
                  ${s.status !== "FINANCE_CLEARED" ? `
                    <button class="z-btn z-btn-sm z-btn-primary btn-clear-store-day" data-id="${s.storeDayId}">Clear Day</button>
                  ` : `<span style="font-size:11.5px; color:var(--muted);">Cleared by ${s.clearedBy || 'Finance'}</span>`}
                </td>
              </tr>
            `).join("")}
          </tbody>
        </table>
      </div>
    </div>
  `;

  wrap.querySelectorAll(".btn-clear-store-day").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const storeDayId = btn.dataset.id;
      const target = storeDays.find(d => d.storeDayId === storeDayId);
      try {
        await apiPost(`/finance/sales-audit/store-days/${storeDayId}/clear`, {});
      } catch (err) { showToast(err?.message || "The server did not accept this. Nothing was changed.", "error"); return; }
      showToast(`Store Day ${storeDayId} cleared and verified by Finance.`, "success");
      renderSalesAuditTab(wrap);
    });
  });
}

// ── 3. General Ledger & Journals ─────────────────────────────────────────────
async function renderJournalsTab(wrap) {
  let journals = DEFAULT_JOURNALS;
  try {
    const res = await apiGet("/finance/journals");
    if (res && res.journals && res.journals.length > 0) {
      journals = res.journals;
    }
  } catch (err) {
    return renderLoadError(wrap, err);
  }

  wrap.innerHTML = `
    <div class="z-card" style="padding:20px;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; flex-wrap:wrap; gap:12px;">
        <div>
          <h3 style="font-size:16px; font-weight:700; margin:0; color:var(--ink);">General Ledger — Journal Register</h3>
          <p style="font-size:13px; color:var(--muted); margin:2px 0 0;">Double-entry journal transactions with Maker-Checker validation and immutable drillbacks.</p>
        </div>
        <button id="btn-tab-new-journal" class="z-btn z-btn-primary z-btn-sm">+ New Journal</button>
      </div>

      <div style="overflow-x:auto;">
        <table class="z-data-table" style="width:100%; border-collapse:collapse; font-size:13px;">
          <thead>
            <tr style="text-align:left; border-bottom:1px solid var(--border-color);">
              <th style="padding:10px;">Journal ID</th>
              <th style="padding:10px;">Date &amp; Period</th>
              <th style="padding:10px;">Type &amp; Source</th>
              <th style="padding:10px;">Description</th>
              <th style="padding:10px; text-align:right;">Debit (INR)</th>
              <th style="padding:10px; text-align:right;">Credit (INR)</th>
              <th style="padding:10px;">Status</th>
              <th style="padding:10px; text-align:right;">Actions</th>
            </tr>
          </thead>
          <tbody>
            ${journals.map((j) => `
              <tr style="border-bottom:1px solid rgba(255,255,255,0.05);">
                <td style="padding:10px; font-weight:700; font-family:monospace;">${j.journalId}</td>
                <td style="padding:10px;">${j.journalDate} (${j.periodId})</td>
                <td style="padding:10px;"><span class="z-badge z-badge-neutral">${j.journalType}</span> <span style="font-size:11px; color:var(--muted);">${j.sourceModule}</span></td>
                <td style="padding:10px;">${j.description}</td>
                <td style="padding:10px; text-align:right; font-weight:700;">${fmtInr(j.totalDebitPaisa)}</td>
                <td style="padding:10px; text-align:right; font-weight:700;">${fmtInr(j.totalCreditPaisa)}</td>
                <td style="padding:10px;"><span class="z-badge ${j.status === "POSTED" ? "z-badge-success" : j.status === "DRAFT" ? "z-badge-warning" : "z-badge-neutral"}">${j.status}</span></td>
                <td style="padding:10px; text-align:right;">
                  ${j.status === "DRAFT" ? `<button class="z-btn z-btn-sm z-btn-primary btn-post-journal" data-id="${j.journalId}">Post</button>` : ''}
                  ${j.status === "POSTED" ? `<button class="z-btn z-btn-sm z-btn-secondary btn-reverse-journal" data-id="${j.journalId}">Reverse</button>` : ''}
                </td>
              </tr>
            `).join("")}
          </tbody>
        </table>
      </div>
    </div>
  `;

  const newBtn = wrap.querySelector("#btn-tab-new-journal");
  if (newBtn) newBtn.addEventListener("click", () => openNewJournalModal(wrap));

  wrap.querySelectorAll(".btn-post-journal").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.id;
      const target = journals.find(j => j.journalId === id);
      try {
        await apiPost(`/finance/journals/${id}/post`, {});
      } catch (err) { showToast(err?.message || "The server did not accept this. Nothing was changed.", "error"); return; }
      showToast(`Journal ${id} posted to General Ledger.`, "success");
      renderJournalsTab(wrap);
    });
  });

  wrap.querySelectorAll(".btn-reverse-journal").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.id;
      const reason = await askText({ title: "Reverse this journal", label: "Reason (required, kept in the audit trail)", okLabel: "Reverse" });
      if (!reason) return;
      const target = journals.find(j => j.journalId === id);
      try {
        await apiPost(`/finance/journals/${id}/reverse`, { reason });
      } catch (err) { showToast(err?.message || "The server did not accept this. Nothing was changed.", "error"); return; }
      showToast(`Journal ${id} reversed successfully.`, "success");
      renderJournalsTab(wrap);
    });
  });
}

// ── 4. Accounts Payable & Payments ───────────────────────────────────────────
async function renderAPTab(wrap) {
  const isMaster = userIsMaster();
  let invoices = [];
  try {
    const queueRes = await apiGet("/api/v1/vendor-ledger/ap/queue").catch(() => null);
    if (queueRes?.success && queueRes.data?.queue?.length > 0) {
      invoices = queueRes.data.queue.map(q => ({
        invoiceId: q.invoiceId,
        vendorName: q.vendorName || q.vendorId,
        supplierInvoiceNumber: q.invoiceNumber || q.purchaseOrderId,
        vendorId: q.vendorId,
        approvalStatus: q.approvalStatus,
        dueDate: q.dueDate || '—',
        totalPaisa: q.totalPaisa || 0,
        outstandingPaisa: q.outstandingPayableAmountPaisa ?? q.outstandingPaisa ?? 0,
        paymentStatus: q.paymentStatus || 'UNPAID',
      }));
    } else {
      const res = await apiGet("/finance/ap/invoices");
      if (res && res.invoices && res.invoices.length > 0) {
        invoices = res.invoices;
      }
    }
  } catch (err) {
    return renderLoadError(wrap, err);
  }

  wrap.innerHTML = `
    <div class="z-card" style="padding:20px;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; flex-wrap:wrap; gap:12px;">
        <div>
          <h3 style="font-size:16px; font-weight:700; margin:0; color:var(--ink);">Accounts Payable — Supplier Invoices</h3>
          <p style="font-size:13px; color:var(--muted); margin:2px 0 0;">3-way PO matching, supplier liability tracking, hold management, and payment execution.</p>
        </div>
        <div style="display:flex; gap:8px; align-items:center;">
          <button id="btn-goto-vendor-ap-subledger" class="z-btn z-btn-secondary z-btn-sm" type="button" style="font-weight:600;">
            🏛️ Open Supplier AP Subledger
          </button>
          <button id="btn-tab-new-ap-bill" class="z-btn z-btn-primary z-btn-sm">+ Record AP Bill</button>
        </div>
      </div>

      <div style="overflow-x:auto;">
        <table class="z-data-table" style="width:100%; border-collapse:collapse; font-size:13px;">
          <thead>
            <tr style="text-align:left; border-bottom:1px solid var(--border-color);">
              <th style="padding:10px;">AP Invoice ID</th>
              <th style="padding:10px;">Vendor &amp; Invoice #</th>
              <th style="padding:10px;">Due Date</th>
              <th style="padding:10px; text-align:right;">Amount (INR)</th>
              <th style="padding:10px; text-align:right;">Outstanding</th>
              <th style="padding:10px;">Payment Status</th>
              <th style="padding:10px; text-align:right;">Actions</th>
            </tr>
          </thead>
          <tbody>
            ${invoices.length === 0 ? emptyRow(7, "No supplier bills yet.") : ""}
            ${invoices.map((i) => `
              <tr style="border-bottom:1px solid rgba(255,255,255,0.05);">
                <td style="padding:10px; font-weight:700; font-family:monospace;">${i.invoiceId}</td>
                <td style="padding:10px;"><strong>${esc(i.vendorName)}</strong><br><span style="font-size:11.5px; color:var(--muted);">${esc(i.supplierInvoiceNumber)}</span></td>
                <td style="padding:10px;">${i.dueDate}</td>
                <td style="padding:10px; text-align:right; font-weight:700;">${fmtInr(i.totalPaisa)}</td>
                <td style="padding:10px; text-align:right; font-weight:700; color:${i.outstandingPaisa > 0 ? "var(--danger)" : "var(--color-accent-mint-bright)"};">${fmtInr(i.outstandingPaisa)}</td>
                <td style="padding:10px;"><span class="z-badge ${i.paymentStatus === "PAID" ? "z-badge-success" : i.paymentStatus === "UNPAID" ? "z-badge-danger" : "z-badge-warning"}">${i.paymentStatus}</span></td>
                <td style="padding:10px; text-align:right;">
                  ${!isMaster ? "" : i.approvalStatus === "PENDING" ? `<button class="z-btn z-btn-sm z-btn-secondary btn-approve-ap-bill" data-id="${i.invoiceId}">Approve</button>` : ""}
                  ${isMaster && i.outstandingPaisa > 0 && i.approvalStatus !== "PENDING" && !["ON_HOLD", "DISPUTED", "CANCELLED"].includes(i.paymentStatus) ? `<button class="z-btn z-btn-sm z-btn-primary btn-pay-ap-bill" data-id="${i.invoiceId}">Pay Bill</button>` : ""}
                  ${i.paymentStatus === "PAID" ? '<span style="font-size:11.5px; color:var(--muted);">Paid</span>' : ""}
                </td>
              </tr>
            `).join("")}
          </tbody>
        </table>
      </div>
    </div>
  `;

  wrap.querySelector("#btn-tab-new-ap-bill")?.addEventListener("click", () => openNewAPBillModal(wrap));
  wrap.querySelector("#btn-goto-vendor-ap-subledger")?.addEventListener("click", () => navigate("vendors/ap-queue"));

  wrap.querySelectorAll(".btn-approve-ap-bill").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        await apiPost(`/finance/ap/invoices/${encodeURIComponent(btn.dataset.id)}/approve`, {});
      } catch (err) { showToast(err?.message || "The bill was not approved.", "error"); return; }
      showToast("Bill approved. It can now be paid.", "success");
      renderAPTab(wrap);
    });
  });

  wrap.querySelectorAll(".btn-pay-ap-bill").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = invoices.find((i) => i.invoiceId === btn.dataset.id);
      if (target) openPayBillModal(wrap, target);
    });
  });
}

/** Records a payment that was made to a supplier. The app does not move money itself. */
function openPayBillModal(wrap, bill) {
  const key = `ap-${bill.invoiceId}-${Date.now()}`;
  openModal({
    title: `Pay ${esc(bill.vendorName)}`, saveLabel: "Record payment", maxWidth: "440px",
    body: `<p style="margin:0 0 12px; color:var(--muted); font-size:13px;">Bill ${esc(bill.supplierInvoiceNumber)}. Still owed: <strong>${fmtInr(bill.outstandingPaisa)}</strong>. Pay the supplier first, then record it here.</p>
      <label class="z-form-label" for="ap-amt">Amount (₹)</label><input id="ap-amt" class="z-input" type="number" step="0.01" min="0.01" value="${(bill.outstandingPaisa / 100).toFixed(2)}">
      <label class="z-form-label" for="ap-method" style="margin-top:8px;">Paid by</label><select id="ap-method" class="z-input"><option value="BANK_TRANSFER">Bank transfer</option><option value="UPI">UPI</option><option value="CASH">Cash</option><option value="CHEQUE">Cheque</option></select>
      <label class="z-form-label" for="ap-ref" style="margin-top:8px;">Payment reference (UTR or cheque number)</label><input id="ap-ref" class="z-input" maxlength="60">`,
    onSave: async (modalEl) => {
      const amountPaisa = rupees(modalEl.querySelector("#ap-amt").value);
      const reference = modalEl.querySelector("#ap-ref").value.trim();
      const paymentMethod = modalEl.querySelector("#ap-method").value;
      if (!(amountPaisa > 0) || amountPaisa > bill.outstandingPaisa) { showToast(`Enter an amount up to ${fmtInr(bill.outstandingPaisa)}.`, "error"); return false; }
      if (!reference && paymentMethod !== "CASH") { showToast("Enter the payment reference.", "error"); return false; }
      await apiPost("/vendor-ledger/payments", { vendorId: bill.vendorId, amountPaisa, paymentMethod, referenceNumber: reference || undefined, idempotencyKey: key, allocations: [{ invoiceId: bill.invoiceId, amountPaisa }] });
      showToast("Payment recorded.", "success");
      renderAPTab(wrap);
      return true;
    },
  });
}

// ── 5. Accounts Receivable (AR) & Collections ───────────────────────────────
async function renderARTab(wrap) {
  let receivables = DEFAULT_RECEIVABLES;
  try {
    const res = await apiGet("/finance/receivables");
    if (res && res.receivables && res.receivables.length > 0) {
      receivables = res.receivables;
    }
  } catch (err) {
    return renderLoadError(wrap, err);
  }

  wrap.innerHTML = `
    <div class="z-card" style="padding:20px;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; flex-wrap:wrap; gap:12px;">
        <div>
          <h3 style="font-size:16px; font-weight:700; margin:0; color:var(--ink);">Accounts Receivable — Institutional Credit Ledger</h3>
          <p style="font-size:13px; color:var(--muted); margin:2px 0 0;">Institutional customer balances, Department Orders credit tracking, and collection receipts.</p>
        </div>
        <button id="btn-tab-new-ar-inv" class="z-btn z-btn-primary z-btn-sm">+ Record AR Collection</button>
      </div>

      <div style="overflow-x:auto;">
        <table class="z-data-table" style="width:100%; border-collapse:collapse; font-size:13px;">
          <thead>
            <tr style="text-align:left; border-bottom:1px solid var(--border-color);">
              <th style="padding:10px;">Receivable ID</th>
              <th style="padding:10px;">Customer / Account</th>
              <th style="padding:10px;">Date &amp; Café</th>
              <th style="padding:10px; text-align:right;">Amount (INR)</th>
              <th style="padding:10px;">Due Date</th>
              <th style="padding:10px;">Credit Settlement</th>
              <th style="padding:10px; text-align:right;">Actions</th>
            </tr>
          </thead>
          <tbody>
            ${receivables.map((r) => `
              <tr style="border-bottom:1px solid rgba(255,255,255,0.05);">
                <td style="padding:10px; font-weight:700; font-family:monospace;">${r.receivableId}</td>
                <td style="padding:10px; font-weight:600;">${esc(receivableName(r))}</td>
                <td style="padding:10px;">${esc(r.invoiceDate || String(r.createdAt || "").slice(0, 10))} (${esc(r.cafeId)})</td>
                <td style="padding:10px; text-align:right; font-weight:700; color:var(--color-accent-mint-bright);">${fmtInr(receivableDue(r))}</td>
                <td style="padding:10px;">${r.dueDate || '—'}</td>
                <td style="padding:10px;"><span class="z-badge ${receivableDue(r) === 0 ? "z-badge-success" : "z-badge-warning"}">${r.status}</span></td>
                <td style="padding:10px; text-align:right;">
                  ${receivableDue(r) > 0 ? `
                    <button class="z-btn z-btn-sm z-btn-primary btn-settle-ar" data-id="${r.receivableId}">Collect</button>
                  ` : `<span style="font-size:11.5px; color:var(--muted);">Settled</span>`}
                </td>
              </tr>
            `).join("")}
          </tbody>
        </table>
      </div>
    </div>
  `;

  wrap.querySelector("#btn-tab-new-ar-inv")?.addEventListener("click", () => openNewARCollectionModal(wrap));

  wrap.querySelectorAll(".btn-settle-ar").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = receivables.find((r) => r.receivableId === btn.dataset.id);
      if (target) openCollectModal(wrap, target);
    });
  });
}

// ── 6. Marketplace Settlements ───────────────────────────────────────────────
async function renderMarketplacesTab(wrap) {
  let settlements = DEFAULT_MARKETPLACE_SETTLEMENTS;
  try {
    const res = await apiGet("/finance/marketplaces/settlements");
    if (res && res.settlements && res.settlements.length > 0) {
      settlements = res.settlements;
    }
  } catch (err) {
    return renderLoadError(wrap, err);
  }

  wrap.innerHTML = `
    <div class="z-card" style="padding:20px;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; flex-wrap:wrap; gap:12px;">
        <div>
          <h3 style="font-size:16px; font-weight:700; margin:0; color:var(--ink);">Marketplace Settlements (Zomato &amp; Swiggy)</h3>
          <p style="font-size:13px; color:var(--muted); margin:2px 0 0;">Gross sales, commissions, marketing deductions, and net bank settlement reconciliation.</p>
        </div>

      </div>

      <div style="overflow-x:auto;">
        <table class="z-data-table" style="width:100%; border-collapse:collapse; font-size:13px;">
          <thead>
            <tr style="text-align:left; border-bottom:1px solid var(--border-color);">
              <th style="padding:10px;">Settlement ID</th>
              <th style="padding:10px;">Platform &amp; Period</th>
              <th style="padding:10px; text-align:right;">Gross Sales</th>
              <th style="padding:10px; text-align:right;">Commission &amp; Fees</th>
              <th style="padding:10px; text-align:right;">Net Payout</th>
              <th style="padding:10px;">Status</th>
            </tr>
          </thead>
          <tbody>
            ${settlements.length === 0 ? emptyRow(6, "No payout statements yet. Enter one from the Swiggy or Zomato partner app.") : ""}
            ${settlements.map((m) => `
              <tr style="border-bottom:1px solid rgba(255,255,255,0.05);">
                <td style="padding:10px; font-weight:700; font-family:monospace;">${m.settlementId}</td>
                <td style="padding:10px;"><strong>${m.platform}</strong><br><span style="font-size:11.5px; color:var(--muted);">${m.periodStart} to ${m.periodEnd}</span></td>
                <td style="padding:10px; text-align:right;">${fmtInr(m.grossSalesPaisa)}</td>
                <td style="padding:10px; text-align:right; color:var(--danger);">${fmtInr((m.commissionPaisa || 0) + (m.platformFeesPaisa || 0))}</td>
                <td style="padding:10px; text-align:right; font-weight:700; color:var(--color-accent-mint-bright);">${fmtInr(m.netSettlementPaisa)}</td>
                <td style="padding:10px;">${m.status === "RECONCILED"
                  ? `<span class="z-badge z-badge-success">Received</span>${m.variancePaisa ? `<br><span style="font-size:11.5px; color:var(--danger);">Difference ${fmtInr(m.variancePaisa)}</span>` : ""}`
                  : userIsMaster() ? `<button class="z-btn z-btn-sm z-btn-primary btn-payout-received" data-id="${esc(m.settlementId)}">Mark received</button>` : '<span class="z-badge z-badge-warning">Waiting</span>'}</td>
              </tr>
            `).join("")}
          </tbody>
        </table>
      </div>
    </div>
  `;

  wrap.querySelectorAll(".btn-payout-received").forEach((btn) => {
    btn.addEventListener("click", () => {
      const row = settlements.find((m) => m.settlementId === btn.dataset.id);
      openModal({
        title: "Payout received", saveLabel: "Save", maxWidth: "420px",
        body: `<p style="margin:0 0 12px; color:var(--muted); font-size:13px;">Expected: <strong>${fmtInr(row.netSettlementPaisa)}</strong></p>
          <label class="z-form-label" for="po-amt">Amount that reached the bank (₹)</label><input id="po-amt" class="z-input" type="number" step="0.01" min="0">
          <label class="z-form-label" for="po-ref" style="margin-top:8px;">Bank reference (UTR)</label><input id="po-ref" class="z-input" maxlength="60">`,
        onSave: async (modalEl) => {
          const amount = modalEl.querySelector("#po-amt").value;
          const bankMatchReference = modalEl.querySelector("#po-ref").value.trim();
          if (amount === "" || !bankMatchReference) { showToast("Enter the amount and the bank reference.", "error"); return false; }
          await apiPost(`/finance/marketplaces/settlements/${encodeURIComponent(row.settlementId)}/reconcile`, { bankReceivedPaisa: rupees(amount), bankMatchReference });
          showToast("Payout matched to the bank.", "success");
          renderMarketplacesTab(wrap);
          return true;
        },
      });
    });
  });
}

/** Swiggy and Zomato are not connected, so the statement is typed in. */
async function openPayoutModal(wrap) {
  await loadCafesList();
  const field = (id, label, type = "number", extra = 'step="0.01" min="0"') => `<label style="display:block;"><span class="z-form-label">${label}</span><input id="${id}" class="z-input" type="${type}" ${type === "number" ? extra : ""}></label>`;
  openModal({
    title: "Enter payout statement", saveLabel: "Save", maxWidth: "560px",
    body: `<div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(210px, 1fr)); gap:10px;">
      <label><span class="z-form-label">App</span><select id="pay-app" class="z-input"><option value="SWIGGY">Swiggy</option><option value="ZOMATO">Zomato</option></select></label>
      <label><span class="z-form-label">Café</span><select id="pay-cafe" class="z-input">${cachedCafes.map((c) => `<option value="${esc(c.cafeId)}">${esc(c.name || c.cafeId)}</option>`).join("")}</select></label>
      ${field("pay-no", "Statement or payout number", "text")}${field("pay-gross", "Sales on the app (₹)")}
      ${field("pay-from", "From", "date")}${field("pay-to", "To", "date")}
      ${field("pay-disc", "Discounts you paid for (₹)")}${field("pay-comm", "Commission (₹)")}
      ${field("pay-fees", "Other fees (₹)")}${field("pay-tax", "Tax held back (₹)")}</div>`,
    onSave: async (modalEl) => {
      const value = (id) => modalEl.querySelector(`#${id}`).value.trim();
      await apiPost("/finance/marketplaces/settlements", {
        platform: value("pay-app"), cafeId: value("pay-cafe"), externalSettlementId: value("pay-no"), periodStart: value("pay-from"), periodEnd: value("pay-to"),
        grossSalesPaisa: rupees(value("pay-gross")), discountsPaisa: rupees(value("pay-disc")), commissionPaisa: rupees(value("pay-comm")), platformFeesPaisa: rupees(value("pay-fees")), taxWithheldPaisa: rupees(value("pay-tax")),
      });
      showToast("Payout statement saved.", "success");
      refreshTab(wrap, renderMarketplacesTab);
      return true;
    },
  });
}

// ── 7. Cash & Bank Accounts ──────────────────────────────────────────────────
async function renderCashBankTab(wrap) {
  let accounts = DEFAULT_BANK_ACCOUNTS;
  try {
    const res = await apiGet("/finance/bank-accounts");
    if (res && res.accounts && res.accounts.length > 0) {
      accounts = res.accounts;
    }
  } catch (err) {
    return renderLoadError(wrap, err);
  }

  wrap.innerHTML = `
    <div class="z-card" style="padding:20px;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; flex-wrap:wrap; gap:12px;">
        <div>
          <h3 style="font-size:16px; font-weight:700; margin:0; color:var(--ink);">Cash &amp; Bank Accounts</h3>
          <p style="font-size:13px; color:var(--muted); margin:2px 0 0;">Authorized bank accounts, book balances, masked identifiers, and statement reconciliation.</p>
        </div>
        <button id="btn-tab-new-bank-acct" class="z-btn z-btn-primary z-btn-sm">+ Add Bank Account</button>
      </div>

      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(280px, 1fr)); gap:16px;">
        ${accounts.map((a) => `
          <div class="z-card" style="padding:18px; border-radius:8px;">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
              <h4 style="font-size:15px; font-weight:700; margin:0; color:var(--ink);">${a.accountAlias}</h4>
              <span class="z-badge z-badge-success">${a.status}</span>
            </div>
            <div style="font-size:13px; color:var(--muted); margin-bottom:12px;">${a.bankName} • ${a.maskedAccountNumber}</div>
            <div style="font-size:11.5px; color:var(--muted); text-transform:uppercase;">Book Balance</div>
            <div style="font-size:22px; font-weight:800; color:var(--color-accent-mint-bright);">${fmtInr(a.bookBalancePaisa)}</div>
            <div style="font-size:12px; color:var(--muted); margin-top:6px;">GL Code: ${a.glAccountCode}</div>
          </div>
        `).join("")}
      </div>
    </div>
  `;

  wrap.querySelector("#btn-tab-new-bank-acct")?.addEventListener("click", () => openAddBankAccountModal(wrap));
}

// ── 8. Budgets & Allocations ─────────────────────────────────────────────────
async function renderBudgetsTab(wrap) {
  let budgets = DEFAULT_BUDGETS;
  try {
    const res = await apiGet("/finance/budgets");
    if (res && res.budgets && res.budgets.length > 0) {
      budgets = res.budgets;
    }
  } catch (err) {
    return renderLoadError(wrap, err);
  }

  wrap.innerHTML = `
    <div class="z-card" style="padding:20px;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; flex-wrap:wrap; gap:12px;">
        <div>
          <h3 style="font-size:16px; font-weight:700; margin:0; color:var(--ink);">Operating Budgets &amp; Commitments</h3>
          <p style="font-size:13px; color:var(--muted); margin:2px 0 0;">Budgeted vs committed vs actual expenses with variance alerts.</p>
        </div>
        <button id="btn-tab-new-budget" class="z-btn z-btn-primary z-btn-sm">+ Allocate Budget</button>
      </div>

      <div style="overflow-x:auto;">
        <table class="z-data-table" style="width:100%; border-collapse:collapse; font-size:13px;">
          <thead>
            <tr style="text-align:left; border-bottom:1px solid var(--border-color);">
              <th style="padding:10px;">Category</th>
              <th style="padding:10px; text-align:right;">Monthly Budget</th>
              <th style="padding:10px; text-align:right;">Committed</th>
              <th style="padding:10px; text-align:right;">Actual Spend</th>
              <th style="padding:10px; text-align:right;">Variance (Remaining)</th>
            </tr>
          </thead>
          <tbody>
            ${budgets.map((b) => `
              <tr style="border-bottom:1px solid rgba(255,255,255,0.05);">
                <td style="padding:10px; font-weight:600;">${b.category}</td>
                <td style="padding:10px; text-align:right; font-weight:700;">${fmtInr(b.monthlyBudgetPaisa)}</td>
                <td style="padding:10px; text-align:right; color:var(--muted);">${fmtInr(b.committedPaisa)}</td>
                <td style="padding:10px; text-align:right; font-weight:700; color:var(--danger);">${fmtInr(b.actualPaisa)}</td>
                <td style="padding:10px; text-align:right; font-weight:700; color:var(--color-accent-mint-bright);">${fmtInr(b.variancePaisa)}</td>
              </tr>
            `).join("")}
          </tbody>
        </table>
      </div>
    </div>
  `;

  wrap.querySelector("#btn-tab-new-budget")?.addEventListener("click", () => openAllocateBudgetModal(wrap));
}

// ── 9. Tax & Statutory Review ────────────────────────────────────────────────
async function renderTaxTab(wrap) {
  let data;
  try {
    data = await apiGet(`/finance/tax/review?month=${selectedMonth}`);
  } catch (err) {
    return renderLoadError(wrap, err);
  }
  const { gstr1Readiness: sales, gstr2bReconciliation: bills, gstr3b: summary } = data;
  const row = (label, value) => `<div style="display:flex; justify-content:space-between; gap:12px; font-size:13px;"><span style="color:var(--muted);">${label}</span><strong>${value}</strong></div>`;
  const card = (title, rows) => `<div class="z-card" style="padding:18px; display:flex; flex-direction:column; gap:8px;"><h4 style="font-size:14.5px; font-weight:700; margin:0 0 4px; color:var(--ink);">${title}</h4>${rows}</div>`;

  wrap.innerHTML = `
    <div class="z-card" style="padding:20px;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; flex-wrap:wrap; gap:12px;">
        <div>
          <h3 style="font-size:16px; font-weight:700; margin:0; color:var(--ink);">GST for ${esc(data.period.periodName)}</h3>
          <p style="font-size:13px; color:var(--muted); margin:2px 0 0;">Worked out from paid bills and supplier bills in the app.</p>
        </div>
        ${monthPicker()}
      </div>
      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(280px, 1fr)); gap:16px;">
        ${card("Sales (GSTR-1)", row("Sales with GST, before tax", fmtInr(sales.outwardTaxablePaisa)) + row("CGST", fmtInr(sales.cgstPaisa)) + row("SGST", fmtInr(sales.sgstPaisa)) + row("Total GST collected", fmtInr(sales.totalTaxPaisa)) + row("Bills without GST", sales.billsWithoutGst))}
        ${card("Supplier bills", row("Bills this month", bills.totalInwardInvoices) + row("Bills that show GST", bills.invoicesWithGst) + row("GST on those bills", fmtInr(bills.itcEligiblePaisa)))}
        ${card("Estimate to pay (GSTR-3B)", row("GST collected", fmtInr(summary.outputTaxPaisa)) + row("Less GST on supplier bills", fmtInr(summary.inputTaxPaisa)) + row("Left to pay", fmtInr(summary.netPayablePaisa)))}
      </div>
      <p style="font-size:12.5px; color:var(--muted); margin:16px 0 0;">Supplier bills are not compared with the GST portal (GSTR-2B), and restaurants on the 5% rate usually cannot claim GST on purchases. TDS is not recorded in the app. Check these figures with your accountant before you file.</p>
    </div>
  `;
  wireMonthPicker(wrap, renderTaxTab);
}

// The month shown on the GST and statements tabs.
let selectedMonth = today().slice(0, 7);

function monthPicker() {
  return `<label style="display:flex; align-items:center; gap:8px; font-size:13px; color:var(--muted);">Month <input type="month" id="fin-month" class="z-input" style="width:auto;" value="${selectedMonth}" max="${today().slice(0, 7)}"></label>`;
}

function wireMonthPicker(wrap, render) {
  wrap.querySelector("#fin-month")?.addEventListener("change", (event) => {
    if (!event.target.value) return;
    selectedMonth = event.target.value;
    render(wrap);
  });
}

// ── 10. Period Close Workflow ────────────────────────────────────────────────
async function renderPeriodCloseTab(wrap) {
  let status;
  try {
    status = await apiGet("/finance/close/status");
  } catch (err) {
    return renderLoadError(wrap, err);
  }
  const period = status.currentPeriod;
  const checklist = status.closeChecklist;
  const canClose = Boolean(state.user?.isPrimaryMaster);

  wrap.innerHTML = `
    <div class="z-card" style="padding:20px;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; flex-wrap:wrap; gap:12px;">
        <div>
          <h3 style="font-size:16px; font-weight:700; margin:0; color:var(--ink);">Financial Accounting Period Close</h3>
          <p style="font-size:13px; color:var(--muted); margin:2px 0 0;">Period: <strong>${period.periodName || period.periodId}</strong> • Status: <span class="z-badge z-badge-success">${period.status}</span></p>
        </div>
        ${canClose ? `<button id="btn-close-period" class="z-btn z-btn-danger" type="button" ${status.readyToClose ? "" : "disabled"}>Close ${esc(period.periodName)}</button>` : ""}
      </div>

      <div style="margin-top:16px;">
        <h4 style="font-size:14px; font-weight:700; color:var(--ink); margin:0 0 10px;">Subledger Readiness &amp; Dependencies</h4>
        <div style="display:grid; grid-template-columns:1fr; gap:8px;">
          ${checklist.map((c) => `
            <div class="z-card" style="padding:10px 14px; display:flex; justify-content:space-between; align-items:center; border-radius:6px;">
              <span style="font-size:13px; font-weight:600; color:var(--ink);">${c.task}</span>
              <span class="z-badge ${c.status === "COMPLETED" ? "z-badge-success" : c.blocker ? "z-badge-danger" : "z-badge-warning"}">${esc(c.detail)}</span>
            </div>
          `).join("")}
        </div>
        <p style="font-size:12.5px; color:var(--muted); margin:12px 0 0;">${status.readyToClose ? "Everything that must be finished is finished." : !status.monthOver ? `${esc(period.periodName)} can be closed after its last day.` : "Finish the red items first. Yellow items can wait."}</p>
      </div>
      ${status.closedPeriods.length ? `
        <div style="margin-top:20px;">
          <h4 style="font-size:14px; font-weight:700; color:var(--ink); margin:0 0 10px;">Closed months</h4>
          ${status.closedPeriods.map((p) => `
            <div class="z-card" style="padding:10px 14px; display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; margin-bottom:8px;">
              <span style="font-size:13px;"><strong>${esc(p.periodName)}</strong> · Sales ${fmtInr(p.closeSnapshot?.totalRevenuePaisa)} · Result ${fmtInr(p.closeSnapshot?.netResultPaisa)}</span>
              ${canClose ? `<button class="z-btn z-btn-sm z-btn-secondary btn-reopen-period" data-id="${esc(p.periodId)}" type="button">Reopen</button>` : ""}
            </div>`).join("")}
        </div>` : ""}
    </div>
  `;

  const closeBtn = wrap.querySelector("#btn-close-period");
  if (closeBtn) {
    closeBtn.addEventListener("click", () => openMonthEndCloseModal(wrap));
  }

  wrap.querySelectorAll(".btn-reopen-period").forEach((reopenBtn) => {
    reopenBtn.addEventListener("click", async () => {
      const id = reopenBtn.dataset.id;
      const reason = await askText({ title: "Reopen this period", label: "Reason (required, kept in the audit trail)", okLabel: "Reopen" });
      if (!reason) return;
      try {
        await apiPost(`/finance/close/periods/${encodeURIComponent(id)}/reopen`, { reason });
      } catch (err) {
        showToast(err?.message || "The server did not reopen the period. Nothing was changed.", "error");
        return;
      }
      showToast(`Financial period ${id} reopened for adjustments.`, "success");
      renderPeriodCloseTab(wrap);
    });
  });
}

// ── 11. Financial Statements ─────────────────────────────────────────────────
let shownStatements = null;

function statementRows({ pnl, balanceSheet }) {
  const label = (code) => String(code).toLowerCase().replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
  const { currentAssets: assets, nonCurrentAssets: fixed } = balanceSheet.assets;
  const owed = balanceSheet.liabilities.currentLiabilities;
  return {
    pnl: [
      ["Bills paid by guests", pnl.revenue.billedPaisa],
      ["Less refunds", -pnl.revenue.refundsPaisa],
      ["Less GST collected", -pnl.revenue.taxCollectedPaisa],
      ["Sales without GST", pnl.revenue.totalRevenuePaisa, true],
      ["Less cost of goods sold", pnl.costOfGoodsSold.available ? -pnl.costOfGoodsSold.totalCogsPaisa : null],
      ["Gross profit", pnl.grossProfitPaisa, true],
      ["Less staff salaries", -pnl.operatingExpenses.staffSalariesPaisa],
      ...pnl.operatingExpenses.byCategory.map((row) => [`Less ${label(row.category).toLowerCase()}`, -row.amountPaisa]),
      ["Profit", pnl.netOperatingProfitPaisa, true],
    ],
    balance: [
      ["Cash in tills and safe", assets.cashPaisa],
      ["Bank accounts", assets.bankPaisa],
      ["Owed by customers", assets.accountsReceivablePaisa],
      ["Stock", assets.inventoryValuationPaisa],
      ["Equipment", fixed.equipmentAtCostPaisa],
      ["Everything the company has", balanceSheet.assets.totalAssetsPaisa, true],
      ["Owed to suppliers", owed.accountsPayablePaisa],
      ["GST collected", owed.gstCollectedThisYearPaisa],
      ["Everything the company owes", balanceSheet.liabilities.totalLiabilitiesPaisa, true],
      ["Owners' share", balanceSheet.equity.totalEquityPaisa, true],
    ],
  };
}

async function renderStatementsTab(wrap) {
  try {
    shownStatements = await apiGet(`/finance/statements?month=${selectedMonth}`);
  } catch (err) {
    shownStatements = null;
    return renderLoadError(wrap, err);
  }
  const { pnl, balanceSheet } = shownStatements;
  const rows = statementRows(shownStatements);
  const card = (title, lines, notes) => `
    <div class="z-card" style="padding:18px;">
      <h4 style="font-size:15px; font-weight:700; color:var(--ink); margin:0 0 12px; border-bottom:1px solid var(--border-color); padding-bottom:8px;">${title}</h4>
      <div style="display:flex; flex-direction:column; gap:8px; font-size:13px;">
        ${lines.map(([name, paisa, strong]) => `<div style="display:flex; justify-content:space-between; gap:12px; ${strong ? "font-weight:700; border-top:1px dashed var(--border-color); padding-top:6px;" : ""}"><span>${esc(name)}</span><span>${amountOr(paisa, "Not known")}</span></div>`).join("")}
      </div>
      ${notes.map((note) => `<p style="font-size:12px; color:var(--muted); margin:10px 0 0;">${esc(note)}</p>`).join("")}
    </div>`;

  wrap.innerHTML = `
    <div class="z-card" style="padding:20px;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px; flex-wrap:wrap; gap:12px;">
        <div>
          <h3 style="font-size:16px; font-weight:700; margin:0; color:var(--ink);">Profit and loss, and balance sheet</h3>
          <p style="font-size:13px; color:var(--muted); margin:2px 0 0;">${esc(pnl.basis)}. Not audited.</p>
        </div>
        ${monthPicker()}
      </div>
      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(290px, 1fr)); gap:20px;">
        ${card(`Profit and loss, ${esc(pnl.period)}`, rows.pnl, pnl.notes)}
        ${card(`Balance sheet today, ${esc(balanceSheet.asOf)}`, rows.balance, balanceSheet.notes)}
      </div>
    </div>
  `;
  wireMonthPicker(wrap, renderStatementsTab);
}

function exportStatements() {
  if (!shownStatements) { showToast("Wait for the statements to load, then try again.", "info"); return; }
  const rows = statementRows(shownStatements);
  const line = ([name, paisa]) => [name, paisa === null ? "Not known" : (paisa / 100).toFixed(2)];
  exportGrid({
    title: "Statements",
    filename: `statements-${selectedMonth}`,
    headers: ["Line", "Amount (₹)"],
    rows: [
      [`Profit and loss, ${shownStatements.pnl.period}`, ""], ...rows.pnl.map(line),
      ["", ""], [`Balance sheet, ${shownStatements.balanceSheet.asOf}`, ""], ...rows.balance.map(line),
      ["", ""], ...[...shownStatements.pnl.notes, ...shownStatements.balanceSheet.notes].map((note) => [note, ""]),
    ],
  });
}

// ── 12. Finance Integrity Audit ──────────────────────────────────────────────
async function renderIntegrityTab(wrap) {
  let res = DEFAULT_INTEGRITY_DATA;
  try {
    const apiRes = await apiGet("/finance/integrity");
    if (apiRes && apiRes.checksEvaluated) {
      res = apiRes;
    }
  } catch (err) {
    return renderLoadError(wrap, err);
  }

  const issues = res.issues || [];

  wrap.innerHTML = `
    <div class="z-card" style="padding:20px;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; flex-wrap:wrap; gap:12px;">
        <div>
          <h3 style="font-size:16px; font-weight:700; margin:0; color:var(--ink);">Finance Integrity &amp; Reconciliation Engine</h3>
          <p style="font-size:13px; color:var(--muted); margin:2px 0 0;">Looks for journals that do not balance, bills on hold, disputed payouts, missing till postings and bank accounts never matched to a statement.</p>
        </div>
        <button id="btn-tab-run-audit" class="z-btn z-btn-secondary z-btn-sm">Run Audit Verification</button>
      </div>

      <div style="display:flex; align-items:center; gap:10px; margin-bottom:16px;">
        <span class="z-badge ${res.status === "HEALTHY" ? "z-badge-success" : res.status === "CRITICAL" ? "z-badge-danger" : "z-badge-warning"}" style="font-size:13px; padding:4px 12px;">
          SYSTEM STATUS: ${res.status}
        </span>
        <span style="font-size:13px; color:var(--muted);">${res.issuesFound} found</span>
      </div>

      <div style="display:flex; flex-direction:column; gap:10px;">
        ${issues.length === 0 ? `<div class="z-card" style="padding:16px; color:var(--color-accent-mint-bright); font-weight:600;">✓ No problems found.</div>` : ''}
        ${issues.map((i) => `
          <div class="z-card" style="padding:12px 16px; border-left:4px solid ${i.severity === "CRITICAL" ? "var(--danger)" : "var(--color-accent-gold-bright)"};">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
              <strong style="font-size:13.5px; color:var(--ink); font-family:monospace;">${i.check}</strong>
              <span class="z-badge ${i.severity === "CRITICAL" ? "z-badge-danger" : "z-badge-warning"}">${i.severity}</span>
            </div>
            <div style="font-size:13px; color:var(--muted);">${i.description}</div>
          </div>
        `).join("")}
      </div>
    </div>
  `;

  wrap.querySelector("#btn-tab-run-audit")?.addEventListener("click", () => renderIntegrityTab(wrap));
}

// ── MODALS ───────────────────────────────────────────────────────────────────

// 1. New Journal Modal
async function openNewJournalModal(wrap) {
  await loadCafesList();
  const cafeOpts = cachedCafes.map(c => `<option value="${c.cafeId || c.code || c.id || c._id}">${c.name || 'Outlet'} (${c.cafeId || c.code || ''})</option>`).join('');

  const modalHtml = `
    <div style="padding:6px;">
      <h3 style="font-size:18px; font-weight:800; margin:0 0 16px; color:var(--ink);">New Balanced Journal Entry</h3>
      <form id="form-new-journal">
        <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px; margin-bottom:12px;">
          <div>
            <label class="z-form-label" style="font-size:12px; font-weight:600;">Journal Date</label>
            <input type="date" name="journalDate" class="z-input" required value="${today()}">
          </div>
        </div>

        <div style="margin-bottom:12px;">
          <label class="z-form-label" style="font-size:12px; font-weight:600;">Description / Business Purpose</label>
          <input type="text" name="description" class="z-input" required placeholder="e.g. Monthly Roastery rent payment adjustment">
        </div>

        <div style="margin-bottom:12px;">
          <label class="z-form-label" style="font-size:12px; font-weight:600;">Café Location</label>
          <select name="cafeId" class="z-input">
            <option value="">Global / Corporate HQ</option>
            ${cafeOpts}
          </select>
        </div>

        <div style="border-top:1px solid var(--border-color); padding-top:12px; margin-bottom:12px;">
          <div style="font-size:13px; font-weight:700; margin-bottom:8px; color:var(--ink);">Double-Entry Lines (Debits = Credits)</div>

          <div style="display:grid; grid-template-columns:2fr 1fr 1fr; gap:8px; margin-bottom:6px;">
            <input type="text" name="acc1" class="z-input" placeholder="Debit Account Code (e.g. 6020-OPEX-RENT)" required>
            <input type="number" name="dr1" class="z-input" placeholder="Debit (₹)" required>
            <input type="number" name="cr1" class="z-input" placeholder="Credit (₹)" value="0" readonly>
          </div>

          <div style="display:grid; grid-template-columns:2fr 1fr 1fr; gap:8px;">
            <input type="text" name="acc2" class="z-input" placeholder="Credit Account Code (e.g. 1020-BANK-HDFC)" required>
            <input type="number" name="dr2" class="z-input" placeholder="Debit (₹)" value="0" readonly>
            <input type="number" name="cr2" class="z-input" placeholder="Credit (₹)" required>
          </div>
        </div>

        <div style="display:flex; justify-content:flex-end; gap:10px; margin-top:16px;">
          <button type="button" class="z-btn z-btn-secondary" data-modal-cancel>Cancel</button>
          <button type="submit" class="z-btn z-btn-primary">Create Draft Journal</button>
        </div>
      </form>
    </div>
  `;

  openModal(modalHtml);

  const form = document.querySelector("#form-new-journal");
  if (form) {
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(form);

      const dr1 = Math.round(Number(fd.get("dr1") || 0) * 100);
      const cr2 = Math.round(Number(fd.get("cr2") || 0) * 100);

      const lines = [
        { accountCode: fd.get("acc1"), accountName: fd.get("acc1"), debitPaisa: dr1, creditPaisa: 0, description: fd.get("description") },
        { accountCode: fd.get("acc2"), accountName: fd.get("acc2"), debitPaisa: 0, creditPaisa: cr2, description: fd.get("description") },
      ];

      const payload = {
        journalDate: fd.get("journalDate"),
        periodId: periodIdFor(fd.get("journalDate")),
        description: fd.get("description"),
        cafeId: fd.get("cafeId") || null,
        lines,
        journalType: "MANUAL",
        sourceModule: "MANUAL",
      };

      try {
        await apiPost("/finance/journals", payload);
        showToast("Balanced draft journal created.", "success");
        closeModal();
        const inner = wrap.querySelector("#fin-submodule-inner-content");
        if (inner) renderJournalsTab(inner);
      } catch (err) {
        showToast(err?.message || "Failed to create journal.", "error");
      }
    });
  }
}

// 2. Record AP Bill Modal
async function openNewAPBillModal(wrap) {
  await loadCafesList();
  let vendors = [];
  try {
    const res = await apiGet("/vendors");
    vendors = res?.vendors || res?.data?.vendors || [];
  } catch (err) { showToast(err?.message || "The supplier list could not be loaded.", "error"); return; }
  const cafeOpts = cachedCafes.map(c => `<option value="${c.cafeId || c.code || c.id || c._id}">${c.name || 'Outlet'} (${c.cafeId || c.code || ''})</option>`).join('');

  const modalHtml = `
    <div style="padding:6px;">
      <h3 style="font-size:18px; font-weight:800; margin:0 0 16px; color:var(--ink);">Record Accounts Payable Supplier Bill</h3>
      <form id="form-new-ap-bill">
        <div style="margin-bottom:12px;">
          <label class="z-form-label" style="font-size:12px; font-weight:600;">Vendor / Supplier Name</label>
          <select name="vendorId" class="z-input" required>${vendors.length ? vendors.map((v) => `<option value="${esc(v.vendorId)}">${esc(v.name)}</option>`).join("") : '<option value="">Add the supplier under Vendors first</option>'}</select>
        </div>

        <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px; margin-bottom:12px;">
          <div>
            <label class="z-form-label" style="font-size:12px; font-weight:600;">Supplier Invoice #</label>
            <input type="text" name="invoiceNum" class="z-input" required placeholder="INV-2026-99" value="">
          </div>
          <div>
            <label class="z-form-label" style="font-size:12px; font-weight:600;">Due Date</label>
            <input type="date" name="dueDate" class="z-input" required value="${new Date(Date.now() + 7*86400000).toISOString().slice(0, 10)}">
          </div>
        </div>

        <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px; margin-bottom:12px;">
          <div>
            <label class="z-form-label" style="font-size:12px; font-weight:600;">Amount without GST (₹)</label>
            <input type="number" name="amount" class="z-input" min="0.01" step="0.01" required>
          </div>
          <div>
            <label class="z-form-label" style="font-size:12px; font-weight:600;">GST on the bill (₹)</label>
            <input type="number" name="tax" class="z-input" min="0" step="0.01" placeholder="0">
          </div>
          <div>
            <label class="z-form-label" style="font-size:12px; font-weight:600;">Bill Date</label>
            <input type="date" name="invoiceDate" class="z-input" required value="${today()}">
          </div>
          <div>
            <label class="z-form-label" style="font-size:12px; font-weight:600;">Café Allocation</label>
            <select name="cafeId" class="z-input">
              ${cafeOpts || '<option value="">No Active Cafes</option>'}
            </select>
          </div>
        </div>

        <div style="display:flex; justify-content:flex-end; gap:10px; margin-top:16px;">
          <button type="button" class="z-btn z-btn-secondary" data-modal-cancel>Cancel</button>
          <button type="submit" class="z-btn z-btn-primary">Save AP Bill</button>
        </div>
      </form>
    </div>
  `;

  openModal(modalHtml);

  const form = document.querySelector("#form-new-ap-bill");
  if (form) {
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const vendor = vendors.find((v) => v.vendorId === fd.get("vendorId"));
      if (!vendor) { showToast("Choose the supplier.", "error"); return; }
      const payload = {
        vendorId: vendor.vendorId,
        vendorName: vendor.name,
        supplierInvoiceNumber: fd.get("invoiceNum"),
        invoiceDate: fd.get("invoiceDate"),
        dueDate: fd.get("dueDate"),
        amount: Number(fd.get("amount") || 0),
        tax: Number(fd.get("tax") || 0),
        cafeId: fd.get("cafeId"),
      };

      try {
        await apiPost("/finance/ap/invoices", payload);
        showToast("AP Supplier Bill registered and booked in ledger.", "success");
        closeModal();
        const inner = wrap.querySelector("#fin-submodule-inner-content");
        if (inner) renderAPTab(inner);
      } catch (err) {
        showToast(err?.message || "Failed to register AP bill.", "error");
      }
    });
  }
}

// 3. Collect from a customer who owes money
async function openNewARCollectionModal(wrap) {
  let open = [];
  try {
    const res = await apiGet("/finance/receivables");
    open = (res?.receivables || []).filter((r) => receivableDue(r) > 0);
  } catch (err) { showToast(err?.message || "The list could not be loaded.", "error"); return; }
  if (!open.length) { showToast("No customer owes money right now.", "info"); return; }
  openModal({
    title: "Who paid?", saveLabel: "Next", maxWidth: "460px",
    body: `<label class="z-form-label" for="ar-pick">Customer and bill</label><select id="ar-pick" class="z-input">${open.map((r) => `<option value="${esc(r.receivableId)}">${esc(receivableName(r))} · ${esc(r.receivableId)} · ${fmtInr(receivableDue(r))}</option>`).join("")}</select>`,
    onSave: (modalEl) => {
      const target = open.find((r) => r.receivableId === modalEl.querySelector("#ar-pick").value);
      setTimeout(() => openCollectModal(wrap, target), 0);
      return true;
    },
  });
}

const receivableDue = (r) => (["COLLECTED", "SETTLED", "WRITTEN_OFF", "CANCELLED"].includes(r.status) ? 0 : r.outstandingAmountPaisa ?? r.amountPaisa ?? 0);
const receivableName = (r) => r.accountName || r.customerName || r.accountId || "Customer";

function openCollectModal(wrap, target) {
  const key = `ar-${target.receivableId}-${Date.now()}`;
  openModal({
    title: `Collect from ${esc(receivableName(target))}`, saveLabel: "Record collection", maxWidth: "420px",
    body: `<label class="z-form-label" for="ar-amt">Amount (₹)</label><input id="ar-amt" class="z-input" type="number" step="0.01" min="0.01" value="${(receivableDue(target) / 100).toFixed(2)}">
      <label class="z-form-label" for="ar-pm" style="margin-top:8px">Paid by</label><select id="ar-pm" class="z-input">${[["CASH", "Cash"], ["UPI", "UPI"], ["CARD", "Card"], ["BANK_TRANSFER", "Bank transfer"], ["CHEQUE", "Cheque"]].map(([value, name]) => `<option value="${value}">${name}</option>`).join("")}</select>
      <label class="z-form-label" for="ar-ref" style="margin-top:8px">Reference (UTR or cheque number)</label><input id="ar-ref" class="z-input" maxlength="60">`,
    onSave: async (modalEl) => {
      const amountPaisa = rupees(modalEl.querySelector("#ar-amt").value);
      if (!(amountPaisa > 0)) { showToast("Enter an amount above zero.", "error"); return false; }
      await apiPost("/finance/receivables/receipts", { receivableId: target.receivableId, cafeId: target.cafeId, amountPaisa, paymentMethod: modalEl.querySelector("#ar-pm").value, referenceNumber: modalEl.querySelector("#ar-ref").value.trim() || undefined, idempotencyKey: key });
      showToast("Collection recorded.", "success");
      refreshTab(wrap, renderARTab);
      return true;
    },
  });
}

// 4. Add Bank Account Modal
function openAddBankAccountModal(wrap) {
  const modalHtml = `
    <div style="padding:6px;">
      <h3 style="font-size:18px; font-weight:800; margin:0 0 16px; color:var(--ink);">Add Authorized Bank Account</h3>
      <form id="form-new-bank-acct">
        <div style="margin-bottom:12px;">
          <label class="z-form-label" style="font-size:12px; font-weight:600;">Account Alias</label>
          <input type="text" name="alias" class="z-input" required placeholder="e.g. Calicut Beach Outlet Petty Bank">
        </div>

        <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px; margin-bottom:12px;">
          <div>
            <label class="z-form-label" style="font-size:12px; font-weight:600;">Bank Name</label>
            <input placeholder="e.g. Axis Bank Ltd" type="text" name="bankName" class="z-input" required>
          </div>
          <div>
            <label class="z-form-label" style="font-size:12px; font-weight:600;">Masked Account #</label>
            <input type="text" name="accountNum" class="z-input" required placeholder="Last 4 digits, e.g. 5590" maxlength="24">
          </div>
        </div>

        <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px; margin-bottom:12px;">
          <div>
            <label class="z-form-label" style="font-size:12px; font-weight:600;">Opening Book Balance (₹)</label>
            <input placeholder="e.g. 50000" type="number" name="balance" class="z-input" required>
          </div>
          <div>
            <label class="z-form-label" style="font-size:12px; font-weight:600;">IFSC Code</label>
            <input placeholder="e.g. UTIB0001234" type="text" name="ifscCode" class="z-input" required>
          </div>
          <div>
            <label class="z-form-label" style="font-size:12px; font-weight:600;">GL Account Code</label>
            <input placeholder="e.g. 1024-BANK-AXIS" type="text" name="glCode" class="z-input" required>
          </div>
        </div>

        <div style="display:flex; justify-content:flex-end; gap:10px; margin-top:16px;">
          <button type="button" class="z-btn z-btn-secondary" data-modal-cancel>Cancel</button>
          <button type="submit" class="z-btn z-btn-primary">Register Bank Account</button>
        </div>
      </form>
    </div>
  `;

  openModal(modalHtml);

  const form = document.querySelector("#form-new-bank-acct");
  if (form) {
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const payload = {
        accountAlias: fd.get("alias"),
        bankName: fd.get("bankName"),
        maskedAccountNumber: fd.get("accountNum"),
        ifscCode: fd.get("ifscCode"),
        bookBalancePaisa: Math.round(Number(fd.get("balance") || 0) * 100),
        glAccountCode: fd.get("glCode"),
        status: "ACTIVE",
      };

      try {
        await apiPost("/finance/bank-accounts", payload);
        showToast("Authorized bank account registered in chart of accounts.", "success");
        closeModal();
        const inner = wrap.querySelector("#fin-submodule-inner-content");
        if (inner) renderCashBankTab(inner);
      } catch (err) {
        showToast(err?.message || "Failed to register bank account.", "error");
      }
    });
  }
}

// 5. Allocate Budget Modal
function openAllocateBudgetModal(wrap) {
  const modalHtml = `
    <div style="padding:6px;">
      <h3 style="font-size:18px; font-weight:800; margin:0 0 16px; color:var(--ink);">Allocate Departmental Operating Budget</h3>
      <form id="form-new-budget">
        <div style="margin-bottom:12px;">
          <label class="z-form-label" style="font-size:12px; font-weight:600;">Expense Category</label>
          <select name="category" class="z-input" required>${EXPENSE_CATEGORIES.map(([value, name]) => `<option value="${value}">${name}</option>`).join("")}</select>
        </div>

        <div style="margin-bottom:12px;">
          <label class="z-form-label" style="font-size:12px; font-weight:600;">Monthly Budget Cap (₹)</label>
          <input placeholder="e.g. 250000" type="number" name="budget" class="z-input" required>
        </div>

        <div style="display:flex; justify-content:flex-end; gap:10px; margin-top:16px;">
          <button type="button" class="z-btn z-btn-secondary" data-modal-cancel>Cancel</button>
          <button type="submit" class="z-btn z-btn-primary">Set Budget Cap</button>
        </div>
      </form>
    </div>
  `;

  openModal(modalHtml);

  const form = document.querySelector("#form-new-budget");
  if (form) {
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const payload = {
        category: fd.get("category"),
        budget: Number(fd.get("budget") || 0),
      };

      try {
        await apiPost("/finance/budgets", payload);
        showToast("Departmental budget cap allocated.", "success");
        closeModal();
        const inner = wrap.querySelector("#fin-submodule-inner-content");
        if (inner) renderBudgetsTab(inner);
      } catch (err) {
        showToast(err?.message || "Failed to allocate budget.", "error");
      }
    });
  }
}

// 6. Month-End Close
async function openMonthEndCloseModal(wrap) {
  let status;
  try {
    status = await apiGet("/finance/close/status");
  } catch (err) { showToast(err?.message || "The checklist could not be loaded.", "error"); return; }
  const period = status.currentPeriod;
  if (!status.readyToClose) {
    showToast(status.monthOver ? "Finish the red items on the checklist first." : `${period.periodName} can be closed after its last day.`, "info");
    return;
  }
  openModal({
    title: `Close ${esc(period.periodName)}`, saveLabel: "Close the month", maxWidth: "460px",
    body: `<p style="margin:0 0 12px; font-size:13px;">After this, no journal can be added to ${esc(period.periodName)} unless you reopen it with a reason.</p>
      <label class="z-form-label" for="close-notes-input">Notes</label><input type="text" id="close-notes-input" class="z-input" maxlength="300">`,
    onSave: async (modalEl) => {
      await apiPost(`/finance/close/periods/${encodeURIComponent(period.periodId)}/close`, { signOffNotes: modalEl.querySelector("#close-notes-input").value.trim() });
      showToast(`${period.periodName} is closed.`, "success");
      refreshTab(wrap, renderPeriodCloseTab);
      return true;
    },
  });
}
