// PAGE: Expenses. Every figure and row on this page comes from the server.
import { ROLES } from "../../navigation.js";
import { exportTable } from "../../utils/exportFile.js";
import { askText, askConfirm } from "../../utils/dialogs.js";
import { state } from "../../state.js";
import {
  showToast, openModal, renderCafeContextStrip, renderFileUploadZone, wireFileUploadZone, emptyState, skeleton,
} from "../../components.js";
import { apiGet, apiPost, apiUpload, apiBlob } from "../../apiClient.js";
import { navigate } from "../../router.js";

export const EXPENSE_CATEGORIES = [
  ["RENT_OCCUPANCY", "Rent"],
  ["ELECTRICITY", "Electricity"],
  ["WATER", "Water"],
  ["UTILITIES", "Gas, internet and other utilities"],
  ["COFFEE_RAW_MATERIALS", "Coffee and raw ingredients"],
  ["DAIRY_FRESH_MILK", "Dairy and fresh milk"],
  ["EQUIPMENT_MAINTENANCE", "Equipment and maintenance"],
  ["PACKAGING_DISPOSABLES", "Packaging and disposables"],
  ["CLEANING_SUPPLIES", "Cleaning supplies"],
  ["TRANSPORT", "Transport and delivery"],
  ["MARKETING", "Marketing"],
  ["STAFF_WELFARE", "Staff welfare"],
  ["OTHER", "Other"],
];
const CATEGORIES = EXPENSE_CATEGORIES;
const SOURCES = [
  ["CASH", "Cash from the till", "CASH"],
  ["PETTY_CASH", "Petty cash box", "CASH"],
  ["COMPANY_BANK_UPI", "Company bank or UPI", "UPI"],
  ["CORPORATE_CARD", "Company card", "CARD"],
  ["EMPLOYEE_FUNDS", "Paid by an employee (to be repaid)", "CASH"],
];
const STATUS = {
  DRAFT: ["Draft", ""],
  SUBMITTED: ["Waiting for approval", "z-badge-warning"],
  PENDING_APPROVAL: ["Waiting for approval", "z-badge-warning"],
  RETURNED: ["Sent back", "z-badge-warning"],
  APPROVED: ["Approved", "z-badge-success"],
  PAID: ["Paid", "z-badge-accent"],
  REJECTED: ["Rejected", "z-badge-danger"],
  REVERSED: ["Reversed", "z-badge-danger"],
  CANCELLED: ["Cancelled", "z-badge-danger"],
  PARTIALLY_USED: ["Partly used", "z-badge-success"],
  FULLY_USED: ["Used", "z-badge-accent"],
  CLOSED: ["Closed", "z-badge-accent"],
  DISBURSED: ["Given out", "z-badge-warning"],
  PARTIALLY_LIQUIDATED: ["Partly settled", "z-badge-warning"],
  FULLY_LIQUIDATED: ["Settled", "z-badge-success"],
  UNMATCHED: ["Not linked", "z-badge-warning"],
  MATCHED: ["Linked", "z-badge-success"],
  PERSONAL: ["Personal", ""],
};
const SUBPANELS = {
  ledger: ["Expense Ledger", "📑", "All expenses, newest first."],
  approvals: ["Approvals", "⚖️", "Expenses and spend requests waiting for a decision."],
  requests: ["Spend Requests", "📝", "Ask for approval before spending."],
  evidence: ["Receipts", "🧾", "Receipts attached to expenses, and the ones still missing."],
  cards: ["Company Cards and Advances", "💳", "Card payments to link, and cash given to staff for purchases."],
  policies: ["Expense Policies", "📜", "Spending rules set for the company."],
  integrity: ["Expense Checks", "🛡️", "Duplicate invoices, missing receipts and unsettled advances."],
};

let activeSubpanel = "overview";
let activeFilter = "ALL";
let searchQuery = "";
let loading = false;
let loaded = false;
let loadError = "";

let expenses = [];
let requests = [];
let cards = [];
let advances = [];
let policies = [];
let cafes = [];
let integrity = null;

const esc = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const rupees = (paisa) => `₹${((Number(paisa) || 0) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
const labelOf = (list, code) => list.find(([value]) => value === code)?.[1] || String(code || "").replace(/_/g, " ").toLowerCase().replace(/^./, (c) => c.toUpperCase());
const cafeLabel = (cafeId) => cafes.find((c) => c.cafeId === cafeId)?.name || cafeId || "";
const isWaiting = (row) => row.status === "SUBMITTED" || row.status === "PENDING_APPROVAL";
const totalOf = (expense) => expense.totalPaisa || Math.round((expense.amount || 0) * 100);
const isMaster = () => state.role === ROLES.MASTER;
const canRecord = () => isMaster() || state.role === ROLES.CAFE_ADMIN;
const badge = (status) => {
  const [text, tone] = STATUS[status] || [status, ""];
  return `<span class="z-badge ${tone}">${esc(text)}</span>`;
};

function normalizeSubroute(route) {
  const r = String(route || "overview").toLowerCase();
  const alias = {
    vouchers: "ledger", all: "ledger", unapproved: "approvals", pending: "approvals", emergency: "approvals",
    "pre-spend": "requests", authorisations: "requests", prs: "requests", vault: "evidence", receipts: "evidence",
    advances: "cards", "corporate-cards": "cards", rules: "policies", handoff: "integrity", audit: "integrity",
  };
  return alias[r] || r;
}

export function setExpensesActiveTab(tab) {
  activeSubpanel = normalizeSubroute(tab);
}

async function loadExpensesData(root) {
  if (loading) return;
  loading = true;
  const [cafeRes, expenseRes, requestRes, cardRes, advanceRes, policyRes] = await Promise.allSettled([
    apiGet("/cafes"),
    apiGet("/expenses?limit=200"),
    apiGet("/expenses/requests"),
    apiGet("/expenses/cards"),
    apiGet("/expenses/advances"),
    apiGet("/expenses/policies"),
  ]);
  const read = (result, key) => (result.status === "fulfilled" ? result.value?.[key] || result.value?.data?.[key] || [] : []);
  cafes = read(cafeRes, "cafes");
  expenses = read(expenseRes, "expenses");
  requests = read(requestRes, "requests");
  cards = read(cardRes, "transactions");
  advances = read(advanceRes, "advances");
  policies = read(policyRes, "policies");
  loadError = expenseRes.status === "rejected" ? expenseRes.reason?.message || "The expenses could not be loaded." : "";
  loading = false;
  loaded = true;
  refreshSubpanel(root);
}

// ─── Rendering ───────────────────────────────────────────────────────────────
export function renderExpenses(subroute) {
  if (subroute !== undefined) activeSubpanel = normalizeSubroute(subroute);
  return `
    <div class="page-enter" style="padding-bottom:40px;">
      <div class="page-header" style="display:flex;justify-content:space-between;align-items:flex-start;flex-wrap:wrap;gap:16px;margin-bottom:24px;">
        <div>
          <h1 style="font-size:26px;font-weight:700;margin:0;color:var(--ink);">Expenses</h1>
          <p style="font-size:14px;color:var(--muted);margin:4px 0 0;">Record what each café spends, attach receipts, and approve or pay.</p>
        </div>
        <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;">
          ${canRecord() ? '<button class="z-btn z-btn-primary" id="record-expense-btn" type="button">Record expense</button>' : ""}
          <button class="z-btn z-btn-secondary" id="refresh-expenses-btn" type="button">Refresh</button>
        </div>
      </div>
      ${renderCafeContextStrip()}
      <div id="expense-workspace-content">${renderActiveSubpanel()}</div>
    </div>`;
}

function renderActiveSubpanel() {
  if (!loaded) return skeleton("240px");
  if (loadError) return emptyState({ title: "Expenses could not be loaded", body: esc(loadError), actionLabel: "Try again", actionId: "expenses-retry-btn" });
  const panel = SUBPANELS[activeSubpanel];
  if (!panel) return renderOverview();
  const body = {
    ledger: renderLedger, approvals: renderApprovals, requests: renderRequests, evidence: renderEvidence,
    cards: renderCards, policies: renderPolicies, integrity: renderIntegrity,
  }[activeSubpanel]();
  return `
    <div style="display:flex;flex-direction:column;gap:16px;">
      <div class="z-card" style="display:flex;align-items:center;gap:12px;padding:12px 16px;">
        <button class="btn-back-nav" id="exp-back-to-hub-btn" type="button"><span class="back-icon">←</span><span>Back to Expenses</span></button>
        <div style="border-left:1px solid var(--line);padding-left:12px;">
          <h2 style="font-size:16px;font-weight:700;color:var(--ink);margin:0;">${panel[1]} ${panel[0]}</h2>
          <p style="font-size:12px;color:var(--muted);margin:2px 0 0;">${panel[2]}</p>
        </div>
      </div>
      ${body}
    </div>`;
}

const kpi = (label, value, note) => `
  <article class="z-card" style="padding:18px 20px;">
    <div style="font-size:12px;color:var(--muted);font-weight:700;">${label}</div>
    <div style="font-size:24px;font-weight:800;color:var(--ink);font-family:var(--font-mono);margin:8px 0 4px;">${value}</div>
    <div style="font-size:12px;color:var(--muted);">${note}</div>
  </article>`;

function renderOverview() {
  const month = today().slice(0, 7);
  const live = expenses.filter((e) => !["DRAFT", "REJECTED", "REVERSED", "CANCELLED"].includes(e.status));
  const thisMonth = live.filter((e) => String(e.businessDate).startsWith(month));
  const sum = (rows) => rows.reduce((total, row) => total + totalOf(row), 0);
  const waiting = expenses.filter(isWaiting);
  const toPay = expenses.filter((e) => e.status === "APPROVED");
  const noReceipt = live.filter((e) => !(e.evidence || []).length && e.receiptStatus !== "WAIVED");
  const unlinked = cards.filter((c) => c.matchStatus === "UNMATCHED");
  const openAdvances = advances.filter((a) => !["FULLY_LIQUIDATED", "CLOSED"].includes(a.status));
  const badges = {
    ledger: `${expenses.length} recorded`,
    approvals: `${waiting.length + requests.filter(isWaiting).length} waiting`,
    requests: `${requests.length} requests`,
    evidence: `${noReceipt.length} missing`,
    cards: `${unlinked.length + openAdvances.length} open`,
    policies: `${policies.length} set`,
    integrity: integrity ? `${integrity.issuesFound} found` : "",
  };
  const byCategory = new Map();
  for (const e of thisMonth) byCategory.set(e.category, (byCategory.get(e.category) || 0) + totalOf(e));
  const rows = [...byCategory].sort((a, b) => b[1] - a[1]);

  return `
    <div style="display:flex;flex-direction:column;gap:24px;">
      <div class="module-hub-section">
        <h3 class="module-hub-section-title">Expense workspaces</h3>
        <div class="module-tile-grid">
          ${Object.entries(SUBPANELS).filter(([id]) => id !== "integrity" || state.role !== ROLES.CAFE_ADMIN).map(([id, [title, icon, text]]) => `
            <button class="module-hub-tile" data-exp-hub-tile="${id}" type="button">
              <div class="module-tile-icon-box">${icon}</div>
              <div class="module-tile-content">
                <div class="module-tile-title-row">
                  <span class="module-tile-title">${title}</span>
                  ${badges[id] ? `<span class="module-tile-badge">${badges[id]}</span>` : ""}
                </div>
                <div class="module-tile-sub">${text}</div>
              </div>
            </button>`).join("")}
        </div>
      </div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:16px;">
        ${kpi("Spent this month", rupees(sum(thisMonth)), `${thisMonth.length} expenses`)}
        ${kpi("Waiting for approval", rupees(sum(waiting)), `${waiting.length} expenses`)}
        ${kpi("Approved, not paid yet", rupees(sum(toPay)), `${toPay.length} expenses`)}
        ${kpi("Receipts missing", String(noReceipt.length), "Expenses with no receipt attached")}
      </div>
      <div class="z-card" style="padding:18px 20px;">
        <h3 style="font-size:14px;font-weight:700;color:var(--ink);margin:0 0 12px;">This month by category</h3>
        ${rows.length ? rows.map(([category, paisa]) => `
          <div style="display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid var(--line);font-size:13px;">
            <span>${esc(labelOf(CATEGORIES, category))}</span><strong style="font-family:var(--font-mono);">${rupees(paisa)}</strong>
          </div>`).join("") : '<p style="font-size:13px;color:var(--muted);margin:0;">No expenses recorded this month.</p>'}
      </div>
    </div>`;
}

const table = (headings, rows, emptyText) => `
  <div class="table-wrap" style="overflow-x:auto;">
    <table class="z-data-table" style="width:100%;border-collapse:collapse;font-size:13px;text-align:left;">
      <thead><tr>${headings.map((h) => `<th style="padding:10px;${h.right ? "text-align:right;" : ""}">${h.label ?? h}</th>`).join("")}</tr></thead>
      <tbody>${rows.length ? rows.join("") : `<tr><td colspan="${headings.length}" style="text-align:center;padding:32px;color:var(--muted);">${emptyText}</td></tr>`}</tbody>
    </table>
  </div>`;
const cell = (html, extra = "") => `<td style="padding:10px;${extra}">${html}</td>`;
const MONEY = "text-align:right;font-weight:700;font-family:var(--font-mono);white-space:nowrap;";

function filteredExpenses() {
  const q = searchQuery.toLowerCase();
  return expenses.filter((e) => {
    if (activeFilter === "SUBMITTED" ? !isWaiting(e) : activeFilter !== "ALL" && e.status !== activeFilter) return false;
    if (!q) return true;
    return [e.expenseId, e.vendorName, labelOf(CATEGORIES, e.category), e.invoiceNumber, cafeLabel(e.cafeId), e.description]
      .some((text) => String(text || "").toLowerCase().includes(q));
  });
}

function ledgerTable() {
  return table(
    ["Number", "Category and payee", "Café", "Date", "Paid from", { label: "Amount", right: true }, "Status", ""],
    filteredExpenses().map((e) => `<tr style="border-bottom:1px solid var(--line);">
      ${cell(esc(e.expenseId), "font-weight:700;font-family:var(--font-mono);")}
      ${cell(`<div style="font-weight:600;">${esc(labelOf(CATEGORIES, e.category))}</div><div style="font-size:12px;color:var(--muted);">${esc(e.vendorName)}${e.invoiceNumber ? ` · ${esc(e.invoiceNumber)}` : ""}</div>`)}
      ${cell(esc(cafeLabel(e.cafeId)))}${cell(esc(e.businessDate))}${cell(esc(labelOf(SOURCES, e.paymentSource)))}
      ${cell(rupees(totalOf(e)), MONEY)}${cell(badge(e.status))}
      ${cell(`<button class="z-btn z-btn-sm z-btn-secondary" data-expense-open="${esc(e.expenseId)}" type="button">Open</button>`)}
    </tr>`),
    expenses.length ? "No expense matches this search." : "No expenses recorded yet."
  );
}

function renderLedger() {
  const options = [["ALL", "All"], ["SUBMITTED", "Waiting for approval"], ["RETURNED", "Sent back"], ["APPROVED", "Approved"], ["PAID", "Paid"], ["REJECTED", "Rejected"], ["REVERSED", "Reversed"]];
  return `
    <div class="z-card" style="padding:20px;">
      <div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:12px;margin-bottom:16px;">
        <input type="search" id="expense-search-input" class="z-input" aria-label="Search expenses" placeholder="Search by number, payee, category or invoice" value="${esc(searchQuery)}" style="flex:1;max-width:440px;">
        <div style="display:flex;gap:8px;">
          <select id="expense-status-filter" class="z-input" aria-label="Filter by status">
            ${options.map(([value, text]) => `<option value="${value}" ${activeFilter === value ? "selected" : ""}>${text}</option>`).join("")}
          </select>
          <button class="z-btn z-btn-secondary" id="btn-export-expenses" type="button">Export</button>
        </div>
      </div>
      <div id="expense-ledger-table">${ledgerTable()}</div>
    </div>`;
}

function renderApprovals() {
  const waiting = expenses.filter(isWaiting);
  const waitingRequests = requests.filter(isWaiting);
  const toPay = expenses.filter((e) => e.status === "APPROVED");
  const expenseRow = (e, actions) => `<tr style="border-bottom:1px solid var(--line);">
    ${cell(`<strong style="font-family:var(--font-mono);">${esc(e.expenseId)}</strong><div style="font-size:12px;color:var(--muted);">${esc(e.businessDate)}</div>`)}
    ${cell(`<div style="font-weight:600;">${esc(labelOf(CATEGORIES, e.category))}</div><div style="font-size:12px;color:var(--muted);">${esc(e.vendorName)} · ${esc(cafeLabel(e.cafeId))}</div>`)}
    ${cell(esc(e.description))}${cell((e.evidence || []).length ? "Attached" : "None")}
    ${cell(rupees(totalOf(e)), MONEY)}
    ${cell(`<div style="display:flex;gap:6px;flex-wrap:wrap;">${actions}</div>`)}
  </tr>`;
  const button = (kind, id, text, tone = "secondary") => `<button class="z-btn z-btn-sm z-btn-${tone}" data-expense-act="${kind}" data-id="${esc(id)}" type="button">${text}</button>`;
  return `
    <div class="z-card" style="padding:20px;">
      <h3 style="margin:0 0 12px;font-size:15px;">Expenses waiting (${waiting.length})</h3>
      ${table(["Number", "Category and payee", "Purpose", "Receipt", { label: "Amount", right: true }, ""],
        waiting.map((e) => expenseRow(e, isMaster()
          ? button("APPROVE", e.expenseId, "Approve", "primary") + button("RETURN", e.expenseId, "Send back") + button("REJECT", e.expenseId, "Reject")
          : button("OPEN", e.expenseId, "Open"))),
        "Nothing is waiting for approval.")}
    </div>
    <div class="z-card" style="padding:20px;">
      <h3 style="margin:0 0 12px;font-size:15px;">Spend requests waiting (${waitingRequests.length})</h3>
      ${requestTable(waitingRequests, "No spend request is waiting.")}
    </div>
    <div class="z-card" style="padding:20px;">
      <h3 style="margin:0 0 12px;font-size:15px;">Approved, still to be paid (${toPay.length})</h3>
      ${table(["Number", "Category and payee", "Purpose", "Receipt", { label: "Amount", right: true }, ""],
        toPay.map((e) => expenseRow(e, isMaster() ? button("PAY", e.expenseId, "Mark as paid", "primary") : button("OPEN", e.expenseId, "Open"))),
        "Nothing is waiting for payment.")}
    </div>`;
}

function requestTable(rows, emptyText) {
  return table(["Number", "Purpose", "Café", "Asked by", "Valid until", { label: "Estimate", right: true }, "Status", ""],
    rows.map((r) => `<tr style="border-bottom:1px solid var(--line);">
      ${cell(esc(r.requestId), "font-weight:700;font-family:var(--font-mono);")}
      ${cell(`<div style="font-weight:600;">${esc(r.purpose)}</div><div style="font-size:12px;color:var(--muted);">${esc(r.justification || r.department)}</div>`)}
      ${cell(esc(cafeLabel(r.cafeId)))}${cell(esc(r.requesterUserId))}${cell(esc(r.validUntil))}
      ${cell(rupees(r.estimatedAmountPaisa), MONEY)}${cell(badge(r.status))}
      ${cell(isMaster() && isWaiting(r) ? `<div style="display:flex;gap:6px;">
        <button class="z-btn z-btn-sm z-btn-primary" data-request-act="APPROVE" data-id="${esc(r.requestId)}" type="button">Approve</button>
        <button class="z-btn z-btn-sm z-btn-secondary" data-request-act="REJECT" data-id="${esc(r.requestId)}" type="button">Reject</button></div>` : esc(r.notes || ""))}
    </tr>`), emptyText);
}

function renderRequests() {
  return `<div class="z-card" style="padding:20px;">
    ${canRecord() ? '<div style="text-align:right;margin-bottom:12px;"><button class="z-btn z-btn-primary" id="create-request-btn" type="button">New spend request</button></div>' : ""}
    ${requestTable(requests, "No spend requests yet.")}
  </div>`;
}

function renderEvidence() {
  const rows = expenses.filter((e) => !["DRAFT", "REJECTED", "REVERSED", "CANCELLED"].includes(e.status));
  return `<div class="z-card" style="padding:20px;">
    ${table(["Number", "Payee", "Date", { label: "Amount", right: true }, "Receipt", ""],
      rows.map((e) => {
        const file = (e.evidence || [])[0];
        const receiptText = file ? esc(file.fileName) : e.receiptStatus === "MISSING" ? `Reported lost: ${esc(e.missingReceipt?.reason)}` : e.receiptStatus === "WAIVED" ? "Not needed (waived)" : "Not attached";
        const actions = file
          ? `<button class="z-btn z-btn-sm z-btn-secondary" data-receipt-open="${esc(file.documentId)}" data-name="${esc(file.fileName)}" type="button">Download</button>`
          : canRecord() && e.receiptStatus !== "WAIVED"
            ? `<button class="z-btn z-btn-sm z-btn-primary" data-receipt-add="${esc(e.expenseId)}" type="button">Attach</button>
               ${e.receiptStatus !== "MISSING" ? `<button class="z-btn z-btn-sm z-btn-secondary" data-receipt-lost="${esc(e.expenseId)}" type="button">Report lost</button>` : ""}`
            : "";
        return `<tr style="border-bottom:1px solid var(--line);">
          ${cell(esc(e.expenseId), "font-weight:700;font-family:var(--font-mono);")}${cell(esc(e.vendorName))}${cell(esc(e.businessDate))}
          ${cell(rupees(totalOf(e)), MONEY)}${cell(receiptText)}${cell(`<div style="display:flex;gap:6px;">${actions}</div>`)}</tr>`;
      }), "No expenses recorded yet.")}
  </div>`;
}

function renderCards() {
  return `
    <div class="z-card" style="padding:20px;">
      <h3 style="margin:0 0 4px;font-size:15px;">Company card payments</h3>
      <p style="margin:0 0 12px;font-size:12px;color:var(--muted);">Link each card payment to the expense it paid for.</p>
      ${table(["Card", "Date", "Shop", { label: "Amount", right: true }, "Status", ""],
        cards.map((c) => `<tr style="border-bottom:1px solid var(--line);">
          ${cell(esc(c.maskedCardNumber))}${cell(esc(c.transactionDate))}${cell(esc(c.merchantName))}${cell(rupees(c.amountPaisa), MONEY)}
          ${cell(`${badge(c.matchStatus)} ${esc(c.matchedExpenseId || "")}`)}
          ${cell(c.matchStatus === "UNMATCHED" && canRecord() ? `<button class="z-btn z-btn-sm z-btn-primary" data-card-match="${esc(c.transactionId)}" type="button">Link to expense</button>` : "")}</tr>`),
        "No card payments have been brought in. Card payments appear here once a bank feed is connected.")}
    </div>
    <div class="z-card" style="padding:20px;">
      <div style="display:flex;justify-content:space-between;gap:12px;margin-bottom:12px;">
        <div><h3 style="margin:0 0 4px;font-size:15px;">Cash advances to staff</h3>
        <p style="margin:0;font-size:12px;color:var(--muted);">Money given to someone to buy things for the café.</p></div>
        ${isMaster() ? '<button class="z-btn z-btn-primary" id="btn-disburse-advance" type="button">Give an advance</button>' : ""}
      </div>
      ${table(["Number", "Employee", "Purpose", { label: "Given", right: true }, { label: "Spent", right: true }, { label: "Returned", right: true }, "Due back", "Status", ""],
        advances.map((a) => `<tr style="border-bottom:1px solid var(--line);">
          ${cell(esc(a.advanceId), "font-weight:700;font-family:var(--font-mono);")}${cell(`${esc(a.recipientUserId)}<div style="font-size:12px;color:var(--muted);">${esc(cafeLabel(a.cafeId))}</div>`)}${cell(esc(a.purpose))}
          ${cell(rupees(a.amountPaisa), MONEY)}${cell(rupees(a.liquidatedAmountPaisa), MONEY)}${cell(rupees(a.returnedBalancePaisa), MONEY)}
          ${cell(esc(a.returnDueDate))}${cell(badge(a.status))}
          ${cell(!["FULLY_LIQUIDATED", "CLOSED"].includes(a.status) && canRecord() ? `<button class="z-btn z-btn-sm z-btn-secondary" data-advance-settle="${esc(a.advanceId)}" type="button">Settle</button>` : "")}</tr>`),
        "No advances given yet.")}
    </div>`;
}

function renderPolicies() {
  return `<div class="z-card" style="padding:20px;">
    ${isMaster() ? '<div style="text-align:right;margin-bottom:12px;"><button class="z-btn z-btn-primary" id="btn-new-policy" type="button">Add a policy</button></div>' : ""}
    ${table(["Policy", "Version", "Starts", { label: "Receipt needed above", right: true }, { label: "Purchase order needed above", right: true }],
      policies.map((p) => `<tr style="border-bottom:1px solid var(--line);">${cell(`<strong>${esc(p.policyName)}</strong><div style="font-size:12px;color:var(--muted);">${esc(p.policyId)}</div>`)}
        ${cell(esc(p.version))}${cell(esc(p.effectiveFrom))}${cell(rupees(p.receiptThresholdPaisa), MONEY)}${cell(rupees(p.poRequiredThresholdPaisa), MONEY)}</tr>`),
      "No expense policy has been set.")}
  </div>`;
}

function renderIntegrity() {
  if (!integrity) return `<div class="z-card" style="padding:20px;">${skeleton("80px")}</div>`;
  const names = {
    DUPLICATE_VENDOR_INVOICE: "Duplicate invoice", APPROVED_WITHOUT_EVIDENCE: "No receipt",
    UNMATCHED_CARD_TRANSACTION: "Card payment not linked", OVERDUE_OPERATIONAL_ADVANCE: "Advance overdue",
  };
  return `<div class="z-card" style="padding:20px;">
    <div style="display:flex;justify-content:space-between;gap:12px;margin-bottom:12px;">
      <strong>${integrity.issuesFound ? `${integrity.issuesFound} things to look at` : "No problems found"}</strong>
      <button class="z-btn z-btn-secondary" id="btn-run-integrity-audit" type="button">Check again</button>
    </div>
    ${table(["Problem", "Details"], integrity.issues.map((i) => `<tr style="border-bottom:1px solid var(--line);">
      ${cell(`<span class="z-badge ${i.severity === "CRITICAL" ? "z-badge-danger" : "z-badge-warning"}">${esc(names[i.check] || i.check)}</span>`)}${cell(esc(i.description))}</tr>`),
      "Invoices, receipts, card payments and advances were checked.")}
  </div>`;
}

// ─── Wiring ──────────────────────────────────────────────────────────────────
export function wireExpenses(container, subroute) {
  if (subroute !== undefined) activeSubpanel = normalizeSubroute(subroute);
  const root = container || document;
  root.querySelector("#record-expense-btn")?.addEventListener("click", () => openRecordExpense(root));
  root.querySelector("#refresh-expenses-btn")?.addEventListener("click", async () => {
    integrity = null;
    await loadExpensesData(root);
    if (!loadError) showToast("Expenses refreshed.", "mint");
  });
  wireSubpanel(root);
  loadExpensesData(root);
}

function refreshSubpanel(root) {
  const content = root.querySelector("#expense-workspace-content");
  if (!content) return;
  content.innerHTML = renderActiveSubpanel();
  wireSubpanel(root);
}

async function run(root, work, done) {
  try {
    await work();
    showToast(done, "mint");
    await loadExpensesData(root);
    return true;
  } catch (err) {
    showToast(err?.message || "That could not be saved. Please try again.", "coral");
    return false;
  }
}

function wireSubpanel(root) {
  const content = root.querySelector("#expense-workspace-content");
  if (!content) return;
  const on = (selector, handler) => content.querySelectorAll(selector).forEach((el) => el.addEventListener("click", () => handler(el)));

  on("#expenses-retry-btn", () => loadExpensesData(root));
  on("[data-exp-hub-tile]", (el) => navigate(`expenses/${el.dataset.expHubTile}`));
  on("#exp-back-to-hub-btn", () => navigate("expenses"));
  on("#create-request-btn", () => openSpendRequest(root));
  on("#btn-disburse-advance", () => openAdvance(root));
  on("#btn-new-policy", () => openPolicy(root));
  on("#btn-export-expenses", () => {
    const rows = filteredExpenses();
    if (!rows.length) return showToast("There are no expenses to export.", "amber");
    exportTable({
      filename: `expenses_${today()}`,
      title: "Expenses",
      columns: [
        { key: "id", label: "Number" }, { key: "date", label: "Date" }, { key: "cafe", label: "Café" },
        { key: "category", label: "Category" }, { key: "payee", label: "Payee" }, { key: "invoice", label: "Invoice" },
        { key: "source", label: "Paid from" }, { key: "amount", label: "Amount", type: "money" }, { key: "status", label: "Status" },
      ],
      rows: rows.map((e) => ({
        id: e.expenseId, date: e.businessDate, cafe: cafeLabel(e.cafeId), category: labelOf(CATEGORIES, e.category), payee: e.vendorName,
        invoice: e.invoiceNumber, source: labelOf(SOURCES, e.paymentSource), amount: totalOf(e) / 100, status: STATUS[e.status]?.[0] || e.status,
      })),
    });
  });

  content.querySelector("#expense-search-input")?.addEventListener("input", (event) => {
    searchQuery = event.target.value.trim();
    updateLedger(root, content);
  });
  content.querySelector("#expense-status-filter")?.addEventListener("change", (event) => {
    activeFilter = event.target.value;
    updateLedger(root, content);
  });
  wireOpenButtons(root, content);

  on("[data-expense-act]", async (el) => {
    const { expenseAct: action, id } = el.dataset;
    if (action === "OPEN") return openExpense(root, id);
    if (action === "PAY") {
      const reference = await askText({ title: `Mark ${id} as paid`, label: "Payment reference (optional)", required: false, okLabel: "Mark as paid" });
      if (reference === null) return;
      return run(root, () => apiPost(`/expenses/${id}/pay`, { paymentReference: reference }), `${id} marked as paid.`);
    }
    let reason = "Approved";
    if (action !== "APPROVE") {
      reason = await askText({ title: action === "RETURN" ? `Send back ${id}` : `Reject ${id}`, label: action === "RETURN" ? "What needs to be corrected?" : "Why is it rejected?", okLabel: action === "RETURN" ? "Send back" : "Reject" });
      if (reason === null) return;
    }
    const done = { APPROVE: "approved", RETURN: "sent back", REJECT: "rejected" }[action];
    return run(root, () => apiPost(`/expenses/${id}/decision`, { decision: action, reason }), `${id} ${done}.`);
  });

  on("[data-request-act]", async (el) => {
    const { requestAct: decision, id } = el.dataset;
    let reason = "";
    if (decision === "REJECT") {
      reason = await askText({ title: `Reject ${id}`, label: "Why is it rejected?", okLabel: "Reject" });
      if (reason === null) return;
    }
    await run(root, () => apiPost(`/expenses/requests/${id}/decision`, { decision, reason }), `${id} ${decision === "APPROVE" ? "approved" : "rejected"}.`);
  });

  on("[data-receipt-add]", (el) => openReceiptUpload(root, el.dataset.receiptAdd));
  on("[data-receipt-lost]", async (el) => {
    const id = el.dataset.receiptLost;
    const reason = await askText({ title: `Receipt missing for ${id}`, label: "What happened to the receipt?", okLabel: "Report lost" });
    if (reason === null) return;
    await run(root, () => apiPost(`/expenses/${id}/missing-receipt`, { reason }), "The missing receipt was recorded.");
  });
  on("[data-receipt-open]", (el) => downloadReceipt(el.dataset.receiptOpen, el.dataset.name));
  on("[data-card-match]", (el) => openCardMatch(root, el.dataset.cardMatch));
  on("[data-advance-settle]", (el) => openSettleAdvance(root, el.dataset.advanceSettle));
  on("#btn-run-integrity-audit", () => loadIntegrity(root, true));
  if (activeSubpanel === "integrity" && loaded && !integrity) loadIntegrity(root);
}

function wireOpenButtons(root, scope) {
  scope.querySelectorAll("[data-expense-open]").forEach((el) => el.addEventListener("click", () => openExpense(root, el.dataset.expenseOpen)));
}

function updateLedger(root, content) {
  const box = content.querySelector("#expense-ledger-table");
  if (!box) return;
  box.innerHTML = ledgerTable();
  wireOpenButtons(root, box);
}

async function loadIntegrity(root, announce = false) {
  try {
    integrity = await apiGet("/expenses/integrity");
    if (announce) showToast(integrity.issuesFound ? `${integrity.issuesFound} things to look at.` : "No problems found.", "mint");
  } catch (err) {
    integrity = { issuesFound: 0, issues: [] };
    showToast(err?.message || "The checks could not be run.", "coral");
  }
  refreshSubpanel(root);
}

async function downloadReceipt(documentId, name) {
  try {
    const result = await apiBlob(`/documents/${encodeURIComponent(documentId)}/download`);
    const url = URL.createObjectURL(result.blob || result);
    const link = document.createElement("a");
    link.href = url;
    link.download = name || "receipt";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  } catch (err) {
    showToast(err?.message || "The receipt could not be downloaded.", "coral");
  }
}

async function uploadReceipt(expense, file) {
  const form = new FormData();
  form.append("file", file);
  form.append("relatedModule", "EXPENSE");
  form.append("relatedRecordId", expense.expenseId);
  form.append("documentType", "RECEIPT");
  form.append("entityName", expense.vendorName || "");
  form.append("cafeId", expense.cafeId);
  const uploaded = await apiUpload("/documents/attach", form);
  const documentId = uploaded?.data?.documentId || uploaded?.data?.document?.documentId;
  await apiPost(`/expenses/${expense.expenseId}/receipt`, { documentId, fileName: file.name });
}

// ─── Forms ───────────────────────────────────────────────────────────────────
const field = (label, control) => `<label style="display:block;font-size:13px;font-weight:600;">${label}<div style="margin-top:4px;">${control}</div></label>`;
const select = (id, options, chosen) => `<select id="${id}" class="z-input" style="width:100%;">${options.map(([value, text]) => `<option value="${esc(value)}" ${value === chosen ? "selected" : ""}>${esc(text)}</option>`).join("")}</select>`;
const input = (id, type = "text", extra = "") => `<input id="${id}" type="${type}" class="z-input" style="width:100%;" ${extra}>`;
const stack = (...parts) => `<div style="display:flex;flex-direction:column;gap:14px;">${parts.join("")}</div>`;
const pair = (a, b) => `<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">${a}${b}</div>`;
const valueOf = (modal, id) => modal.querySelector(`#${id}`)?.value?.trim() || "";

function cafeField() {
  const preferred = state.currentCafeId || state.user?.primaryCafeId || cafes[0]?.cafeId;
  return field("Café", select("exp-cafe", cafes.map((c) => [c.cafeId, c.name || c.cafeId]), preferred));
}

function needCafe() {
  if (cafes.length) return false;
  showToast("Add a café first, under Administration.", "amber");
  return true;
}

function openRecordExpense(root) {
  if (needCafe()) return;
  const modal = openModal({
    title: "Record expense",
    maxWidth: "580px",
    saveLabel: "Save and send for approval",
    body: stack(
      cafeField(),
      pair(field("Category", select("exp-category", CATEGORIES)), field("Date", input("exp-date", "date", `value="${today()}" max="${today()}"`))),
      pair(field("Paid to", input("exp-payee")), field("Amount (₹)", input("exp-amount", "number", 'min="0.01" step="0.01" inputmode="decimal"'))),
      pair(field("Paid from", select("exp-source", SOURCES)), field("Invoice or bill number (optional)", input("exp-invoice"))),
      field("What was it for?", '<textarea id="exp-description" class="z-input" rows="2" style="width:100%;"></textarea>'),
      pair(field("Repeats", select("exp-repeat", [["NONE", "No"], ["WEEKLY", "Every week"], ["MONTHLY", "Every month"], ["QUARTERLY", "Every 3 months"], ["YEARLY", "Every year"]])), `<div id="exp-next-wrap" hidden>${field("Next due date", input("exp-next", "date"))}</div>`),
      renderFileUploadZone({ id: "exp-receipt", label: "Receipt (optional, can be added later)", acceptedTypes: ".pdf,.png,.jpg,.jpeg", helpText: "PDF, JPG or PNG, up to 15 MB", compact: true })
    ),
    onSave: async (el) => {
      const payee = valueOf(el, "exp-payee");
      const amount = Number(valueOf(el, "exp-amount"));
      const description = valueOf(el, "exp-description");
      if (!payee || !(amount > 0) || !description) {
        showToast("Enter who was paid, the amount, and what it was for.", "amber");
        return false;
      }
      const source = valueOf(el, "exp-source");
      const repeat = valueOf(el, "exp-repeat");
      const file = el.querySelector("#exp-receipt-dropzone")?.selectedFile;
      let expense;
      try {
        const res = await apiPost("/expenses", {
          cafeId: valueOf(el, "exp-cafe"),
          category: valueOf(el, "exp-category"),
          businessDate: valueOf(el, "exp-date") || today(),
          vendorName: payee,
          amount,
          description,
          invoiceNumber: valueOf(el, "exp-invoice"),
          paymentSource: source,
          paymentMethod: SOURCES.find(([value]) => value === source)?.[2] || "CASH",
          expenseType: source === "EMPLOYEE_FUNDS" ? "EMPLOYEE_REIMBURSEMENT" : source === "PETTY_CASH" ? "PETTY_CASH" : source === "CORPORATE_CARD" ? "CORPORATE_CARD" : "COMPANY_PAID",
          recurrence: { frequency: repeat, nextDueDate: repeat === "NONE" ? null : valueOf(el, "exp-next") || null },
        });
        expense = res.expense;
      } catch (err) {
        showToast(err?.message || "The expense could not be saved.", "coral");
        return false;
      }
      showToast(`Expense ${expense.expenseId} saved and sent for approval.`, "mint");
      if (file) {
        try {
          await uploadReceipt(expense, file);
        } catch (err) {
          showToast(`The expense is saved, but the receipt was not uploaded: ${err?.message || "please try again"}`, "coral");
        }
      }
      await loadExpensesData(root);
      return true;
    },
  });
  wireFileUploadZone(modal, { id: "exp-receipt" });
  modal.querySelector("#exp-repeat")?.addEventListener("change", (event) => {
    modal.querySelector("#exp-next-wrap").hidden = event.target.value === "NONE";
  });
}

async function openExpense(root, id) {
  let expense = expenses.find((e) => e.expenseId === id);
  try {
    expense = (await apiGet(`/expenses/${id}`)).expense || expense;
  } catch (err) {
    if (!expense) return showToast(err?.message || "The expense could not be opened.", "coral");
  }
  const line = (label, value) => (value ? `<div style="display:flex;justify-content:space-between;gap:16px;padding:8px 0;border-bottom:1px solid var(--line);"><span style="color:var(--muted);">${label}</span><span style="text-align:right;">${value}</span></div>` : "");
  const canReverse = isMaster() && ["APPROVED", "PAID"].includes(expense.status);
  const canResend = canRecord() && ["DRAFT", "RETURNED"].includes(expense.status);
  const receipt = (expense.evidence || [])[0];
  const modal = openModal({
    title: `Expense ${esc(expense.expenseId)}`,
    cancelLabel: "Close",
    body: `<div style="font-size:13px;">
      ${line("Status", badge(expense.status))}${line("Amount", `<strong>${rupees(totalOf(expense))}</strong>`)}
      ${line("Category", esc(labelOf(CATEGORIES, expense.category)))}${line("Paid to", esc(expense.vendorName))}${line("Café", esc(cafeLabel(expense.cafeId)))}
      ${line("Date", esc(expense.businessDate))}${line("Paid from", esc(labelOf(SOURCES, expense.paymentSource)))}${line("Invoice", esc(expense.invoiceNumber))}
      ${line("For", esc(expense.description))}${line("Recorded by", esc(expense.createdBy))}
      ${line("Decided by", esc(expense.decisionBy))}${line("Reason", esc(expense.decisionReason))}${line("Payment reference", esc(expense.paymentReference))}
      ${line("Reversal reason", esc(expense.reversalReason))}${line("Receipt", receipt ? esc(receipt.fileName) : "Not attached")}
      ${canReverse ? '<button class="z-btn z-btn-secondary" id="exp-reverse" type="button" style="margin-top:14px;">Reverse this expense</button>' : ""}
      ${canResend ? '<button class="z-btn z-btn-primary" id="exp-resend" type="button" style="margin-top:14px;">Send for approval</button>' : ""}
    </div>`,
  });
  modal.querySelector("#exp-reverse")?.addEventListener("click", async () => {
    const reason = await askText({ title: `Reverse ${id}`, label: "Why is it being reversed?", okLabel: "Reverse" });
    if (reason === null) return;
    if (await run(root, () => apiPost(`/expenses/${id}/reverse`, { reason }), `${id} reversed.`)) modal.close();
  });
  modal.querySelector("#exp-resend")?.addEventListener("click", async () => {
    if (await run(root, () => apiPost(`/expenses/${id}/submit`, {}), `${id} sent for approval.`)) modal.close();
  });
}

function openReceiptUpload(root, id) {
  const modal = openModal({
    title: `Receipt for ${esc(id)}`,
    saveLabel: "Upload",
    body: renderFileUploadZone({ id: "exp-receipt", label: "Receipt", acceptedTypes: ".pdf,.png,.jpg,.jpeg", helpText: "PDF, JPG or PNG, up to 15 MB" }),
    onSave: async (el) => {
      const file = el.querySelector("#exp-receipt-dropzone")?.selectedFile;
      if (!file) {
        showToast("Choose a file first.", "amber");
        return false;
      }
      return run(root, () => uploadReceipt(expenses.find((e) => e.expenseId === id), file), "Receipt attached.");
    },
  });
  wireFileUploadZone(modal, { id: "exp-receipt" });
}

function openSpendRequest(root) {
  if (needCafe()) return;
  const until = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
  openModal({
    title: "New spend request",
    saveLabel: "Send for approval",
    body: stack(
      cafeField(),
      field("What do you want to buy or pay for?", input("req-purpose")),
      pair(field("Category", select("req-category", CATEGORIES)), field("Estimated cost (₹)", input("req-amount", "number", 'min="1" step="0.01"'))),
      field("Valid until", input("req-until", "date", `value="${until}" min="${today()}"`)),
      field("Why is it needed?", '<textarea id="req-why" class="z-input" rows="3" style="width:100%;"></textarea>')
    ),
    onSave: (el) => {
      const purpose = valueOf(el, "req-purpose");
      const estimatedAmount = Number(valueOf(el, "req-amount"));
      if (!purpose || !(estimatedAmount > 0)) {
        showToast("Enter what it is for and the estimated cost.", "amber");
        return false;
      }
      return run(root, () => apiPost("/expenses/requests", {
        cafeId: valueOf(el, "exp-cafe"), department: "Operations", category: valueOf(el, "req-category"), purpose, estimatedAmount,
        validUntil: valueOf(el, "req-until") || until, justification: valueOf(el, "req-why"),
      }), "Spend request sent for approval.");
    },
  });
}

async function openAdvance(root) {
  if (needCafe()) return;
  let people = [];
  try {
    const res = await apiGet("/users");
    people = (res?.data?.users || res?.users || []).filter((u) => u.accountStatus === "ACTIVE" && u.role !== "VENDOR");
  } catch (err) {
    return showToast(err?.message || "The staff list could not be loaded.", "coral");
  }
  if (!people.length) return showToast("Add an employee first.", "amber");
  openModal({
    title: "Give a cash advance",
    saveLabel: "Record advance",
    body: stack(
      field("Employee", select("adv-user", people.map((u) => [u.userId, `${u.name} (${u.userId})`]))),
      cafeField(),
      field("What is it for?", input("adv-purpose")),
      pair(field("Amount (₹)", input("adv-amount", "number", 'min="1" step="0.01"')), field("To be settled by", input("adv-due", "date", `min="${today()}" value="${new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10)}"`)))
    ),
    onSave: (el) => {
      const purpose = valueOf(el, "adv-purpose");
      const amount = Number(valueOf(el, "adv-amount"));
      if (!purpose || !(amount > 0)) {
        showToast("Enter what it is for and the amount.", "amber");
        return false;
      }
      return run(root, () => apiPost("/expenses/advances", {
        recipientUserId: valueOf(el, "adv-user"), cafeId: valueOf(el, "exp-cafe"), purpose, amount, returnDueDate: valueOf(el, "adv-due"),
      }), "Advance recorded.");
    },
  });
}

function openSettleAdvance(root, id) {
  const advance = advances.find((a) => a.advanceId === id);
  const left = advance.amountPaisa - advance.liquidatedAmountPaisa - advance.returnedBalancePaisa;
  const used = new Set(advances.flatMap((a) => a.liquidatedExpenseIds || []));
  const options = expenses.filter((e) => e.cafeId === advance.cafeId && ["SUBMITTED", "APPROVED", "PAID"].includes(e.status) && !used.has(e.expenseId));
  openModal({
    title: `Settle ${esc(id)}`,
    saveLabel: "Settle",
    body: stack(
      `<p style="margin:0;font-size:13px;">${rupees(left)} is still to be accounted for.</p>`,
      `<fieldset style="border:1px solid var(--line);border-radius:8px;padding:10px;"><legend style="font-size:13px;font-weight:600;">Expenses paid with this money</legend>
        ${options.length ? options.map((e) => `<label style="display:block;padding:4px 0;font-size:13px;"><input type="checkbox" name="adv-expense" value="${esc(e.expenseId)}"> ${esc(e.expenseId)} · ${esc(e.vendorName)} · ${rupees(totalOf(e))}</label>`).join("") : '<span style="font-size:13px;color:var(--muted);">No expenses recorded for this café yet.</span>'}</fieldset>`,
      field("Cash returned (₹)", input("adv-returned", "number", 'min="0" step="0.01" value="0"'))
    ),
    onSave: (el) => {
      const expenseIds = [...el.querySelectorAll('[name="adv-expense"]:checked')].map((box) => box.value);
      const returned = Math.round(Number(valueOf(el, "adv-returned")) * 100) || 0;
      if (!expenseIds.length && returned <= 0) {
        showToast("Choose the expenses, or enter the cash returned.", "amber");
        return false;
      }
      return run(root, () => apiPost("/expenses/advances/liquidate", { advanceId: id, expenseIds, returnedBalancePaisa: returned }), `${id} updated.`);
    },
  });
}

async function openCardMatch(root, transactionId) {
  const txn = cards.find((c) => c.transactionId === transactionId);
  const options = expenses.filter((e) => ["SUBMITTED", "APPROVED", "PAID"].includes(e.status) && !e.relatedRecords?.cardTransactionId);
  if (!options.length) {
    const personal = await askConfirm({ title: "No expense to link", message: "There is no open expense to link. Record the expense first, or mark this card payment as personal.", okLabel: "Mark as personal" });
    if (personal) await run(root, () => apiPost("/expenses/cards/match", { transactionId, isPersonal: true }), "Marked as personal.");
    return;
  }
  const closest = [...options].sort((a, b) => Math.abs(totalOf(a) - txn.amountPaisa) - Math.abs(totalOf(b) - txn.amountPaisa));
  openModal({
    title: "Link card payment",
    saveLabel: "Link",
    body: stack(`<p style="margin:0;font-size:13px;">${esc(txn.merchantName)}, ${rupees(txn.amountPaisa)}</p>`,
      field("Expense", select("card-expense", closest.map((e) => [e.expenseId, `${e.expenseId}, ${e.vendorName}, ${rupees(totalOf(e))}`])))),
    onSave: (el) => run(root, () => apiPost("/expenses/cards/match", { transactionId, expenseId: valueOf(el, "card-expense") }), "Card payment linked."),
  });
}

function openPolicy(root) {
  openModal({
    title: "Add an expense policy",
    saveLabel: "Save policy",
    body: stack(
      field("Name", input("pol-name")),
      pair(field("Receipt needed above (₹)", input("pol-receipt", "number", 'min="0" value="500"')), field("Purchase order needed above (₹)", input("pol-po", "number", 'min="0" value="50000"'))),
      field("Starts on", input("pol-from", "date", `value="${today()}"`))
    ),
    onSave: (el) => {
      const policyName = valueOf(el, "pol-name");
      if (!policyName) {
        showToast("Enter a name for the policy.", "amber");
        return false;
      }
      return run(root, () => apiPost("/expenses/policies", {
        policyName, effectiveFrom: valueOf(el, "pol-from") || today(),
        receiptThresholdPaisa: Math.round(Number(valueOf(el, "pol-receipt")) * 100),
        poRequiredThresholdPaisa: Math.round(Number(valueOf(el, "pol-po")) * 100),
      }), "Policy saved.");
    },
  });
}
