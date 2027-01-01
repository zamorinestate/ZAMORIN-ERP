import { apiGet, apiPost, apiPatch } from "../../apiClient.js";
import { showToast, openModal, confirmAction, renderCafeContextStrip, renderChildHeader } from "../../components.js";
import { state } from "../../state.js";
import { navigate } from "../../router.js";
import { exportGrid } from "../../utils/exportFile.js";
import { askConfirm, askText } from "../../utils/dialogs.js";

let liveOrders = null;
let liveQuotes = null;
let liveAccounts = null;
let liveIntegrity = null;
let loadError = "";
let weekOffset = 0;

const canWrite = () => ["MASTER", "CAFE_ADMIN"].includes(String(state.user?.role || state.role || "").toUpperCase());
const isMaster = () => String(state.user?.role || state.role || "").toUpperCase() === "MASTER";
const money = (paisa) => `₹${((paisa || 0) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const balanceOf = (o) => Math.max(0, (o.totalPaisa || 0) - (o.settledPaisa || 0));
const isLive = (o) => !["CANCELLED", "DRAFT"].includes(o.orderStatus);
const nice = (code) => String(code || "").replaceAll("_", " ");
/** YYYY-MM-DD in India, `days` from today. */
const istDate = (days = 0) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date(Date.now() + days * 86400000));
const dayLabel = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const whereTo = (o) => {
  const d = o.deliveryLocation || {};
  return [d.building, d.floor, d.room, d.deliveryPoint, d.notes].filter(Boolean).join(", ");
};
const cafeOptions = () => cachedCafes.length
  ? cachedCafes.map((c) => `<option value="${escapeHtml(c.cafeId)}">${escapeHtml(c.name || c.cafeId)} (${escapeHtml(c.cafeId)})</option>`).join("")
  : '<option value="">No active cafés</option>';

let activeTab = "overview"; // overview | orders | quotes | schedule | accounts | credit | integrity
let activeStatusFilter = "ALL";
let searchQuery = "";

export function setDepartmentOrdersActiveTab(tab) {
  const norm = (tab || "overview").toLowerCase();
  const aliasMap = {
    "register": "orders",
    "order-register": "orders",
    "proposals": "quotes",
    "quotations": "quotes",
    "calendar": "schedule",
    "clients": "accounts",
    "settlement": "credit",
    "settlements": "credit",
    "audit": "integrity",
    "reports": "integrity",
  };
  activeTab = aliasMap[norm] || norm || "overview";
}

let cachedCafes = [];

function escapeHtml(str) {
  if (!str) return "";
  return String(str).replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[m]);
}

async function loadCafesIfEmpty() {
  if (cachedCafes.length === 0) {
    try {
      const res = await apiGet("/cafes");
      if (res?.data?.cafes && Array.isArray(res.data.cafes)) {
        cachedCafes = res.data.cafes;
      }
    } catch (e) {
      cachedCafes = [];
    }
  }
}

export function renderDepartmentOrders(subroute) {
  if (subroute !== undefined) {
    setDepartmentOrdersActiveTab(subroute);
  }
  // The server already limits a manager to their own cafés.
  const orders = liveOrders || [];

  const filtered = orders.filter((o) => {
    const matchStatus =
      activeStatusFilter === "ALL" ||
      o.orderStatus === activeStatusFilter ||
      o.fulfilmentStatus === activeStatusFilter ||
      o.creditStatus === activeStatusFilter;

    const matchSearch =
      !searchQuery ||
      (o.orderId && o.orderId.toLowerCase().includes(searchQuery.toLowerCase())) ||
      (o.institutionName && o.institutionName.toLowerCase().includes(searchQuery.toLowerCase())) ||
      (o.departmentName && o.departmentName.toLowerCase().includes(searchQuery.toLowerCase())) ||
      (o.careOfContact && o.careOfContact.toLowerCase().includes(searchQuery.toLowerCase())) ||
      (o.poNumber && o.poNumber.toLowerCase().includes(searchQuery.toLowerCase()));

    return matchStatus && matchSearch;
  });

  const live = orders.filter(isLive);
  const totalOutstanding = live.reduce((acc, o) => acc + balanceOf(o), 0);
  const totalSettled = live.reduce((acc, o) => acc + (o.settledPaisa || 0), 0);
  const today = istDate();
  const weekEnd = istDate(6);
  const upcomingCount = live.filter((o) => o.fulfilmentStatus !== "FULFILLED" && o.fulfilmentDate >= today && o.fulfilmentDate <= weekEnd).length;

  if (activeTab && activeTab !== "overview") {
    return `
      <div class="page-enter" style="max-width:1400px; margin:0 auto; padding-bottom:50px;">
        ${loadError ? `<div class="z-alert" role="alert" style="margin-bottom:14px;padding:12px;border:1px solid var(--line);border-radius:8px;color:var(--danger, #b91c1c);">${escapeHtml(loadError)}</div>` : ""}
        <div id="dept-subpanel-root">
          ${renderActiveTabContent(orders, filtered, totalOutstanding, totalSettled, upcomingCount)}
        </div>
      </div>
    `;
  }

  return `
    <div class="page-enter" style="padding-bottom: 60px;">
      <!-- Page Header -->
      <div class="page-header" style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom: 24px; flex-wrap:wrap; gap:16px;">
        <div>
          <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
            <h1 class="page-title" style="font-size:26px; font-weight:700; color:var(--ink); margin:0;">Institutional &amp; Department Orders</h1>
            
          </div>
          <p class="page-subtitle" style="font-size:14px; color:var(--muted); margin:4px 0 0;">
            Catering for colleges, offices and events: quotes, orders, delivery calendar, customer credit and payments.
          </p>
        </div>
        <div style="display:flex; gap:10px; align-items:center; flex-wrap:wrap;">
          <button class="z-btn z-btn-secondary" id="refresh-dept-btn" type="button" style="display:flex; align-items:center; gap:6px; font-weight:600;">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M23 4v6h-6M1 20v-6h6"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>
            Refresh Orders
          </button>
        </div>
      </div>

      <!-- Scope Context Banner -->
      ${renderCafeContextStrip()}

      <!-- TAB CONTENT -->
      <div id="dept-subpanel-root">
        ${renderActiveTabContent(orders, filtered, totalOutstanding, totalSettled, upcomingCount)}
      </div>
    </div>
  `;
}

function renderActiveTabContent(orders, filtered, totalOutstanding, totalSettled, upcomingCount) {
  if (activeTab === "overview") {
    return renderOverviewTab(orders, totalOutstanding, totalSettled, upcomingCount);
  }

  const submodules = {
    orders: {
      title: "Orders Register",
      icon: "📑",
      desc: "Institutional booking register, order lifecycle, items, status & delivery receipts.",
      actionsHtml: !canWrite() ? "" : `<button class="z-btn z-btn-primary z-btn-sm" id="add-dept-order-btn" type="button" style="font-size:12px; font-weight:700;">+ New Department Order</button>`
    },
    quotes: {
      title: "Requests & Quotations",
      icon: "📝",
      desc: "Institutional RFQs, catering quotes, pricing estimates & client approvals.",
      actionsHtml: ""
    },
    schedule: {
      title: "Fulfilment Schedule & Calendar",
      icon: "📅",
      desc: "Every catering order by delivery day, one week at a time.",
      actionsHtml: ""
    },
    accounts: {
      title: "Institutional Clients & Accounts",
      icon: "🏛️",
      desc: "Approved institutions, authorized signatories, billing terms and credit limits.",
      actionsHtml: ""
    },
    credit: {
      title: "Credit Ledger & Receivables Settlement",
      icon: "💳",
      desc: "Open credit tracking, advance collections, invoice status & settlement posting.",
      actionsHtml: `<button class="z-btn z-btn-ghost z-btn-sm" id="export-credit-btn" type="button" style="font-size:12px;">📑 Export Receivables</button>`
    },
    integrity: {
      title: "Checks & Reports",
      icon: "🛡️",
      desc: "Orders missing a purchase order, short deliveries and unpaid balances.",
      actionsHtml: `<button class="z-btn z-btn-ghost z-btn-sm" id="export-orders-btn" type="button" style="font-size:12px;">Export Orders</button>`
    },
  };

  const cur = submodules[activeTab] || { title: "Department Orders", icon: "📑", desc: "", actionsHtml: "" };

  let bodyHtml = "";
  switch (activeTab) {
    case "orders":
      bodyHtml = renderOrdersTab(filtered, orders.length);
      break;
    case "quotes":
      bodyHtml = renderQuotesTab();
      break;
    case "schedule":
      bodyHtml = renderScheduleTab(orders);
      break;
    case "accounts":
      bodyHtml = renderAccountsTab();
      break;
    case "credit":
      bodyHtml = renderCreditTab(orders, totalOutstanding, totalSettled);
      break;
    case "integrity":
      bodyHtml = renderIntegrityTab(orders);
      break;
    default:
      bodyHtml = renderOverviewTab(orders, totalOutstanding, totalSettled, upcomingCount);
  }

  return `
    <div style="display:flex; flex-direction:column; gap:16px;">
      ${renderChildHeader({
        parentLabel: "Institutional Orders",
        parentRoute: "dept-orders",
        childTitle: cur.title,
        icon: cur.icon,
        description: cur.desc,
        backBtnId: "dept-back-to-hub-btn",
        actionsHtml: cur.actionsHtml || ""
      })}
      <div>
        ${bodyHtml}
      </div>
    </div>
  `;
}

/** Unpaid balances by days since delivery. */
function ageing(orders) {
  const out = { notDue: 0, current: 0, mid: 0, old: 0 };
  const d30 = istDate(-30), d60 = istDate(-60), today = istDate();
  orders.filter(isLive).forEach((o) => {
    const b = balanceOf(o);
    if (o.fulfilmentDate > today) out.notDue += b;
    else if (o.fulfilmentDate >= d30) out.current += b;
    else if (o.fulfilmentDate >= d60) out.mid += b;
    else out.old += b;
  });
  return out;
}

function renderOverviewTab(orders, totalOutstanding, totalSettled, upcomingCount) {
  const age = ageing(orders);
  const today = orders.filter((o) => isLive(o) && o.fulfilmentDate === istDate());
  const deptTiles = [
    { id: "orders", icon: "📑", title: "Orders Register", subtitle: "Full institutional booking register, status tracking & delivery receipts", badge: `${orders.length} Orders`, badgeType: "success" },
    { id: "quotes", icon: "📝", title: "Requests & Quotes", subtitle: "Institutional requests, rate quotes, menu proposals & discounts", badge: "Quotes", badgeType: "accent" },
    { id: "schedule", icon: "📅", title: "Schedule & Calendar", subtitle: "Kitchen preparation calendar, dispatch slots & delivery coordination", badge: `${upcomingCount} Upcoming`, badgeType: "warning" },
    { id: "accounts", icon: "🏛️", title: "Institutional Accounts", subtitle: "Corporate clients, university departments, credit limits & contacts", badge: "Directory", badgeType: "" },
    { id: "credit", icon: "💳", title: "Credit & Settlement", subtitle: "Outstanding ledger, partial advances, invoice payments & collections", badge: "Receivables", badgeType: "warning" },
    { id: "integrity", icon: "🛡️", title: "Checks & Reports", subtitle: "Missing purchase orders, short deliveries, unpaid balances and export", badge: "Checks", badgeType: "" },
  ];

  return `
    <!-- Control Centre Button Hub Section -->
    <div class="module-hub-section" style="margin-bottom:24px;">
      <h3 class="module-hub-section-title">Department &amp; Institutional Catering Workspaces</h3>
      <div class="module-tile-grid">
        ${deptTiles.map((t) => `
          <button class="module-hub-tile" data-dept-hub-tile="${t.id}" type="button">
            <div class="module-tile-icon-box">${t.icon}</div>
            <div class="module-tile-content">
              <div class="module-tile-title-row">
                <span class="module-tile-title">${t.title}</span>
                ${t.badge ? `<span class="module-tile-badge ${t.badgeType || ""}">${t.badge}</span>` : ""}
              </div>
              <div class="module-tile-sub">${t.subtitle}</div>
            </div>
          </button>
        `).join("")}
      </div>
    </div>

    <!-- Top KPI Grid -->
    <div class="grid grid-3" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:16px;margin-bottom:20px;">
      <article class="z-card z-kpi-card" style="padding:18px;border-left:4px solid var(--warning, #f59e0b);border-radius:var(--radius-card, 12px);border:1px solid var(--line);border-left:4px solid var(--warning, #f59e0b);box-shadow:var(--shadow-xs);background:var(--surface);">
        <div class="kpi-label" style="font-size:11.5px;text-transform:uppercase;color:var(--muted);font-weight:700;letter-spacing:0.04em;">Outstanding Institutional Credit</div>
        <div class="kpi-value" style="font-size:24px;font-weight:800;color:var(--warning);margin:4px 0;font-family:var(--font-mono);">₹${(totalOutstanding / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}</div>
        <div class="kpi-trend trend-down" style="font-size:12px;color:var(--muted);">Institutional Tab Receivable</div>
      </article>
      <article class="z-card z-kpi-card" style="padding:18px;border-left:4px solid var(--success, #10b981);border-radius:var(--radius-card, 12px);border:1px solid var(--line);border-left:4px solid var(--success, #10b981);box-shadow:var(--shadow-xs);background:var(--surface);">
        <div class="kpi-label" style="font-size:11.5px;text-transform:uppercase;color:var(--muted);font-weight:700;letter-spacing:0.04em;">Received So Far</div>
        <div class="kpi-value" style="font-size:24px;font-weight:800;color:var(--success);margin:4px 0;font-family:var(--font-mono);">₹${(totalSettled / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}</div>
        <div class="kpi-trend trend-up" style="font-size:12px;color:var(--muted);">Payments recorded on orders</div>
      </article>
      <article class="z-card z-kpi-card" style="padding:18px;border-left:4px solid var(--bronze-500, #b45309);border-radius:var(--radius-card, 12px);border:1px solid var(--line);border-left:4px solid var(--bronze-500, #b45309);box-shadow:var(--shadow-xs);background:var(--surface);">
        <div class="kpi-label" style="font-size:11.5px;text-transform:uppercase;color:var(--muted);font-weight:700;letter-spacing:0.04em;">Upcoming Commitments (7 Days)</div>
        <div class="kpi-value" style="font-size:24px;font-weight:800;color:var(--ink);margin:4px 0;">${upcomingCount} Orders</div>
        <div class="kpi-trend trend-up" style="font-size:12px;color:var(--muted);">Not delivered yet</div>
      </article>
    </div>

    <!-- Operational Control Strip -->
    <div class="z-card" style="padding:14px 20px;margin-bottom:20px;background:var(--surface);border:1px solid var(--line);border-radius:var(--radius-card, 12px);box-shadow:var(--shadow-xs);display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;">
      <div style="display:flex;align-items:center;gap:8px;">
        <span style="font-size:14px;">⚡</span>
        <span style="font-size:12px;font-weight:700;text-transform:uppercase;color:var(--muted);letter-spacing:0.04em;">Operational Pulse:</span>
      </div>
      <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;">
        <span class="z-badge z-badge-accent" style="font-weight:700;font-size:11.5px;padding:4px 10px;">TODAY: ${today.length}</span>
        <span class="z-badge z-badge-neutral" style="font-weight:600;font-size:11.5px;padding:4px 10px;">NEXT 7 DAYS: ${upcomingCount}</span>
        <span class="z-badge z-badge-neutral" style="font-weight:600;font-size:11.5px;padding:4px 10px;">DRAFTS: ${orders.filter((o) => o.orderStatus === "DRAFT").length}</span>
        <span class="z-badge z-badge-success" style="font-weight:700;font-size:11.5px;padding:4px 10px;">OVER 30 DAYS: ${money(age.mid + age.old)}</span>
        <span class="z-badge z-badge-success" style="font-weight:700;font-size:11.5px;padding:4px 10px;">NO PO NUMBER: ${orders.filter((o) => isLive(o) && !o.poNumber).length}</span>
      </div>
    </div>

    <!-- 7-Day Forecasting Load & Recent Register Preview -->
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(380px,1fr));gap:20px;margin-bottom:20px;">
      <div class="z-card" style="padding:22px;border:1px solid var(--line);background:var(--surface);border-radius:var(--radius-card, 12px);box-shadow:var(--shadow-xs);">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;padding-bottom:12px;border-bottom:1px solid var(--line);">
          <div>
            <h3 style="font-size:15px;font-weight:700;margin:0 0 2px;color:var(--ink);display:flex;align-items:center;gap:6px;">
              <span>📅</span> Next 7 Days Institutional Load
            </h3>
            <p style="font-size:11.5px;color:var(--muted);margin:0;">Kitchen batch preparation &amp; scheduled dispatch slots</p>
          </div>
          <span class="z-badge z-badge-accent" style="font-weight:700;font-size:11px;">${upcomingCount} Active</span>
        </div>
        <div style="display:flex;flex-direction:column;gap:10px;">
          ${[0, 1, 2, 3, 4, 5, 6].map((n) => {
            const day = istDate(n);
            const due = orders.filter((o) => isLive(o) && o.fulfilmentDate === day);
            return `
          <div style="display:flex;justify-content:space-between;align-items:center;padding:10px 14px;border-radius:8px;border:1px ${due.length ? "solid" : "dashed"} var(--line);flex-wrap:wrap;gap:8px;">
            <div>
              <div style="font-weight:700;font-size:13px;color:${due.length ? "var(--ink)" : "var(--muted)"};">${dayLabel(day)}</div>
              ${due.map((o) => `<div style="font-size:11.5px;color:var(--muted);margin-top:2px;">${escapeHtml(o.institutionName)} (${escapeHtml(o.departmentName)})</div>`).join("")}
            </div>
            <span style="font-size:12px;color:var(--muted);">${due.length ? `${due.length} ${due.length === 1 ? "order" : "orders"} · ${money(due.reduce((a, o) => a + (o.totalPaisa || 0), 0))}` : "Nothing scheduled"}</span>
          </div>`;
          }).join("")}
        </div>
      </div>

      <div class="z-card" style="padding:22px;border:1px solid var(--line);background:var(--surface);border-radius:var(--radius-card, 12px);box-shadow:var(--shadow-xs);">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;padding-bottom:12px;border-bottom:1px solid var(--line);">
          <div>
            <h3 style="font-size:15px;font-weight:700;margin:0 0 2px;color:var(--ink);display:flex;align-items:center;gap:6px;">
              <span>🏛️</span> Active Institutional Accounts
            </h3>
            <p style="font-size:11.5px;color:var(--muted);margin:0;">Credit exposure against authorized credit ceilings</p>
          </div>
          <span class="z-badge z-badge-neutral" style="font-weight:600;font-size:11px;">Governed AR</span>
        </div>
        <div style="display:flex;flex-direction:column;gap:10px;">
          ${(liveAccounts || []).slice(0, 6).map((a) => `
          <div style="display:flex;justify-content:space-between;align-items:center;padding:12px 14px;border-radius:8px;border:1px solid var(--line);flex-wrap:wrap;gap:8px;">
            <div>
              <div style="font-weight:700;font-size:13.5px;color:var(--ink);">${escapeHtml(a.institutionName || a.accountName)}</div>
              <div style="font-size:11.5px;color:var(--muted);margin-top:2px;">${a.paymentTermsDays || 0} days to pay</div>
            </div>
            <div style="font-weight:700;font-size:13px;color:var(--ink);">${money(a.cateringOutstandingPaisa)} <span style="font-size:11px;color:var(--muted);font-weight:normal;">of ${money(a.creditLimitPaisa)}</span></div>
          </div>`).join("") || `<p style="font-size:12.5px;color:var(--muted);margin:0;">No customer accounts yet. Add one under Institutional Accounts.</p>`}
        </div>
      </div>
    </div>
  `;
}

export function wireDepartmentOrders(root, subroute) {
  loadCafesIfEmpty();
  if (subroute !== undefined) {
    setDepartmentOrdersActiveTab(subroute);
  }

  // Hub Tiles
  root.querySelectorAll("[data-dept-hub-tile]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tileId = btn.dataset.deptHubTile;
      navigate("dept-orders/" + tileId);
    });
  });

  // Back to Hub Button
  root.querySelector("#dept-back-to-hub-btn")?.addEventListener("click", () => {
    navigate("dept-orders");
  });

  // Filter buttons
  root.querySelectorAll("[data-dept-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeStatusFilter = btn.dataset.deptFilter;
      refreshDeptView(root);
    });
  });

  // Search input
  const searchInput = root.querySelector("#dept-search-input");
  if (searchInput) {
    searchInput.addEventListener("input", (e) => {
      searchQuery = e.target.value;
      refreshDeptView(root);
    });
  }

  // Refresh
  const refreshBtn = root.querySelector("#refresh-dept-btn");
  if (refreshBtn) {
    refreshBtn.addEventListener("click", () => fetchDeptOrdersFromServer(root));
  }

  // Add Order Modal
  root.querySelectorAll("#add-dept-order-btn").forEach((btn) => {
    btn.addEventListener("click", () => openNewOrderWizard(root));
  });

  // Create Quote
  root.querySelectorAll("#new-quote-btn, #create-quote-top-btn").forEach((btn) => {
    btn.addEventListener("click", () => openCreateQuoteModal(root));
  });

  // Add Client / Institution
  root.querySelectorAll("#add-client-btn, #add-client-top-btn").forEach((btn) => {
    btn.addEventListener("click", () => openAddInstitutionModal(root));
  });

  // Convert Quote to Order
  root.querySelectorAll("[data-convert-quote]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      const quoteId = e.currentTarget.dataset.convertQuote;
      openConvertQuoteModal(quoteId, root);
    });
  });

  root.querySelectorAll("[data-decline-quote]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const quoteId = btn.dataset.declineQuote;
      if (!(await askConfirm({ title: `Mark ${quoteId} as declined?`, message: "The customer said no. The quote stays on the list but can no longer become an order.", okLabel: "Mark declined" }))) return;
      try {
        await apiPost(`/department-orders/quotes/${quoteId}/decline`, { body: {} });
        showToast(`${quoteId} marked as declined.`, "mint");
        await fetchDeptOrdersFromServer(root);
      } catch (err) {
        showToast(err?.message || "The quote was not changed.", "coral");
      }
    });
  });

  root.querySelectorAll("[data-week]").forEach((btn) => {
    btn.addEventListener("click", () => {
      weekOffset = btn.dataset.week === "0" ? 0 : weekOffset + Number(btn.dataset.week);
      refreshDeptView(root);
    });
  });

  root.querySelector("#export-credit-btn")?.addEventListener("click", () => exportOrders((liveOrders || []).filter((o) => isLive(o) && balanceOf(o) > 0), "Catering unpaid balances", "catering-receivables"));
  root.querySelector("#export-orders-btn")?.addEventListener("click", () => exportOrders(liveOrders || [], "Catering orders", "catering-orders"));

  root.querySelectorAll("[data-cancel-dept]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const orderId = btn.dataset.cancelDept;
      const reason = await askText({ title: `Cancel ${orderId}`, label: "Why is it cancelled?", required: true, okLabel: "Cancel order" });
      if (!reason) return;
      try {
        await apiPost(`/department-orders/${orderId}/cancel`, { body: { reason } });
        showToast(`${orderId} cancelled.`, "mint");
        await fetchDeptOrdersFromServer(root);
      } catch (err) {
        showToast(err?.message || "The order was not cancelled.", "coral");
      }
    });
  });

  // First visit: load the real records.
  if (liveOrders === null && !loadError) fetchDeptOrdersFromServer(root, { quiet: true });

  // Order Actions
  root.querySelectorAll("[data-view-360]").forEach((btn) => {
    btn.addEventListener("click", () => openOrder360Modal(btn.dataset.view360, root));
  });

  root.querySelectorAll("[data-fulfil-dept]").forEach((btn) => {
    btn.addEventListener("click", () => openFulfilModal(btn.dataset.fulfilDept, root));
  });

  root.querySelectorAll("[data-settle-dept]").forEach((btn) => {
    btn.addEventListener("click", () => openSettleModal(btn.dataset.settleDept, root));
  });

  root.querySelectorAll("[data-print-dept]").forEach((btn) => {
    btn.addEventListener("click", () => openOrderSheetModal(btn.dataset.printDept));
  });
}

function renderOrdersTab(orders, totalCount) {
  return `
    <div class="z-card" style="padding:20px;margin-bottom:20px;">
      <!-- Search & Filters -->
      <div style="display:flex;gap:12px;flex-wrap:wrap;align-items:center;justify-content:space-between;margin-bottom:16px;">
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          ${["ALL", "CONFIRMED", "FULFILLED", "CREDIT_OPEN", "PARTIALLY_SETTLED", "SETTLED", "CANCELLED"].map(
            (status) => `
            <button class="z-btn z-btn-sm ${activeStatusFilter === status ? "z-btn-primary" : "z-btn-ghost"}" data-dept-filter="${status}" type="button">
              ${status === "ALL" ? "All Orders" : status.replace("_", " ")}
            </button>`
          ).join("")}
        </div>
        <div style="display:flex;gap:8px;align-items:center;">
          <input type="text" id="dept-search-input" class="z-input" placeholder="Search Order #, Institution, PO, C/O..." value="${escapeHtml(searchQuery)}" style="max-width:260px;" />
        </div>
      </div>

      <!-- Orders Table -->
      <div class="table-wrap" style="overflow-x:auto;width:100%;border-radius:var(--radius-sm, 6px);border:1px solid var(--line);">
        <table class="z-data-table" style="width:100%;border-collapse:collapse;font-size:12.5px;">
          <thead>
            <tr style="border-bottom:1px solid var(--line);background:var(--surface-sunken, rgba(0,0,0,0.02));text-align:left;font-size:11.5px;color:var(--muted);text-transform:uppercase;letter-spacing:0.04em;">
              <th style="padding:10px 14px;white-space:nowrap;">Order #</th>
              <th style="padding:10px 14px;">Institution &amp; Department</th>
              <th style="padding:10px 14px;white-space:nowrap;">Date &amp; Window</th>
              <th style="padding:10px 14px;">Headcount &amp; Items</th>
              <th style="padding:10px 14px;white-space:nowrap;">Amount</th>
              <th style="padding:10px 14px;white-space:nowrap;text-align:center;">Fulfilment</th>
              <th style="padding:10px 14px;white-space:nowrap;text-align:center;">Credit Status</th>
              <th style="padding:10px 14px;text-align:right;white-space:nowrap;">Actions</th>
            </tr>
          </thead>
          <tbody>
            ${
              orders.length
                ? orders
                    .map((o) => {
                      const balance = Math.max(0, (o.totalPaisa || 0) - (o.settledPaisa || 0));
                      const cancelled = o.orderStatus === "CANCELLED";
                      const isSettled = balance === 0 || o.creditStatus === "SETTLED";
                      const isFulfilled = o.fulfilmentStatus === "FULFILLED";
                      const itemsSummary = Array.isArray(o.items)
                        ? escapeHtml(o.items.map((i) => `${i.quantity}× ${i.name}`).join(", "))
                        : typeof o.items === "string"
                        ? o.items
                        : "Catering Items";

                      return `
                <tr style="border-bottom:1px solid var(--line);transition:background 120ms ease;">
                  <td style="padding:12px 14px;white-space:nowrap;vertical-align:top;">
                    <div style="font-family:var(--font-mono);font-weight:700;color:var(--bronze-600);font-size:13px;">${o.orderId}</div>
                    ${o.poNumber ? `<div style="font-size:11px;color:var(--muted);white-space:nowrap;margin-top:2px;">PO: ${escapeHtml(o.poNumber)}</div>` : ""}
                  </td>
                  <td style="padding:12px 14px;min-width:180px;vertical-align:top;">
                    <div style="font-weight:700;color:var(--ink);font-size:13.5px;">${escapeHtml(o.institutionName)}</div>
                    <div style="font-size:12px;color:var(--muted);margin-top:2px;">${escapeHtml(o.departmentName)}</div>
                    <div style="font-size:11px;color:var(--bronze-700);margin-top:2px;font-weight:600;">${o.careOfContact ? `C/O: ${escapeHtml(o.careOfContact)}` : ""}</div>
                  </td>
                  <td style="padding:12px 14px;white-space:nowrap;vertical-align:top;">
                    <div style="font-family:var(--font-mono);font-weight:600;color:var(--ink);">${o.fulfilmentDate || o.orderDate}</div>
                    <div style="font-size:11px;color:var(--muted);margin-top:2px;">${escapeHtml(o.promisedTimeWindow)}</div>
                  </td>
                  <td style="padding:12px 14px;max-width:220px;vertical-align:top;">
                    <div style="font-weight:700;color:var(--ink);">${o.headcount?.final || o.headcount?.estimated || "—"} Guests</div>
                    <div style="font-size:11.5px;color:var(--muted);margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${itemsSummary}">${itemsSummary}</div>
                  </td>
                  <td style="padding:12px 14px;white-space:nowrap;vertical-align:top;">
                    <div style="font-family:var(--font-mono);font-weight:700;color:var(--ink);font-size:13.5px;">₹${((o.totalPaisa || (o.amount ? o.amount * 100 : 0)) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}</div>
                    ${
                      balance > 0
                        ? `<div style="font-size:11px;color:var(--warning);font-weight:600;margin-top:2px;">Bal: ₹${(balance / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}</div>`
                        : `<div style="font-size:11px;color:var(--success);font-weight:600;margin-top:2px;">Paid in Full</div>`
                    }
                  </td>
                  <td style="padding:12px 14px;text-align:center;white-space:nowrap;vertical-align:top;">
                    <span class="z-badge ${isFulfilled ? "z-badge-success" : "z-badge-accent"}" style="font-size:11px;font-weight:700;">
                      ${nice(o.fulfilmentStatus || "SCHEDULED")}
                    </span>
                  </td>
                  <td style="padding:12px 14px;text-align:center;white-space:nowrap;vertical-align:top;">
                    <span class="z-badge ${isSettled ? "z-badge-success" : "z-badge-warning"}" style="font-size:11px;font-weight:700;">
                      ${cancelled ? "NOT DUE" : isSettled ? "SETTLED" : nice(o.creditStatus || "CREDIT_OPEN")}
                    </span>
                  </td>
                  <td style="padding:12px 14px;text-align:right;white-space:nowrap;vertical-align:top;">
                    <div style="display:inline-flex;gap:6px;align-items:center;">
                      <button class="z-btn z-btn-xs z-btn-ghost" data-view-360="${o.orderId}" type="button" style="padding:4px 9px;font-size:11.5px;font-weight:600;">View 360</button>
                      ${
                        !isFulfilled && !cancelled && canWrite()
                          ? `<button class="z-btn z-btn-xs z-btn-ghost" data-fulfil-dept="${o.orderId}" type="button" style="padding:4px 9px;font-size:11.5px;font-weight:600;color:var(--bronze-700);">Fulfil</button>`
                          : ""
                      }
                      ${
                        !isSettled && !cancelled
                          ? `<button class="z-btn z-btn-xs z-btn-primary" data-settle-dept="${o.orderId}" type="button" style="padding:4px 10px;font-size:11.5px;font-weight:700;">Settle</button>`
                          : ""
                      }
                      <button class="z-btn z-btn-xs z-btn-ghost" data-print-dept="${o.orderId}" type="button" style="padding:4px 9px;font-size:11.5px;font-weight:600;">Order Sheet</button>
                      ${!isFulfilled && !cancelled && !o.settledPaisa && canWrite() ? `<button class="z-btn z-btn-xs z-btn-ghost" data-cancel-dept="${o.orderId}" type="button" style="padding:4px 9px;font-size:11.5px;">Cancel</button>` : ""}
                    </div>
                  </td>
                </tr>`;
                    })
                    .join("")
                : `<tr><td colspan="8" style="text-align:center;padding:32px;color:var(--muted);">${liveOrders === null ? "Loading orders…" : totalCount ? "No orders match this filter." : "No catering orders yet."}</td></tr>`
            }
          </tbody>
        </table>
      </div>
    </div>
  `;
}

function renderQuotesTab() {
  const quotes = liveQuotes || [];
  return `
    <div class="z-card" style="padding:24px;margin-bottom:20px;">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;flex-wrap:wrap;gap:10px;">
        <div>
          <h3 style="font-size:18px;font-weight:700;margin:0 0 4px;color:var(--ink);">Institutional Quotes &amp; Enquiries</h3>
          <p style="font-size:13px;color:var(--muted);margin:0;">Formal institutional quotes with effective pricing, validity dates, and one-click order conversion.</p>
        </div>
        ${canWrite() ? `<button class="z-btn z-btn-primary" id="create-quote-top-btn" type="button" style="font-size:12.5px; font-weight:700;">+ Create Quote</button>` : ""}
      </div>

      <div class="table-wrap" style="overflow-x:auto;width:100%;border-radius:var(--radius-sm, 6px);border:1px solid var(--line);">
        <table class="z-data-table" style="width:100%;border-collapse:collapse;font-size:12.5px;">
          <thead>
            <tr style="border-bottom:1px solid var(--line);background:var(--surface-sunken, rgba(0,0,0,0.02));text-align:left;font-size:11.5px;color:var(--muted);text-transform:uppercase;letter-spacing:0.04em;">
              <th style="padding:10px 14px;white-space:nowrap;">Quote #</th>
              <th style="padding:10px 14px;">Institution &amp; Contact</th>
              <th style="padding:10px 14px;white-space:nowrap;">Valid Until</th>
              <th style="padding:10px 14px;white-space:nowrap;">Headcount</th>
              <th style="padding:10px 14px;white-space:nowrap;">Quote Amount</th>
              <th style="padding:10px 14px;white-space:nowrap;text-align:center;">Status</th>
              <th style="padding:10px 14px;text-align:right;white-space:nowrap;">Actions</th>
            </tr>
          </thead>
          <tbody>
            ${
              quotes.length === 0 ? `<tr><td colspan="7" style="text-align:center;padding:32px;color:var(--muted);">${liveQuotes === null ? "Loading quotes…" : "No quotes yet."}</td></tr>` : quotes.map((q) => `
                <tr style="border-bottom:1px solid var(--line);">
                  <td style="padding:12px 14px;font-weight:700;white-space:nowrap;">${escapeHtml(q.quoteId)}</td>
                  <td style="padding:12px 14px;min-width:180px;">
                    <div style="font-weight:700;color:var(--ink);font-size:13.5px;">${escapeHtml(q.institutionName)}</div>
                    <div style="font-size:12px;color:var(--muted);margin-top:2px;">${escapeHtml(q.departmentName)} • ${escapeHtml(q.contactName)}</div>
                  </td>
                  <td style="padding:12px 14px;white-space:nowrap;">${escapeHtml(q.validUntil)}</td>
                  <td style="padding:12px 14px;white-space:nowrap;">${q.headcount || 0} guests</td>
                  <td style="padding:12px 14px;font-weight:700;white-space:nowrap;">${money(q.totalPaisa)}${q.taxPaisa ? `<div style="font-size:11px;font-weight:400;color:var(--muted);">includes ${money(q.taxPaisa)} GST</div>` : ""}</td>
                  <td style="padding:12px 14px;text-align:center;white-space:nowrap;">
                    <span class="z-badge ${q.convertedOrderId ? "z-badge-success" : "z-badge-neutral"}">${q.convertedOrderId ? "ORDERED" : q.status === "SENT" && q.validUntil < istDate() ? "EXPIRED" : nice(q.status)}</span>
                  </td>
                  <td style="padding:12px 14px;text-align:right;white-space:nowrap;">
                    ${q.convertedOrderId
                      ? `Order ${escapeHtml(q.convertedOrderId)}`
                      : ["DRAFT", "SENT"].includes(q.status) && canWrite()
                      ? `<button class="z-btn z-btn-xs z-btn-primary" data-convert-quote="${escapeHtml(q.quoteId)}" type="button">Convert to Order</button>
                         <button class="z-btn z-btn-xs z-btn-ghost" data-decline-quote="${escapeHtml(q.quoteId)}" type="button">Declined</button>`
                      : ""}
                  </td>
                </tr>
              `).join("")
            }
          </tbody>
        </table>
      </div>
    </div>
  `;
}

function renderScheduleTab(orders) {
  const days = [0, 1, 2, 3, 4, 5, 6].map((n) => istDate(weekOffset * 7 + n));
  return `
    <div class="z-card" style="padding:22px;margin-bottom:20px;">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:18px;flex-wrap:wrap;gap:10px;">
        <h3 style="font-size:16px;font-weight:700;margin:0;color:var(--ink);">${dayLabel(days[0])} to ${dayLabel(days[6])}</h3>
        <div style="display:flex;gap:8px;">
          <button class="z-btn z-btn-sm z-btn-ghost" data-week="-1" type="button">Previous week</button>
          <button class="z-btn z-btn-sm z-btn-ghost" data-week="0" type="button">This week</button>
          <button class="z-btn z-btn-sm z-btn-ghost" data-week="1" type="button">Next week</button>
        </div>
      </div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:16px;">
        ${days.map((day) => {
          const due = orders.filter((o) => isLive(o) && o.fulfilmentDate === day);
          return `
        <div class="z-card" style="border:1px solid var(--line);padding:16px;">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
            <span style="font-weight:700;font-size:13.5px;color:var(--ink);">${dayLabel(day)}</span>
            <span class="z-badge ${due.length ? "z-badge-accent" : "z-badge-neutral"}">${due.length || "None"}</span>
          </div>
          ${due.map((o) => `
          <button type="button" data-view-360="${escapeHtml(o.orderId)}" style="display:block;width:100%;text-align:left;padding:12px;margin-bottom:8px;background:none;border-radius:8px;border:1px solid var(--line);cursor:pointer;color:inherit;">
            <div style="font-weight:700;font-size:13.5px;color:var(--ink);">${escapeHtml(o.institutionName)}</div>
            <div style="font-size:12px;color:var(--muted);margin-top:2px;">${escapeHtml(o.promisedTimeWindow)} · ${o.headcount?.final || o.headcount?.estimated || 0} guests · ${nice(o.fulfilmentStatus)}</div>
            <div style="font-size:12px;color:var(--muted);margin-top:2px;">${escapeHtml((o.items || []).map((i) => i.name).join(", "))}</div>
            ${whereTo(o) ? `<div style="font-size:12px;color:var(--muted);margin-top:2px;">${escapeHtml(whereTo(o))}</div>` : ""}
          </button>`).join("") || `<p style="font-size:12px;color:var(--muted);margin:0;">Nothing to deliver.</p>`}
        </div>`;
        }).join("")}
      </div>
    </div>
  `;
}

function renderAccountsTab() {
  const accounts = liveAccounts || [];
  return `
    <div class="z-card" style="padding:24px;margin-bottom:20px;">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;flex-wrap:wrap;gap:10px;">
        <div>
          <h3 style="font-size:18px;font-weight:700;margin:0 0 4px;color:var(--ink);">Institutional Credit Accounts</h3>
          <p style="font-size:13px;color:var(--muted);margin:0;">Governed credit limits, purchase order mandates, and billing cycle configurations.</p>
        </div>
        ${isMaster() ? `<button class="z-btn z-btn-primary" id="add-client-top-btn" type="button" style="font-size:12.5px; font-weight:700;">+ Add Institution</button>` : ""}
      </div>

      <div class="table-wrap" style="overflow-x:auto;width:100%;border-radius:var(--radius-sm, 6px);border:1px solid var(--line);">
        <table class="z-data-table" style="width:100%;border-collapse:collapse;font-size:12.5px;">
          <thead>
            <tr style="border-bottom:1px solid var(--line);background:var(--surface-sunken, rgba(0,0,0,0.02));text-align:left;font-size:11.5px;color:var(--muted);text-transform:uppercase;letter-spacing:0.04em;">
              <th style="padding:10px 14px;white-space:nowrap;">Account ID</th>
              <th style="padding:10px 14px;">Institution</th>
              <th style="padding:10px 14px;white-space:nowrap;">Credit Limit</th>
              <th style="padding:10px 14px;white-space:nowrap;">Current Exposure</th>
              <th style="padding:10px 14px;white-space:nowrap;text-align:center;">PO Required</th>
              <th style="padding:10px 14px;white-space:nowrap;">Billing Terms</th>
              <th style="padding:10px 14px;white-space:nowrap;text-align:center;">Status</th>
            </tr>
          </thead>
          <tbody>
            ${
              accounts.length === 0 ? `<tr><td colspan="7" style="text-align:center;padding:32px;color:var(--muted);">${liveAccounts === null ? "Loading accounts…" : "No customer accounts yet."}</td></tr>` : accounts.map((acc) => `
                <tr style="border-bottom:1px solid var(--line);">
                  <td style="padding:12px 14px;font-weight:700;white-space:nowrap;">${escapeHtml(acc.accountId)}</td>
                  <td style="padding:12px 14px;">
                    <div style="font-weight:700;color:var(--ink);font-size:13.5px;">${escapeHtml(acc.institutionName || acc.accountName)}</div>
                    <div style="font-size:11.5px;color:var(--muted);margin-top:2px;">${escapeHtml((acc.departments || []).map((d) => d.departmentName).join(", "))}</div>
                  </td>
                  <td style="padding:12px 14px;white-space:nowrap;">${money(acc.creditLimitPaisa)}</td>
                  <td style="padding:12px 14px;font-weight:700;white-space:nowrap;color:${acc.cateringOutstandingPaisa > acc.creditLimitPaisa ? "var(--danger, #b91c1c)" : "var(--ink)"};">${money(acc.cateringOutstandingPaisa)}</td>
                  <td style="padding:12px 14px;text-align:center;">${acc.poRequired ? "Yes" : "No"}</td>
                  <td style="padding:12px 14px;white-space:nowrap;">${{ PER_ORDER: "Each order", WEEKLY: "Every two weeks", MONTHLY: "Monthly" }[acc.defaultBillingCycle] || ""}, ${acc.paymentTermsDays || 0} days to pay</td>
                  <td style="padding:12px 14px;text-align:center;">${nice(acc.creditStatus)}</td>
                </tr>
              `).join("")
            }
          </tbody>
        </table>
      </div>
    </div>
  `;
}

function renderCreditTab(orders) {
  const age = ageing(orders);
  const unpaid = orders.filter((o) => isLive(o) && balanceOf(o) > 0).sort((a, b) => a.fulfilmentDate.localeCompare(b.fulfilmentDate));
  return `
    <div class="z-card" style="padding:22px;margin-bottom:20px;border:1px solid var(--line);background:var(--surface);border-radius:var(--radius-card, 12px);box-shadow:var(--shadow-xs);">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:18px;padding-bottom:14px;border-bottom:1px solid var(--line);flex-wrap:wrap;gap:10px;">
        <div>
          <h3 style="font-size:16px;font-weight:700;margin:0 0 3px;color:var(--ink);">Institutional Credit &amp; Receivables Ledger</h3>
          <p style="font-size:12px;color:var(--muted);margin:0;">Aging analysis, outstanding credit exposure, and recorded bank settlement postings.</p>
        </div>
        <span class="z-badge z-badge-neutral" style="font-size:11px;font-weight:600;">Real-Time AR Ledger</span>
      </div>

      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:14px;margin-bottom:20px;">
        <div class="z-card" style="padding:16px;background:var(--surface);border:1px solid var(--line);border-left:4px solid #10b981;border-radius:var(--radius-sm);box-shadow:var(--shadow-xs);">
          <div style="font-size:11.5px;color:var(--muted);text-transform:uppercase;font-weight:700;letter-spacing:0.04em;">Current (0–30 Days)</div>
          <div style="font-size:22px;font-weight:800;color:var(--ink);font-family:var(--font-mono);margin:6px 0 2px;">${money(age.current)}</div>
          <div style="font-size:11.5px;color:#10b981;font-weight:600;">Delivered in the last 30 days</div>
        </div>
        <div class="z-card" style="padding:16px;background:var(--surface);border:1px solid var(--line);border-left:4px solid #f59e0b;border-radius:var(--radius-sm);box-shadow:var(--shadow-xs);">
          <div style="font-size:11.5px;color:var(--muted);text-transform:uppercase;font-weight:700;letter-spacing:0.04em;">Aging (31–60 Days)</div>
          <div style="font-size:22px;font-weight:800;color:var(--ink);font-family:var(--font-mono);margin:6px 0 2px;">${money(age.mid)}</div>
          <div style="font-size:11.5px;color:var(--muted);">Delivered 31 to 60 days ago</div>
        </div>
        <div class="z-card" style="padding:16px;background:var(--surface);border:1px solid var(--line);border-left:4px solid #ef4444;border-radius:var(--radius-sm);box-shadow:var(--shadow-xs);">
          <div style="font-size:11.5px;color:var(--muted);text-transform:uppercase;font-weight:700;letter-spacing:0.04em;">Overdue (60+ Days)</div>
          <div style="font-size:22px;font-weight:800;color:var(--ink);font-family:var(--font-mono);margin:6px 0 2px;">${money(age.old)}</div>
          <div style="font-size:11.5px;color:var(--muted);">Delivered more than 60 days ago</div>
        </div>
      </div>
      <div class="table-wrap" style="overflow-x:auto;">
        <table class="z-data-table" style="width:100%;font-size:12.5px;">
          <thead><tr><th style="text-align:left;">Order</th><th style="text-align:left;">Institution</th><th style="text-align:left;">Delivery</th><th style="text-align:right;">Total</th><th style="text-align:right;">Balance</th><th></th></tr></thead>
          <tbody>${unpaid.map((o) => `
            <tr><td>${escapeHtml(o.orderId)}</td><td>${escapeHtml(o.institutionName)}</td><td>${escapeHtml(o.fulfilmentDate)}</td><td style="text-align:right;">${money(o.totalPaisa)}</td><td style="text-align:right;font-weight:700;">${money(balanceOf(o))}</td>
            <td style="text-align:right;"><button class="z-btn z-btn-xs z-btn-primary" data-settle-dept="${escapeHtml(o.orderId)}" type="button">Record payment</button></td></tr>`).join("") || `<tr><td colspan="6" style="text-align:center;padding:24px;color:var(--muted);">Nothing is owed.</td></tr>`}
          </tbody>
        </table>
        ${age.notDue ? `<p style="font-size:12px;color:var(--muted);">${money(age.notDue)} more is for orders not delivered yet.</p>` : ""}
      </div>
    </div>
  `;
}

function renderIntegrityTab() {
  const checks = liveIntegrity?.checks;
  if (!checks) return `<div class="z-card" style="padding:22px;">${loadError ? "The checks could not be loaded." : "Loading checks…"}</div>`;
  const rows = [
    ["Large orders without a purchase order number", "Orders over ₹10,000", checks.missingPOOrders || [], (o) => money(o.totalPaisa)],
    ["Short deliveries", "Orders delivered in part", checks.fulfilmentDiscrepancies || [], (o) => escapeHtml(o.notes)],
    ["Delivered but not fully paid", "Money still to collect", checks.overdueCreditOrders || [], (o) => money(o.balancePaisa)],
  ];
  return `
    <div class="z-card" style="padding:22px;margin-bottom:20px;">
      <p style="margin:0 0 14px;font-size:13px;color:var(--muted);">${checks.totalOrdersEvaluated} ${checks.totalOrdersEvaluated === 1 ? "order" : "orders"} checked.</p>
      ${rows.map(([title, sub, list, detail]) => `
      <div style="padding:14px 16px;border:1px solid var(--line);border-radius:10px;margin-bottom:12px;">
        <div style="display:flex;justify-content:space-between;gap:10px;">
          <div><div style="font-weight:700;color:var(--ink);">${title}</div><div style="font-size:12px;color:var(--muted);">${sub}</div></div>
          <span class="z-badge ${list.length ? "z-badge-warning" : "z-badge-success"}" style="align-self:flex-start;">${list.length || "None"}</span>
        </div>
        ${list.slice(0, 20).map((o) => `<div style="font-size:12.5px;margin-top:8px;">${escapeHtml(o.orderId)} · ${escapeHtml(o.institutionName)} · ${detail(o)}</div>`).join("")}
      </div>`).join("")}
    </div>
  `;
}

function exportOrders(rows, title, filename) {
  if (!rows.length) {
    showToast("There is nothing to export yet.", "coral");
    return;
  }
  exportGrid({
    title,
    filename,
    headers: ["Order", "Café", "Institution", "Department", "PO number", "Delivery date", "Status", "Total (₹)", "Received (₹)", "Balance (₹)"],
    rows: rows.map((o) => [o.orderId, o.cafeId, o.institutionName, o.departmentName, o.poNumber || "", o.fulfilmentDate, nice(o.orderStatus), (o.totalPaisa || 0) / 100, (o.settledPaisa || 0) / 100, isLive(o) ? balanceOf(o) / 100 : 0]),
  });
}

function openNewOrderWizard(root) {
  openModal({
    title: "Create Institutional Department Order (Wizard)",
    maxWidth: "750px",
    body: `
      <form id="new-dept-order-form" class="z-form-grid" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:14px;">
        <div class="z-field" style="grid-column:1/-1;">
          <label class="z-form-label" style="font-weight:600;font-size:12.5px;">Institution Name *</label>
          <input type="text" id="dept-institution" class="z-input" placeholder="e.g. Corporate Client" required />
        </div>
        <div class="z-field">
          <label class="z-form-label" style="font-weight:600;font-size:12.5px;">Department / Cost Centre *</label>
          <input type="text" id="dept-name" class="z-input" placeholder="e.g. Dean Office / Academic Affairs" required />
        </div>
        <div class="z-field">
          <label class="z-form-label" style="font-weight:600;font-size:12.5px;">Care Of / Authorized Representative *</label>
          <input type="text" id="dept-care-of" class="z-input" placeholder="e.g. Dr. K. S. Namboodiri" required />
        </div>
        <div class="z-field">
          <label class="z-form-label" style="font-weight:600;font-size:12.5px;">Purchase Order (PO) Number</label>
          <input type="text" id="dept-po" class="z-input" placeholder="e.g. UOC-ACAD-2026-088" />
        </div>
        <div class="z-field">
          <label class="z-form-label" style="font-weight:600;font-size:12.5px;">Café Location *</label>
          <select id="dept-cafe" class="z-input z-select" required>
            ${cafeOptions()}
          </select>
        </div>
        <div class="z-field">
          <label class="z-form-label" style="font-weight:600;font-size:12.5px;">Fulfilment Date *</label>
          <input type="date" id="dept-fulfil-date" class="z-input" value="${istDate()}" required />
        </div>
        <div class="z-field">
          <label class="z-form-label" style="font-weight:600;font-size:12.5px;">Service Time Window</label>
          <input placeholder="e.g. 10:00 - 10:30 AM" type="text" id="dept-window" class="z-input" />
        </div>
        <div class="z-field">
          <label class="z-form-label" style="font-weight:600;font-size:12.5px;">Estimated Headcount *</label>
          <input type="number" id="dept-headcount" class="z-input" min="1" value="20" required />
        </div>
        <div class="z-field">
          <label class="z-form-label" style="font-weight:600;font-size:12.5px;">Amount before GST (₹) *</label>
          <input type="number" id="dept-amount" class="z-input" min="1" placeholder="e.g. 5670" required />
        </div>
        <div class="z-field" style="grid-column:1/-1;">
          <label class="z-form-label" style="font-weight:600;font-size:12.5px;">Delivery Location Details (Building / Room)</label>
          <input type="text" id="dept-location" class="z-input" placeholder="e.g. Senate Hall, 2nd Floor, Main Administrative Building" />
        </div>
        <div class="z-field" style="grid-column:1/-1;">
          <label class="z-form-label" style="font-weight:600;font-size:12.5px;">Catering Items &amp; Instructions *</label>
          <textarea id="dept-items" class="z-input z-textarea" rows="2" placeholder="e.g. 20× Specialty Coffee, 20× Butter Croissants" required></textarea>
        </div>
      </form>
    `,
    saveLabel: "Create Institutional Order",
    onSave: async (modalEl) => {
      const institutionName = modalEl.querySelector("#dept-institution")?.value?.trim();
      const departmentName = modalEl.querySelector("#dept-name")?.value?.trim();
      const careOfContact = modalEl.querySelector("#dept-care-of")?.value?.trim();
      const poNumber = modalEl.querySelector("#dept-po")?.value?.trim();
      const cafeId = modalEl.querySelector("#dept-cafe")?.value;
      const fulfilmentDate = modalEl.querySelector("#dept-fulfil-date")?.value;
      const promisedTimeWindow = modalEl.querySelector("#dept-window")?.value?.trim();
      const headcountNum = Number(modalEl.querySelector("#dept-headcount")?.value || 20);
      const amount = Number(modalEl.querySelector("#dept-amount")?.value || 0);
      const deliveryLocationStr = modalEl.querySelector("#dept-location")?.value?.trim();
      const itemsStr = modalEl.querySelector("#dept-items")?.value?.trim();

      if (!institutionName || !departmentName || amount <= 0 || !itemsStr) {
        showToast("Institution, Department, Items, and Amount are required", "coral");
        return false;
      }

      try {
        const res = await apiPost("/department-orders", {
          body: {
            institutionName,
            departmentName,
            careOfContact,
            poNumber,
            cafeId,
            fulfilmentDate,
            promisedTimeWindow,
            headcount: { estimated: headcountNum, guaranteed: headcountNum, final: headcountNum },
            items: [
              {
                name: itemsStr,
                quantity: 1,
                unit: "package",
                unitPricePaisa: Math.round(amount * 100),
              },
            ],
            deliveryLocation: { notes: deliveryLocationStr },
          },
        });
        showToast(res?.data?.duplicateWarning ? `Order saved. ${res.data.duplicateWarning}.` : `Order ${res?.data?.order?.orderId || ""} saved for ${institutionName}.`, res?.data?.duplicateWarning ? "coral" : "mint");
        await fetchDeptOrdersFromServer(root);
        return true;
      } catch (err) {
        showToast(err.message || "Failed to create order", "coral");
        return false;
      }
    },
  });
}

function openCreateQuoteModal(root) {
  openModal({
    title: "Create Institutional Quote / Proposal",
    maxWidth: "600px",
    body: `
      <form id="create-quote-form" class="z-form-grid" style="display:grid;grid-template-columns:1fr 1fr;gap:14px;">
        <div class="z-field" style="grid-column:1/-1;">
          <label class="z-form-label" style="font-weight:600;font-size:12.5px;">Institution Name *</label>
          <input type="text" id="quote-inst" class="z-input" placeholder="e.g. Farook College Autonomous" required />
        </div>
        <div class="z-field">
          <label class="z-form-label" style="font-weight:600;font-size:12.5px;">Department *</label>
          <input type="text" id="quote-dept" class="z-input" placeholder="e.g. Postgraduate Commerce Dept" required />
        </div>
        <div class="z-field">
          <label class="z-form-label" style="font-weight:600;font-size:12.5px;">Contact Person *</label>
          <input type="text" id="quote-contact" class="z-input" placeholder="e.g. Dr. Basheer A." required />
        </div>
        <div class="z-field">
          <label class="z-form-label" style="font-weight:600;font-size:12.5px;">Café *</label>
          <select id="quote-cafe" class="z-input z-select" required>${cafeOptions()}</select>
        </div>
        <div class="z-field">
          <label class="z-form-label" style="font-weight:600;font-size:12.5px;">Contact Phone</label>
          <input type="tel" id="quote-phone" class="z-input" />
        </div>
        <div class="z-field">
          <label class="z-form-label" style="font-weight:600;font-size:12.5px;">Valid Until *</label>
          <input type="date" id="quote-valid" class="z-input" value="${istDate(14)}" required />
        </div>
        <div class="z-field">
          <label class="z-form-label" style="font-weight:600;font-size:12.5px;">Estimated Headcount *</label>
          <input type="number" id="quote-headcount" class="z-input" min="1" value="50" required />
        </div>
        <div class="z-field" style="grid-column:1/-1;">
          <label class="z-form-label" style="font-weight:600;font-size:12.5px;">Amount before GST (₹) *</label>
          <input type="number" id="quote-amount" class="z-input" min="1" placeholder="e.g. 22500" required />
        </div>
        <div class="z-field" style="grid-column:1/-1;">
          <label class="z-form-label" style="font-weight:600;font-size:12.5px;">Menu Package Description *</label>
          <textarea id="quote-items" class="z-input z-textarea" rows="2" placeholder="e.g. Executive High Tea Service with Specialty Pour-Over & Artisanal Pastries" required></textarea>
        </div>
      </form>
    `,
    saveLabel: "Save Quote",
    onSave: async (modalEl) => {
      const inst = modalEl.querySelector("#quote-inst")?.value?.trim();
      const dept = modalEl.querySelector("#quote-dept")?.value?.trim();
      const contact = modalEl.querySelector("#quote-contact")?.value?.trim();
      const validUntil = modalEl.querySelector("#quote-valid")?.value;
      const headcount = Number(modalEl.querySelector("#quote-headcount")?.value || 50);
      const amount = Number(modalEl.querySelector("#quote-amount")?.value || 0);
      const items = modalEl.querySelector("#quote-items")?.value?.trim();

      if (!inst || !dept || !contact || amount <= 0 || !items) {
        showToast("Please fill in all mandatory fields with valid values.", "coral");
        return false;
      }

      try {
        const res = await apiPost("/department-orders/quotes", {
          body: {
            cafeId: modalEl.querySelector("#quote-cafe")?.value,
            institutionName: inst,
            departmentName: dept,
            contactName: contact,
            contactPhone: modalEl.querySelector("#quote-phone")?.value?.trim(),
            validUntil: validUntil || istDate(14),
            headcount,
            items: [{ name: items, quantity: 1, unit: "package", unitPricePaisa: Math.round(amount * 100) }],
          },
        });
        showToast(`Quote ${res?.data?.quote?.quoteId || ""} saved for ${inst}.`, "mint");
        await fetchDeptOrdersFromServer(root);
        return true;
      } catch (err) {
        showToast(err?.message || "The quote was not saved.", "coral");
        return false;
      }
    },
  });
}

function openConvertQuoteModal(quoteId, root) {
  const quotes = liveQuotes || [];
  const quote = quotes.find((q) => q.quoteId === quoteId);
  if (!quote) return;

  openModal({
    title: `Convert Quote to Order — ${quote.quoteId}`,
    maxWidth: "600px",
    body: `
      <form id="convert-quote-form" class="z-form-grid" style="display:grid;grid-template-columns:1fr 1fr;gap:14px;">
        <div style="grid-column:1/-1;padding:12px 14px;background:var(--surface-sunken, rgba(0,0,0,0.02));border:1px solid var(--line);border-radius:6px;font-size:12.5px;">
          <div style="font-weight:700;color:var(--ink);font-size:13.5px;">${escapeHtml(quote.institutionName)}</div>
          <div style="color:var(--muted);margin-top:2px;">${escapeHtml(quote.departmentName)} • Contact: ${escapeHtml(quote.contactName)}</div>
          <div style="margin-top:6px;font-weight:600;color:var(--bronze-600);">Quote Amount: ${money(quote.totalPaisa)} (${quote.headcount} guests)</div>
        </div>
        <div class="z-field">
          <label class="z-form-label" style="font-weight:600;font-size:12.5px;">Purchase Order (PO) Number</label>
          <input type="text" id="convert-po" class="z-input" placeholder="From the customer, if they gave one" />
        </div>
        <div class="z-field">
          <label class="z-form-label" style="font-weight:600;font-size:12.5px;">Fulfilment Date *</label>
          <input type="date" id="convert-date" class="z-input" value="${istDate()}" required />
        </div>
        <div class="z-field">
          <label class="z-form-label" style="font-weight:600;font-size:12.5px;">Promised Time Window *</label>
          <input placeholder="e.g. 10:00 - 10:30 AM" type="text" id="convert-window" class="z-input" required />
        </div>
        <div class="z-field">
          <label class="z-form-label" style="font-weight:600;font-size:12.5px;">Café Location *</label>
          <select id="convert-cafe" class="z-input z-select" required>
            ${cafeOptions()}
          </select>
        </div>
        <div class="z-field" style="grid-column:1/-1;">
          <label class="z-form-label" style="font-weight:600;font-size:12.5px;">Delivery Location (Campus / Floor / Room)</label>
          <input type="text" id="convert-loc" class="z-input" placeholder="e.g. Main Auditorium Green Room" />
        </div>
      </form>
    `,
    saveLabel: "Confirm & Create Department Order",
    onSave: async (modalEl) => {
      const po = modalEl.querySelector("#convert-po")?.value?.trim() || "";
      const date = modalEl.querySelector("#convert-date")?.value;
      const windowTime = modalEl.querySelector("#convert-window")?.value?.trim();
      const cafeId = modalEl.querySelector("#convert-cafe")?.value || (cachedCafes[0]?.cafeId || "");
      const loc = modalEl.querySelector("#convert-loc")?.value?.trim();

      if (!date || !windowTime) {
        showToast("Please provide delivery date and service window.", "coral");
        return false;
      }

      const orderBody = {
        institutionName: quote.institutionName,
        departmentName: quote.departmentName,
        careOfContact: quote.contactName,
        poNumber: po,
        cafeId,
        fulfilmentDate: date,
        promisedTimeWindow: windowTime,
        headcount: { estimated: quote.headcount, guaranteed: quote.headcount, final: quote.headcount },
        quoteId: quote.quoteId,
        deliveryLocation: { notes: loc },
      };
      let created;
      try {
        created = await apiPost("/department-orders", { body: orderBody });
      } catch (e) {
        showToast(e?.message || "The server did not create the order. The quote was not converted.", "coral");
        return false;
      }
      const newOrderId = created?.data?.orderId || created?.orderId || created?.data?.order?.orderId || "";
      await fetchDeptOrdersFromServer(root);

      showToast(`Quote ${quote.quoteId} successfully converted to Order ${newOrderId || "(see register)"}.`, "mint");
      return true;
    },
  });
}

function openAddInstitutionModal(root) {
  openModal({
    title: "Onboard Institutional Credit Account",
    maxWidth: "600px",
    body: `
      <form id="add-inst-form" class="z-form-grid" style="display:grid;grid-template-columns:1fr 1fr;gap:14px;">
        <div class="z-field" style="grid-column:1/-1;">
          <label class="z-form-label" style="font-weight:600;font-size:12.5px;">Institution Name *</label>
          <input type="text" id="inst-name" class="z-input" placeholder="e.g. Indian Institute of Management Kozhikode" required />
        </div>
        <div class="z-field">
          <label class="z-form-label" style="font-weight:600;font-size:12.5px;">Primary Department / Division *</label>
          <input type="text" id="inst-dept" class="z-input" placeholder="e.g. Executive Education Centre" required />
        </div>
        <div class="z-field">
          <label class="z-form-label" style="font-weight:600;font-size:12.5px;">Authorized Signatory / Contact *</label>
          <input type="text" id="inst-contact" class="z-input" placeholder="e.g. Registrar Office / Dean" required />
        </div>
        <div class="z-field">
          <label class="z-form-label" style="font-weight:600;font-size:12.5px;">Contact Phone</label>
          <input type="tel" id="inst-phone" class="z-input" />
        </div>
        <div class="z-field">
          <label class="z-form-label" style="font-weight:600;font-size:12.5px;">Usual Café *</label>
          <select id="inst-cafe" class="z-input z-select" required>${cafeOptions()}</select>
        </div>
        <div class="z-field">
          <label class="z-form-label" style="font-weight:600;font-size:12.5px;">Approved Credit Limit (₹) *</label>
          <input placeholder="e.g. 150000" type="number" id="inst-credit-limit" class="z-input" min="1" step="any" required />
        </div>
        <div class="z-field">
          <label class="z-form-label" style="font-weight:600;font-size:12.5px;">Billing Cycle &amp; Terms *</label>
          <select id="inst-terms" class="z-input z-select" required>
            <option value="MONTHLY">Monthly, 30 days to pay</option>
            <option value="WEEKLY">Every two weeks, 15 days to pay</option>
            <option value="PER_ORDER">Each order, 7 days to pay</option>
          </select>
        </div>
        <div class="z-field">
          <label class="z-form-label" style="font-weight:600;font-size:12.5px;">Purchase Order Mandate *</label>
          <select id="inst-po-mandate" class="z-input z-select" required>
            <option value="YES">Mandatory (PO required before dispatch)</option>
            <option value="NO">Optional (Authorized email approval accepted)</option>
          </select>
        </div>
        <div class="z-field">
          <label class="z-form-label" style="font-weight:600;font-size:12.5px;">GSTIN / Tax ID</label>
          <input type="text" id="inst-gstin" class="z-input" placeholder="15 characters, if they have one" />
        </div>
      </form>
    `,
    saveLabel: "Activate Credit Account",
    onSave: async (modalEl) => {
      const name = modalEl.querySelector("#inst-name")?.value?.trim();
      const dept = modalEl.querySelector("#inst-dept")?.value?.trim();
      const contact = modalEl.querySelector("#inst-contact")?.value?.trim();
      const creditLimit = Number(modalEl.querySelector("#inst-credit-limit")?.value || 100000);
      const terms = modalEl.querySelector("#inst-terms")?.value || "MONTHLY";
      const poRequired = modalEl.querySelector("#inst-po-mandate")?.value === "YES";

      if (!name || !dept || !contact || creditLimit <= 0) {
        showToast("Please provide all required institution details.", "coral");
        return false;
      }

      try {
        const res = await apiPost("/department-orders/accounts", {
          body: {
            institutionName: name,
            departmentName: dept,
            contactName: contact,
            contactPhone: modalEl.querySelector("#inst-phone")?.value?.trim(),
            preferredCafeId: modalEl.querySelector("#inst-cafe")?.value,
            creditLimitPaisa: Math.round(creditLimit * 100),
            billingCycle: terms,
            poRequired,
            gstin: modalEl.querySelector("#inst-gstin")?.value?.trim(),
          },
        });
        showToast(`Account ${res?.data?.account?.accountId || ""} saved for ${name}.`, "mint");
        await fetchDeptOrdersFromServer(root);
        return true;
      } catch (err) {
        showToast(err?.message || "The account was not saved.", "coral");
        return false;
      }
    },
  });
}

function openOrder360Modal(orderId, root) {
  const orders = liveOrders || [];
  const order = orders.find((o) => o.orderId === orderId);
  if (!order) return;

  const balance = Math.max(0, (order.totalPaisa || 0) - (order.settledPaisa || 0));

  openModal({
    title: `Department Order 360 — ${order.orderId}`,
    maxWidth: "680px",
    body: `
      <div style="display:flex;flex-direction:column;gap:16px;">
        <div style="display:flex;justify-content:space-between;padding:12px;background:var(--background);border-radius:6px;">
          <div>
            <div style="font-size:16px;font-weight:700;color:var(--ink);">${escapeHtml(order.institutionName)}</div>
            <div style="font-size:13px;color:var(--muted);">${escapeHtml(order.departmentName)}</div>
            <div style="font-size:12px;color:var(--bronze-700);margin-top:2px;">Care of: ${escapeHtml(order.careOfContact) || "Not given"}</div>
          </div>
          <div style="text-align:right;">
            <div style="font-family:var(--font-mono);font-size:16px;font-weight:700;color:var(--ink);">₹${((order.totalPaisa || (order.amount ? order.amount * 100 : 0)) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}</div>
            <div style="font-size:12px;font-weight:600;color:${balance > 0 ? "var(--warning)" : "var(--success)"};">Outstanding: ₹${(balance / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}</div>
          </div>
        </div>

        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
          <div style="padding:10px;background:var(--surface);border:1px solid var(--border-color,#e2e8f0);border-radius:6px;">
            <div style="font-size:11px;color:var(--muted);text-transform:uppercase;font-weight:600;">Fulfilment Status</div>
            <div style="font-weight:700;color:var(--ink);margin-top:2px;">${order.fulfilmentStatus || "SCHEDULED"}</div>
            <div style="font-size:11px;color:var(--muted);">${order.fulfilmentDate || order.orderDate} (${escapeHtml(order.promisedTimeWindow)})</div>
          </div>
          <div style="padding:10px;background:var(--surface);border:1px solid var(--border-color,#e2e8f0);border-radius:6px;">
            <div style="font-size:11px;color:var(--muted);text-transform:uppercase;font-weight:600;">PO &amp; Authorization</div>
            <div style="font-weight:700;color:var(--ink);margin-top:2px;">${escapeHtml(order.poNumber) || "No PO number"}</div>
            <div style="font-size:11px;color:var(--muted);">Headcount: ${order.headcount?.final || 0} Guests</div>
          </div>
        </div>

        <div>
          <div style="font-weight:700;font-size:13px;margin-bottom:6px;color:var(--ink);">Catering Items:</div>
          <div style="padding:10px;background:var(--background);border-radius:6px;font-size:13px;">
            ${Array.isArray(order.items) ? order.items.map((i) => `<div>• ${i.quantity}× ${escapeHtml(i.name)} — ₹${(i.totalPaisa / 100).toLocaleString("en-IN")}</div>`).join("") : order.items || "Standard Catering Pack"}
          </div>
        </div>
      </div>
    `,
  });
}

function openFulfilModal(orderId, root) {
  openModal({
    title: `Confirm Fulfilment — ${orderId}`,
    maxWidth: "500px",
    body: `
      <form id="fulfil-form" style="display:flex;flex-direction:column;gap:14px;">
        <div class="z-field">
          <label class="z-form-label" style="font-weight:600;">Receiving Person Name *</label>
          <input type="text" id="receiving-name" class="z-input" placeholder="e.g. Dr. K. S. Namboodiri / Staff Rep" required />
        </div>
        <div class="z-field">
          <label class="z-form-label" style="font-weight:600;">Discrepancy Notes (if any)</label>
          <textarea id="discrepancy-notes" class="z-input z-textarea" rows="2" placeholder="Leave blank if fulfilled in full as requested"></textarea>
        </div>
        <label style="display:flex;gap:8px;align-items:center;font-size:13px;"><input type="checkbox" id="fulfil-partial" /> Only part of the order was delivered</label>
      </form>
    `,
    saveLabel: "Record Fulfilment",
    onSave: async (modalEl) => {
      const receivingName = modalEl.querySelector("#receiving-name")?.value?.trim();
      const notes = modalEl.querySelector("#discrepancy-notes")?.value?.trim();
      if (!receivingName) {
        showToast("Receiving contact name is required", "coral");
        return false;
      }
      try {
        await apiPost(`/department-orders/${orderId}/fulfil`, {
          body: { receivingContactName: receivingName, discrepancyNotes: notes, isPartial: Boolean(modalEl.querySelector("#fulfil-partial")?.checked) },
        });
        showToast(`Order ${orderId} marked as fulfilled!`, "mint");
        await fetchDeptOrdersFromServer(root);
        return true;
      } catch (err) {
        showToast(err.message || "Failed to confirm fulfilment", "coral");
        return false;
      }
    },
  });
}

function openSettleModal(orderId, root) {
  const orders = liveOrders || [];
  const order = orders.find((o) => o.orderId === orderId);
  const balance = order ? Math.max(0, (order.totalPaisa || 0) - (order.settledPaisa || 0)) : 0;

  openModal({
    title: `Record Institutional Settlement — ${orderId}`,
    maxWidth: "500px",
    body: `
      <form id="settle-form" style="display:flex;flex-direction:column;gap:14px;">
        <div style="padding:10px;background:var(--background);border-radius:6px;font-size:13px;">
          Outstanding Balance: <strong style="color:var(--warning);">₹${(balance / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}</strong>
        </div>
        <div class="z-field">
          <label class="z-form-label" style="font-weight:600;">Settlement Amount (₹) *</label>
          <input type="number" id="settle-amount" class="z-input" value="${balance / 100}" max="${balance / 100}" min="1" required />
        </div>
        <div class="z-field">
          <label class="z-form-label" style="font-weight:600;">Payment Method *</label>
          <select id="settle-method" class="z-input z-select" required>
            <option value="BANK_TRANSFER">Bank Transfer (NEFT / RTGS)</option>
            <option value="UPI">Institutional UPI</option>
            <option value="CHEQUE">Institutional Cheque</option>
            <option value="CASH">Cash</option>
            <option value="CREDIT_NOTE">Credit Note Offset</option>
          </select>
        </div>
        <div class="z-field">
          <label class="z-form-label" style="font-weight:600;">Transaction Reference / Cheque #</label>
          <input type="text" id="settle-ref" class="z-input" placeholder="e.g. UTR893274928" />
        </div>
      </form>
    `,
    saveLabel: "Post Settlement",
    onSave: async (modalEl) => {
      const amt = Number(modalEl.querySelector("#settle-amount")?.value || 0);
      const method = modalEl.querySelector("#settle-method")?.value;
      const ref = modalEl.querySelector("#settle-ref")?.value?.trim();

      if (amt <= 0) {
        showToast("Enter a valid settlement amount", "coral");
        return false;
      }
      try {
        await apiPost(`/department-orders/${orderId}/settle`, {
          body: { amountPaisa: Math.round(amt * 100), paymentMethod: method, paymentReference: ref },
        });
        showToast(`Settlement posted for order ${orderId}!`, "mint");
        await fetchDeptOrdersFromServer(root);
        return true;
      } catch (err) {
        showToast(err.message || "Failed to record settlement", "coral");
        return false;
      }
    },
  });
}

function openOrderSheetModal(orderId) {
  const orders = liveOrders || [];
  const order = orders.find((o) => o.orderId === orderId);
  if (!order) return;

  openModal({
    title: `Institutional Order Sheet — ${order.orderId}`,
    maxWidth: "600px",
    body: `
      <div style="border:2px dashed var(--border-color, #cbd5e1);padding:20px;background:#fff;color:#000;font-family:sans-serif;">
        <div style="text-align:center;border-bottom:1px solid #000;padding-bottom:10px;margin-bottom:12px;">
          <h2 style="margin:0;font-size:20px;font-weight:800;letter-spacing:1px;">ZAMORIN CAFÉ</h2>
          <div style="font-size:12px;font-weight:600;text-transform:uppercase;">Institutional Catering Order Sheet</div>
        </div>
        <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:10px;">
          <div><strong>Order #:</strong> ${order.orderId}</div>
          <div><strong>Date:</strong> ${order.fulfilmentDate || order.orderDate}</div>
        </div>
        <div style="font-size:12px;margin-bottom:6px;"><strong>Institution:</strong> ${escapeHtml(order.institutionName)}</div>
        <div style="font-size:12px;margin-bottom:6px;"><strong>Department:</strong> ${escapeHtml(order.departmentName)}</div>
        <div style="font-size:12px;margin-bottom:10px;"><strong>Care Of:</strong> ${escapeHtml(order.careOfContact) || "Not given"}</div>
        <div style="font-size:12px;margin-bottom:10px;"><strong>PO #:</strong> ${escapeHtml(order.poNumber) || "None"}</div>
        <div style="border-top:1px solid #000;border-bottom:1px solid #000;padding:8px 0;margin-bottom:12px;font-size:12px;">
          <strong>Items Catered:</strong><br/>
          ${Array.isArray(order.items) ? order.items.map((i) => `${i.quantity}× ${escapeHtml(i.name)}`).join("<br/>") : order.items}
        </div>
        <div style="text-align:right;font-size:14px;font-weight:700;margin-bottom:20px;">
          Total Billed: ₹${((order.totalPaisa || (order.amount ? order.amount * 100 : 0)) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}
        </div>
        <div style="display:flex;justify-content:space-between;margin-top:30px;font-size:11px;">
          <div style="border-top:1px solid #000;padding-top:4px;width:40%;text-align:center;">Prepared By (Café)</div>
          <div style="border-top:1px solid #000;padding-top:4px;width:40%;text-align:center;">Received By (Care Of)</div>
        </div>
      </div>
    `,
  });
}

function refreshDeptView(root) {
  const activeId = document.activeElement?.id || null;
  const cursorStart = document.activeElement?.selectionStart;
  const cursorEnd = document.activeElement?.selectionEnd;
  const container = root.querySelector("#view-root") || root;
  container.innerHTML = renderDepartmentOrders();
  wireDepartmentOrders(container);
  if (activeId) {
    const el = container.querySelector("#" + activeId);
    if (el) {
      el.focus();
      if (typeof cursorStart === "number" && typeof cursorEnd === "number" && el.setSelectionRange) {
        el.setSelectionRange(cursorStart, cursorEnd);
      }
    }
  }
}

async function fetchDeptOrdersFromServer(root, { quiet = false } = {}) {
  const fresh = { bypassCache: true };
  const [orders, quotes, accounts, integrity] = await Promise.allSettled([
    apiGet("/department-orders?limit=100", fresh),
    apiGet("/department-orders/quotes", fresh),
    apiGet("/department-orders/accounts", fresh),
    apiGet("/department-orders/integrity", fresh),
    loadCafesIfEmpty(),
  ]);
  if (orders.status === "fulfilled") liveOrders = orders.value?.data?.orders || [];
  if (quotes.status === "fulfilled") liveQuotes = quotes.value?.data?.quotes || [];
  if (accounts.status === "fulfilled") liveAccounts = accounts.value?.data?.accounts || [];
  if (integrity.status === "fulfilled") liveIntegrity = integrity.value?.data || null;
  const failed = [orders, quotes, accounts, integrity].find((r) => r.status === "rejected");
  loadError = failed ? failed.reason?.message || "Some catering records could not be loaded. Press Refresh to try again." : "";
  if (!root.isConnected && root !== document) return;
  refreshDeptView(root);
  if (!quiet && !failed) showToast("Catering records refreshed.", "mint");
}
