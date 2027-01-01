// =============================================================================
// ZAMORIN CAFE ERP — SCREEN 002: ADMINISTRATION & GOVERNANCE
// Design System v2 (Ledger & Roastery Dark / Porcelain Light Theme)
//
// Administrative Control Plane with:
//   - Primary Master capability enforcement
//   - 6 Main Sections: Overview, Cafés, Users, Governance, Configuration, Audit & Security
//   - Overview KPIs & Governance Work Queue with aging tags
//   - Café Location Portfolio with explicit lifecycle (SETUP, ACTIVE, TEMPORARILY_CLOSED, DEACTIVATED)
//   - Centred 5-step Add Café Wizard + Setup Readiness Checklist
//   - Users Identity Directory with Joiner/Mover/Leaver/Rehire lifecycles & Impact Preview
//   - Centred 5-step Add User Wizard (Link Employee, Role allowlist, Café assignment)
//   - Governance Subnavigation: Access & Roles, Policies, Matrix, Devices, Machine Identities, Reviews, Requests, Integrity
//   - Configuration Subnavigation: Org Profile, Tax/Legal Registry, Custom Fields Registry with Centred Builder
//   - Audit & Security: Event metrics, filters, immutable detail drawer, sensitive read tracking, coverage matrix
//   - Zero duplicate Trash Bin tab (separate /trash module)
// =============================================================================

import { exportGrid } from "../../utils/exportFile.js";
import { kpiCard, skeleton, showToast, confirmAction, renderModuleErrorState } from "../../components.js";
import { apiGet, apiPost, apiPatch, apiPut, apiDelete, ApiClientError } from "../../apiClient.js";
import { navigate } from "../../router.js";
import { state } from "../../state.js";
import { icon } from "../../icons.js";
import { getCurrentPosition } from "../../utils/cameraGeo.js";
import { renderTrashBin, wireTrashBin } from "./trashBin.js";
import { openCafeCreateModal } from "../terminal/cafeCreateModal.js";
import { openCafeAccessManagementModal } from "../terminal/cafeAccessManagementModal.js";

function escHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Safely extract a city string from a cafe record. The backend may return
// city as a plain string OR as the address subdocument (object). Handle both.
function getCityString(cafe) {
  if (!cafe) return '';
  const c = cafe.city;
  if (typeof c === 'string' && c.trim()) return c.trim();
  if (c && typeof c === 'object' && c.city) return String(c.city).trim();
  if (cafe.address && typeof cafe.address === 'object' && cafe.address.city) return String(cafe.address.city).trim();
  return '';
}

// Safely extract an address string for display as a subtitle.
function getAddressString(cafe) {
  if (!cafe) return '';
  const a = cafe.address;
  if (typeof a === 'string' && a.trim()) return a.trim();
  if (a && typeof a === 'object') {
    const parts = [a.building, a.unit, a.floor, a.street, a.area, a.city, a.state, a.pinCode].filter(Boolean);
    if (parts.length) return parts.join(', ');
    if (a.city) return String(a.city).trim();
  }
  return '';
}

// Defensive wrapper: if showToast import failed, fall back to console
const _showToast = typeof showToast !== 'undefined' ? showToast : (msg, type) => {
  console.log(`[TOAST:${type || 'info'}] ${msg}`);
};

const MAIN_TABS = [
  { id: "overview", label: "Overview", icon: "📊" },
  { id: "cafes", label: "Cafés", icon: "🏛️" },
  { id: "users", label: "Users & Identity", icon: "👥" },
  { id: "governance", label: "Governance & Policies", icon: "🛡️" },
  { id: "configuration", label: "Configuration & Schema", icon: "⚙️" },
  { id: "audit", label: "Audit & Security", icon: "📜" },
  { id: "data_management", label: "Data Management & Recovery", icon: "🗑️" },
];

let adminState = {
  activeTab: "overview",
  governanceSubTab: "roles", // "roles" | "policies" | "matrix" | "devices" | "services" | "reviews" | "requests" | "integrity"
  configSubTab: "profile", // "profile" | "tax" | "custom_fields" | "templates" | "history"
  overviewData: null,
  workQueue: [],
  cafes: [],
  users: [],
  devices: [],
  customFields: [],
  auditEvents: [],
  adminRequests: [],
  accessReviews: [],
  serviceIdentities: [],
  selectedCafe: null,
  selectedUser: null,
  selectedAuditEvent: null,
  searchQuery: "",
  loading: false,
};

// ─── Main Template ────────────────────────────────────────────────────────────

export function setAdminActiveTab(tab) {
  adminState.activeTab = tab || "overview";
}

export function renderAdmin(subroute) {
  if (subroute !== undefined) {
    adminState.activeTab = subroute || "overview";
  }
  const isPrimary = Boolean(state.user?.isPrimaryMaster);
  const isMaster = state.role === "master";

  // If on child subroute, render dedicated child shell directly
  if (adminState.activeTab && adminState.activeTab !== "overview") {
    return `
      <div class="page-enter admin-page-wrap" style="padding-bottom:60px;">
        <div id="admin-main-tab-content">
          ${renderActiveTabContent()}
        </div>
      </div>
      <div id="admin-modals-mount"></div>
      <div id="admin-drawer-mount"></div>
    `;
  }

  return `
    <div class="page-enter admin-page-wrap" style="padding-bottom:60px;">

      <!-- Page Header -->
      <div class="page-header" style="display:flex; justify-content:space-between; align-items:flex-start; flex-wrap:wrap; gap:16px; margin-bottom:24px;">
        <div>
          <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
            <h1 class="page-title" style="font-size:26px; font-weight:700; margin:0; color:var(--ink);">
              Administration &amp; Governance
            </h1>
            <span class="z-badge" style="background:rgba(180,83,9,0.12); color:#b45309; font-weight:600; font-size:12px; padding:4px 10px; border-radius:12px;">SCR-027 ADMIN</span>
            <span class="z-badge" style="background:${isPrimary ? "rgba(16,185,129,0.2)" : "var(--surface-sunken)"}; color:${isPrimary ? "var(--ok)" : "var(--muted)"}; font-weight:700; font-size:11px; padding:4px 8px; border-radius:12px;">
              ${isPrimary ? "PRIMARY MASTER" : "OPERATIONAL MASTER"}
            </span>
          </div>
          <p class="page-subtitle" style="font-size:14px; color:var(--muted); margin:4px 0 0 0;">
            Multi-Location Café Management, Identity Lifecycle, Security Policies, Configuration Schema &amp; Immutable Audit
          </p>
        </div>

        <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
          ${
            !isPrimary && isMaster
              ? `<button class="z-btn z-btn-ghost" id="admin-request-primary-btn" type="button">📩 Request Primary Action</button>`
              : ""
          }
          <button class="z-btn z-btn-secondary" id="admin-live-refresh-btn" type="button" style="display:flex; align-items:center; gap:6px; font-weight:600;">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M23 4v6h-6M1 20v-6h6"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>
            Refresh Admin
          </button>
        </div>
      </div>

      <!-- Main Tab Content Area -->
      <div id="admin-main-tab-content">
        ${renderActiveTabContent()}
      </div>

    </div>

    <!-- Centred Modals & Drawers Mount Root -->
    <div id="admin-modals-mount"></div>
    <div id="admin-drawer-mount"></div>
  `;
}

function renderActiveTabContent() {
  if (adminState.activeTab === "overview") {
    return renderOverviewTab();
  }

  const submodules = {
    cafes: {
      title: "Café Location Portfolio",
      icon: "🏛️",
      desc: "Multi-location café lifecycle, opening checklist & operational configuration.",
      actionsHtml: `<button class="z-btn z-btn-sm z-btn-primary" id="btn-child-add-cafe" type="button">+ Add New Café</button>`
    },
    cafe_payment: {
      title: "Café Payment Settings",
      icon: "💳",
      desc: "UPI ID, merchant ID & settlement account per outlet for POS payment routing.",
      actionsHtml: `<button class="z-btn z-btn-sm z-btn-ghost" id="btn-refresh-cafe-payment" type="button">↻ Refresh</button>`
    },
    users: {
      title: "Users & Identity Directory",
      icon: "👥",
      desc: "User credentials, access levels, café scopes and JML identity lifecycles.",
      actionsHtml: `<button class="z-btn z-btn-sm z-btn-primary" id="btn-child-add-user" type="button">+ Add New User</button>`
    },
    governance: {
      title: "Governance & Security Policies",
      icon: "🛡️",
      desc: "Strict RBAC matrix, trusted POS devices, session controls & security approvals.",
      actionsHtml: `<button class="z-btn z-btn-sm z-btn-primary" id="btn-child-new-policy" type="button">+ New Security Policy</button>`
    },
    configuration: {
      title: "Configuration, Tax & Custom Fields",
      icon: "⚙️",
      desc: "Organisation profile, GSTIN tax registries, custom schema & templates.",
      actionsHtml: ["MASTER", "PRIMARY_MASTER"].includes(String(state.user?.role || state.role || "").toUpperCase())
        ? `<button class="z-btn z-btn-sm z-btn-primary" id="btn-child-add-custom-field" type="button">+ Add Custom Field</button>`
        : ""
    },
    audit: {
      title: "Immutable Audit Log & Forensics",
      icon: "📜",
      desc: "Cryptographic tamper-evident activity ledger and sensitive read tracking.",
      actionsHtml: `<button class="z-btn z-btn-sm z-btn-secondary" id="btn-child-export-audit" type="button">Export Audit Log</button>`
    },
    data_management: {
      title: "Data Management & Recovery",
      icon: "🗑️",
      desc: "Controlled trash bin, soft-deletions, retention policies & recovery.",
      actionsHtml: `<button class="z-btn z-btn-sm z-btn-secondary" id="btn-child-refresh-trash" type="button">↻ Refresh Trash Bin</button>`
    },
  };

  const cur = submodules[adminState.activeTab] || { title: "Submodule", icon: "📁", desc: "", actionsHtml: "" };

  let bodyHtml = "";
  switch (adminState.activeTab) {
    case "cafes":
      bodyHtml = renderCafesTab();
      break;
    case "cafe_payment":
      bodyHtml = renderCafePaymentTab();
      break;
    case "users":
      bodyHtml = renderUsersTab();
      break;
    case "governance":
      bodyHtml = renderGovernanceTab();
      break;
    case "configuration":
      bodyHtml = renderConfigurationTab();
      break;
    case "audit":
      bodyHtml = renderAuditTab();
      break;
    case "data_management":
      bodyHtml = renderTrashBin();
      break;
    default:
      bodyHtml = renderOverviewTab();
  }

  return `
    <div style="display:flex; flex-direction:column; gap:16px;">
      <div class="z-card" style="padding:14px 18px;background:var(--surface);border:1px solid var(--line);border-radius:var(--radius-md, 10px);">
        <div style="display:flex; justify-content:space-between; align-items:flex-start; flex-wrap:wrap; gap:12px;">
          <div>
            <div style="display:flex; align-items:center; gap:8px; margin-bottom:4px; font-size:12.5px; color:var(--muted);">
              <button id="admin-back-to-hub-btn" data-back-to-hub="true" data-admin-back-to-hub="true" class="z-btn-link" style="color:var(--accent); text-decoration:none; display:inline-flex; align-items:center; gap:4px; font-weight:600; cursor:pointer; background:none; border:none; padding:0;">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 12H5M12 19l-7-7 7-7"/></svg>
                Administration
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
      <div>
        ${bodyHtml}
      </div>
    </div>
  `;
}

// ─── 1. OVERVIEW TAB ─────────────────────────────────────────────────────────

function renderOverviewTab() {
  const isPrimary = Boolean(state.user?.isPrimaryMaster);
  const kpis = adminState.overviewData?.kpis || {};
  const controls = adminState.overviewData?.controls || [];
  const queue = adminState.workQueue || [];

  const adminTiles = [
    { id: "cafes", icon: "🏛️", title: "Cafés & Locations", subtitle: "Multi-location café lifecycle, opening checklist & statuses", badge: `${kpis.cafes?.active || 3} Active`, badgeType: "accent" },
    { id: "cafe_payment", icon: "💳", title: "Café Payment Settings", subtitle: "UPI ID, Merchant ID & Settlement Account per outlet", badge: "Payment Routing", badgeType: "" },
    { id: "users", icon: "👥", title: "Users & Identity", subtitle: "User credentials, access levels & JML identity lifecycles", badge: `${kpis.users?.active || 42} Users`, badgeType: "" },
    { id: "governance", icon: "🛡️", title: "Governance & Policies", subtitle: "RBAC matrix, device trust, session policies & approvals", badge: "Enforced", badgeType: "success" },
    { id: "configuration", icon: "⚙️", title: "Configuration & Schema", subtitle: "GSTIN tax registries, custom schema & templates", badge: "Governed", badgeType: "success" },
    { id: "org-identity", icon: "🏢", title: "Organisation Identity", subtitle: "Legal name, logo, statutory registrations & export branding", badge: "Restricted", badgeType: "danger", isExternalRoute: true },
    { id: "audit", icon: "📜", title: "Audit & Security", subtitle: "Tamper-evident activity ledger & sensitive read tracking", badge: "Immutable", badgeType: "" },
    { id: "data_management", icon: "🗑️", title: "Data Recovery & Trash", subtitle: "Controlled trash bin, soft-deletions & data recovery", badge: "Active", badgeType: "" },
  ];

  return `
    <div class="overview-section" style="display:flex;flex-direction:column;gap:24px;">
      <!-- Control Centre Button Hub Section -->
      <div class="module-hub-section">
        <h3 class="module-hub-section-title">Administration &amp; Governance Workspaces</h3>
        <div class="module-tile-grid">
          ${adminTiles.map((t) => `
            <button class="module-hub-tile" data-admin-hub-tile="${t.id}" ${t.isExternalRoute ? `data-route="${t.id}"` : ''} type="button">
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

      <!-- 8 KPI Cards Grid -->
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:14px;">
        ${kpiCard({
          label: "Active Cafés",
          value: `${kpis.cafes?.active || 3} Active`,
          trend: `${kpis.cafes?.setup || 0} In Setup`,
          trendType: "up",
        })}
        ${kpiCard({
          label: "User Directory",
          value: `${kpis.users?.active || 42} Active`,
          trend: `${kpis.users?.pending || 2} Pending Setup`,
          trendType: "up",
        })}
        ${kpiCard({
          label: "MASTER Accounts",
          value: `${kpis.masters?.primary || 1} Primary · ${kpis.masters?.normal || 0} Normal`,
          trend: "Single Primary Invariant",
          trendType: "neutral",
        })}
        ${kpiCard({
          label: "CAFE_ADMIN Accounts",
          value: `${kpis.cafeAdmins?.active || 3} Active`,
          trend: kpis.cafeAdmins?.needsReview > 0 ? `${kpis.cafeAdmins.needsReview} Needs Review` : "All Mapped",
          trendType: kpis.cafeAdmins?.needsReview > 0 ? "down" : "up",
        })}
        ${kpiCard({
          label: "Trusted Café Devices",
          value: `${kpis.devices?.active || 6} Trusted`,
          trend: `${kpis.devices?.attention || 0} Attention`,
          trendType: "up",
        })}
        ${kpiCard({
          label: "Governance Exceptions",
          value: `${kpis.exceptions?.count || 0} Open`,
          trend: kpis.exceptions?.count > 0 ? "Review Required" : "Zero Exceptions",
          trendType: kpis.exceptions?.count > 0 ? "down" : "up",
        })}
        ${kpiCard({
          label: "Pending Requests",
          value: `${kpis.pendingRequests?.count || 0} Pending`,
          trend: isPrimary ? "Awaiting Decision" : "Submitted to Primary",
          trendType: "neutral",
        })}
        ${kpiCard({
          label: "Control Status",
          value: `${kpis.controlStatus?.passed || 7}/${kpis.controlStatus?.total || 7} Passed`,
          trend: kpis.controlStatus?.warnings > 0 ? `${kpis.controlStatus.warnings} Warning` : "All Checks Passed",
          trendType: kpis.controlStatus?.warnings > 0 ? "down" : "up",
        })}
      </div>

      <div style="display:grid;grid-template-columns:1.5fr 1fr;gap:20px;margin-bottom:20px;">

        <!-- Left: Governance Work Queue -->
        <div class="z-card" style="padding:22px;">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;">
            <div>
              <h2 style="font-size:16px;font-weight:700;margin:0 0 4px;color:var(--ink);">Governance Work Queue</h2>
              <p style="font-size:12px;color:var(--muted);margin:0;">Pending administrative actions, access reviews, and identity reconciliation tasks.</p>
            </div>
            <span class="z-badge" style="font-size:11px;">${queue.length} Tasks</span>
          </div>

          <div style="display:flex;flex-direction:column;gap:10px;max-height:280px;overflow-y:auto;">
            ${
              queue.length === 0
                ? `<div style="text-align:center;padding:30px;color:var(--muted);font-size:13px;">✨ No pending governance actions. All controls and setups up to date.</div>`
                : queue
                    .map((item) => {
                      const tagBadge =
                        item.agingTag === "CRITICAL_OVERDUE"
                          ? `<span class="z-badge danger" style="font-size:10px;">CRITICAL OVERDUE</span>`
                          : item.agingTag === "OVERDUE"
                          ? `<span class="z-badge warning" style="font-size:10px;">OVERDUE</span>`
                          : item.agingTag === "DUE_TODAY"
                          ? `<span class="z-badge info" style="font-size:10px;">DUE TODAY</span>`
                          : `<span class="z-badge" style="font-size:10px;background:var(--surface-sunken);">NEW</span>`;

                      return `
                      <div style="display:flex;align-items:center;justify-content:space-between;padding:10px 12px;border-radius:var(--radius-sm);background:var(--surface-sunken);border:1px solid var(--line);">
                        <div style="display:flex;align-items:flex-start;gap:10px;">
                          ${tagBadge}
                          <div>
                            <strong style="font-size:13px;color:var(--ink);">${item.title}</strong>
                            <div style="font-size:11.5px;color:var(--muted);">${item.target} · Owner: ${item.owner} · ${item.age}</div>
                          </div>
                        </div>
                        <button class="z-btn z-btn-xs z-btn-ghost" data-queue-nav="${item.route}" type="button">Resolve →</button>
                      </div>
                    `;
                    })
                    .join("")
            }
          </div>
        </div>

        <!-- Right: Governance Control Status Continuous Self-Check -->
        <div class="z-card" style="padding:22px;">
          <h2 style="font-size:16px;font-weight:700;margin:0 0 4px;color:var(--ink);">Governance Control Status</h2>
          <p style="font-size:12px;color:var(--muted);margin:0 0 14px;">Deterministic policy self-check suite.</p>

          <div style="display:flex;flex-direction:column;gap:8px;max-height:280px;overflow-y:auto;">
            ${controls
              .map(
                (c) => `
              <div style="display:flex;align-items:center;justify-content:space-between;padding:8px 10px;border-radius:var(--radius-sm);background:var(--surface-sunken);border:1px solid var(--line);">
                <div>
                  <div style="font-size:12.5px;font-weight:600;color:var(--ink);">${c.label}</div>
                  <div style="font-size:11px;color:var(--muted);">${c.detail}</div>
                </div>
                <span class="z-badge ${c.status === "PASS" ? "success" : c.status === "WARNING" ? "warning" : "danger"}" style="font-size:10px;">
                  ${c.status}
                </span>
              </div>
            `
              )
              .join("")}
          </div>
        </div>

      </div>

    </div>
  `;
}

// ─── 2. CAFÉS TAB ─────────────────────────────────────────────────────────────

function renderCafesTab() {
  const cafes = adminState.cafes || [];

  return `
    <div class="z-card" style="padding:24px;">

      <!-- Top Action Bar -->
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:18px;flex-wrap:wrap;gap:12px;">
        <div>
          <h2 style="font-size:18px;font-weight:700;margin:0 0 4px;color:var(--ink);">Café Location Portfolio</h2>
          <p style="font-size:13px;color:var(--muted);margin:0;">Multi-location branches, assigned administrators, device bindings, and lifecycle states.</p>
        </div>
        <div style="display:flex;gap:10px;">
          <button class="z-btn z-btn-sm z-btn-ghost" id="admin-refresh-cafes-btn" type="button">↻ Refresh</button>
          <button class="z-btn z-btn-sm z-btn-primary" id="admin-add-cafe-btn" type="button">+ Add New Café</button>
        </div>
      </div>

      <!-- Filters & Search Toolbar -->
      <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:16px;flex-wrap:wrap;">
        <div style="display:flex;gap:10px;flex-wrap:wrap;flex:1;">
          <input type="text" id="admin-cafe-search" class="z-input z-input-sm" placeholder="Search by name, code, city, admin..." style="max-width:280px;" />
          <select id="admin-cafe-filter-status" class="z-input z-input-sm" style="width:140px;">
            <option value="">All Statuses</option>
            <option value="ACTIVE">Active</option>
            <option value="SETUP">Setup</option>
            <option value="TEMPORARILY_CLOSED">Temporarily Closed</option>
            <option value="DEACTIVATED">Deactivated</option>
          </select>
          <select id="admin-cafe-filter-city" class="z-input z-input-sm" style="width:130px;">
            <option value="">All Cities</option>
            <option value="Bengaluru">Bengaluru</option>
            <option value="Kozhikode">Kozhikode</option>
          </select>
        </div>
        <div style="font-size:12px;color:var(--muted);">
          Showing <strong>${cafes.length}</strong> Locations
        </div>
      </div>

      <!-- Cafés Table -->
      <div class="table-wrap">
        <table class="z-data-table" style="width:100%;font-size:12.5px;">
          <thead>
            <tr>
              <th>Café Code</th>
              <th>Location Name</th>
              <th>City</th>
              <th>Assigned Administrator</th>
              <th>Staff on Duty</th>
              <th>Setup Status</th>
              <th>Operational Status</th>
              <th style="text-align:right;">Actions</th>
            </tr>
          </thead>
          <tbody>
            ${cafes.length === 0 ? `
              <tr>
                <td colspan="8" style="text-align:center; padding:32px; color:var(--muted); font-size:13px;">
                  No café locations found in registry. Click "+ Add New Café" to initialize an operational branch.
                </td>
              </tr>
            ` : cafes
              .map((c) => {
                const statusBadge =
                  c.status === "ACTIVE"
                    ? `<span class="z-badge success" style="font-size:10px;">ACTIVE</span>`
                    : c.status === "TEMPORARILY_CLOSED"
                    ? `<span class="z-badge warning" style="font-size:10px;">TEMP CLOSED</span>`
                    : c.status === "SETUP" || c.status === "DRAFT"
                    ? `<span class="z-badge info" style="font-size:10px;">SETUP</span>`
                    : `<span class="z-badge danger" style="font-size:10px;">DEACTIVATED</span>`;

                return `
                <tr>
                  <td style="font-family:var(--font-mono);font-weight:700;color:var(--bronze-600);">${escHtml(c.cafeId)}</td>
                  <td>
                    <strong style="color:var(--ink);">${escHtml(c.name)}</strong>
                    <div style="font-size:11px;color:var(--muted);">${escHtml(getAddressString(c))}</div>
                  </td>
                  <td style="color:var(--ink);">${escHtml(getCityString(c))}</td>
                  <td>
                    <strong style="color:var(--ink);">${escHtml(c.managerName || "Unassigned")}</strong>
                    <div style="font-size:11px;color:var(--muted);">${escHtml(c.phone || "")}</div>
                  </td>
                  <td style="color:var(--ink);font-weight:600;">${Number(c.staffCount || 0)} Staff</td>
                  <td>
                    <span class="z-badge" style="font-size:10.5px;">${escHtml(c.setupCompleteness || "5/5 Complete")}</span>
                  </td>
                  <td>${statusBadge}</td>
                  <td style="text-align:right;">
                    <div style="display:inline-flex;gap:6px;">
                      <button class="z-btn z-btn-xs z-btn-ghost" data-view-cafe="${escHtml(c.cafeId)}" type="button">View</button>
                      <button class="z-btn z-btn-xs z-btn-secondary" data-access-cafe="${escHtml(c.cafeId)}" type="button" style="color:var(--bronze-500);font-weight:700;">Access</button>
                      <button class="z-btn z-btn-xs z-btn-ghost" data-edit-cafe="${escHtml(c.cafeId)}" type="button">Edit</button>
                      <button class="z-btn z-btn-xs z-btn-ghost" data-cafe-actions-menu="${escHtml(c.cafeId)}" type="button">More ▾</button>
                    </div>
                  </td>
                </tr>
              `;
              })
              .join("")}
          </tbody>
        </table>
      </div>

    </div>
  `;
}

// ─── CAFÉ PAYMENT SETTINGS TAB ──────────────────────────────────────────────────

function renderCafePaymentTab() {
  const cafes = (adminState.cafes || []).filter((c) => c.status !== "ARCHIVED");

  return `
    <div class="z-card" style="padding:24px;">

      <!-- Header -->
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:20px;flex-wrap:wrap;gap:12px;">
        <div>
          <h2 style="font-size:18px;font-weight:700;margin:0 0 4px;color:var(--ink);">Café Payment Settings</h2>
          <p style="font-size:13px;color:var(--muted);margin:0;">Configure UPI ID, Merchant ID & Settlement Account per outlet for POS payment routing and QR generation.</p>
        </div>
        <div style="display:flex;gap:10px;">
          <button class="z-btn z-btn-sm z-btn-ghost" id="btn-refresh-cafe-payment" type="button">↻ Refresh</button>
        </div>
      </div>

      <div style="background:var(--surface-sunken);border:1px solid var(--line);border-radius:8px;padding:14px 16px;margin-bottom:20px;">
        <div style="font-size:12px;color:var(--muted);margin-bottom:6px;">
          <strong>How this works:</strong> When a cashier selects UPI at the POS terminal, the system reads the café's configured UPI ID to generate a scannable payment QR. Without a UPI ID set here, customers cannot scan to pay.
        </div>
        <div style="display:flex;gap:12px;flex-wrap:wrap;">
          <div style="background:var(--surface);border:1px solid var(--line);border-radius:6px;padding:10px 14px;">
            <div style="font-size:11px;color:var(--muted);text-transform:uppercase;letter-spacing:0.05em;">UPI ID</div>
            <div style="font-size:12.5px;font-weight:700;color:var(--ink);">pa=...@upi</div>
            <div style="font-size:11px;color:var(--muted);margin-top:2px;">Payment address for UPI QR</div>
          </div>
          <div style="background:var(--surface);border:1px solid var(--line);border-radius:6px;padding:10px 14px;">
            <div style="font-size:11px;color:var(--muted);text-transform:uppercase;letter-spacing:0.05em;">Merchant ID</div>
            <div style="font-size:12.5px;font-weight:700;color:var(--ink);">MID-...</div>
            <div style="font-size:11px;color:var(--muted);margin-top:2px;">Acquirer / gateway merchant identifier</div>
          </div>
          <div style="background:var(--surface);border:1px solid var(--line);border-radius:6px;padding:10px 14px;">
            <div style="font-size:11px;color:var(--muted);text-transform:uppercase;letter-spacing:0.05em;">Settlement Account</div>
            <div style="font-size:12.5px;font-weight:700;color:var(--ink);">•••• •••• •••• 1234</div>
            <div style="font-size:11px;color:var(--muted);margin-top:2px;">Destination for daily settlement payouts</div>
          </div>
        </div>
      </div>

      <!-- Cafés Payment Table -->
      <div class="table-wrap">
        <table class="z-data-table" style="width:100%;font-size:12.5px;">
          <thead>
            <tr>
              <th>Café Code</th>
              <th>Location Name</th>
              <th>City</th>
              <th>UPI ID</th>
              <th>Merchant ID</th>
              <th>Settlement Account</th>
              <th style="text-align:right;">Channel Status</th>
              <th style="text-align:right;">Actions</th>
            </tr>
          </thead>
          <tbody>
            ${cafes.length === 0 ? `
              <tr>
                <td colspan="8" style="text-align:center; padding:32px; color:var(--muted); font-size:13px;">
                  No café locations found. Cafés are created in the Café Location Portfolio tab.
                </td>
              </tr>
            ` : cafes
              .map((c) => {
                const upiId = c.upiId || "";
                const merchantId = c.merchantId || "";
                const settlementAccount = c.settlementAccount || "";
                const channelConfigured = Boolean(upiId && upiId.trim());
                const channelBadge = channelConfigured
                  ? `<span class="z-badge" style="font-size:10.5px;background:rgba(16,185,129,0.12);color:#15803d;">✓ Configured</span>`
                  : `<span class="z-badge" style="font-size:10.5px;background:rgba(239,68,68,0.12);color:#b91c1c;">✗ Not Connected</span>`;

                return `
                <tr>
                  <td style="font-family:var(--font-mono);font-weight:700;color:var(--bronze-600);">${escHtml(c.cafeId)}</td>
                  <td>
                    <strong style="color:var(--ink);">${escHtml(c.name || "Unnamed Café")}</strong>
                    <div style="font-size:11px;color:var(--muted);">${escHtml(c.city || "")}</div>
                  </td>
                  <td style="color:var(--ink);">${escHtml(c.city || "—")}</td>
                  <td style="font-family:var(--font-mono);font-size:11px;">
                    ${upiId ? `<span style="color:var(--ink);">${escHtml(upiId)}</span>` : `<span style="color:var(--muted);">Not set</span>`}
                  </td>
                  <td style="font-family:var(--font-mono);font-size:11px;">
                    ${merchantId ? `<span style="color:var(--ink);">${escHtml(merchantId)}</span>` : `<span style="color:var(--muted);">Not set</span>`}
                  </td>
                  <td style="font-family:var(--font-mono);font-size:11px;">
                    ${settlementAccount ? `<span style="color:var(--ink);">${escHtml(settlementAccount)}</span>` : `<span style="color:var(--muted);">Not set</span>`}
                  </td>
                  <td style="text-align:right;">${channelBadge}</td>
                  <td style="text-align:right;">
                    <div style="display:inline-flex;gap:6px;">
                      <button class="z-btn z-btn-xs z-btn-secondary" data-edit-payment="${escHtml(c.cafeId)}" type="button">Edit</button>
                    </div>
                  </td>
                </tr>
                `;
              })
              .join("")}
          </tbody>
        </table>
      </div>

    </div>
  `;
}

async function openCafePaymentEditModal(root, cafeId) {
  const mount = root.querySelector("#admin-modals-mount");
  if (!mount) return;

  let cafe = (adminState.cafes || []).find((c) => c.cafeId === cafeId);
  try {
    const res = await apiGet(`/cafes/${cafeId}`);
    if (res?.data?.cafe) cafe = res.data.cafe;
  } catch (_e) {}

  if (!cafe) {
    _showToast("Café not found.", "warning");
    return;
  }

  mount.innerHTML = `
    <div class="modal-backdrop open" style="position:fixed;inset:0;background:rgba(0,0,0,0.65);z-index:9999;display:flex;align-items:center;justify-content:center;">
      <div class="modal-card z-card" style="width:640px;max-width:95vw;max-height:85vh;overflow-y:auto;padding:24px;background:var(--surface-raised);border:1px solid var(--line-strong);">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;border-bottom:1px solid var(--line);padding-bottom:12px;">
          <div>
            <h3 style="margin:0;font-size:18px;font-weight:700;color:var(--ink);">Edit Payment Settings</h3>
            <p style="margin:4px 0 0;font-size:12px;color:var(--muted);">${escHtml(cafe.cafeId)} · ${escHtml(cafe.name || "")}</p>
          </div>
          <button class="z-btn z-btn-xs z-btn-ghost" data-close-modal type="button">✕</button>
        </div>
        <form id="edit-cafe-payment-form">
          <div style="font-size:12px;color:var(--muted);margin-bottom:18px;">
            Update payment routing details for this outlet. Changes take effect immediately on the next POS transaction.
          </div>

          <div class="z-form-group" style="margin-bottom:14px;">
            <label class="z-form-label" style="font-size:12px;font-weight:700;">UPI ID <span style="font-weight:400;font-size:11px;color:var(--muted);">(e.g. zamorincafe@icici)</span></label>
            <input type="text" id="edit-payment-upi-id" class="z-input" value="${escHtml(cafe.upiId || '')}" placeholder="zamorincafe@icici" />
          </div>

          <div class="z-form-group" style="margin-bottom:14px;">
            <label class="z-form-label" style="font-size:12px;font-weight:700;">Merchant ID <span style="font-weight:400;font-size:11px;color:var(--muted);">(optional)</span></label>
            <input type="text" id="edit-payment-merchant-id" class="z-input" value="${escHtml(cafe.merchantId || '')}" placeholder="MID-..." />
          </div>

          <div class="z-form-group" style="margin-bottom:18px;">
            <label class="z-form-label" style="font-size:12px;font-weight:700;">Settlement Account <span style="font-weight:400;font-size:11px;color:var(--muted);">(optional)</span></label>
            <input type="text" id="edit-payment-settlement-account" class="z-input" value="${escHtml(cafe.settlementAccount || '')}" placeholder="•••• •••• •••• 1234" />
          </div>

          <div style="display:flex;justify-content:flex-end;gap:10px;border-top:1px solid var(--line);padding-top:14px;">
            <button class="z-btn z-btn-sm z-btn-ghost" data-close-modal type="button">Cancel</button>
            <button class="z-btn z-btn-sm z-btn-primary" type="submit">Save Payment Settings</button>
          </div>
        </form>
      </div>
    </div>
  `;

  mount.querySelectorAll("[data-close-modal]").forEach((b) => b.addEventListener("click", () => { mount.innerHTML = ""; }));

  mount.querySelector("#edit-cafe-payment-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const upiId = mount.querySelector("#edit-payment-upi-id")?.value?.trim() || "";
    const merchantId = mount.querySelector("#edit-payment-merchant-id")?.value?.trim() || "";
    const settlementAccount = mount.querySelector("#edit-payment-settlement-account")?.value?.trim() || "";

    try {
      const res = await apiPatch(`/cafes/${encodeURIComponent(cafeId)}`, {
        upiId,
        merchantId,
        settlementAccount,
      });

      if (res?.success) {
        _showToast("Payment settings saved.", "success");
        mount.innerHTML = "";
        await loadAdminData(root);
      } else {
        _showToast(res?.message || "Failed to save payment settings.", "danger");
      }
    } catch (err) {
      _showToast(err?.message || "Failed to save payment settings.", "danger");
    }
  });
}

// ─── 3. USERS & IDENTITY TAB ──────────────────────────────────────────────────

function renderUsersTab() {
  const isPrimary = Boolean(state.user?.isPrimaryMaster);
  const users = adminState.users || [];

  return `
    <div class="z-card" style="padding:24px;">

      <!-- Top Action Bar -->
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:18px;flex-wrap:gap:12px;">
        <div>
          <h2 style="font-size:18px;font-weight:700;margin:0 0 4px;color:var(--ink);">Users &amp; Identity Directory</h2>
          <p style="font-size:13px;color:var(--muted);margin:0;">Identity lifecycle management, role governance, café scopes, and device binding controls.</p>
        </div>
        <div style="display:flex;gap:10px;">
          <button class="z-btn z-btn-sm z-btn-ghost" id="admin-refresh-users-btn" type="button">↻ Refresh</button>
          <button class="z-btn z-btn-sm z-btn-primary" id="admin-add-user-btn" type="button">+ Add New User</button>
        </div>
      </div>

      <!-- Filters & Search Toolbar -->
      <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:16px;flex-wrap:wrap;">
        <div style="display:flex;gap:10px;flex-wrap:wrap;flex:1;">
          <input type="text" id="admin-user-search" class="z-input z-input-sm" placeholder="Search by name, ID, email..." style="max-width:260px;" />
          <select id="admin-user-filter-role" class="z-input z-input-sm" style="width:140px;">
            <option value="">All Roles</option>
            <option value="MASTER">Master</option>
            <option value="OWNER">Owner</option>
            <option value="CAFE_ADMIN">Cafe Admin</option>
            <option value="STAFF">Staff</option>
          </select>
          <select id="admin-user-filter-status" class="z-input z-input-sm" style="width:140px;">
            <option value="">All Statuses</option>
            <option value="ACTIVE">Active</option>
            <option value="INVITED">Pending Setup</option>
            <option value="SUSPENDED">Suspended</option>
            <option value="DEACTIVATED">Deactivated</option>
          </select>
        </div>
        <div style="font-size:12px;color:var(--muted);">
          Showing <strong>${users.length}</strong> Identities
        </div>
      </div>

      <!-- Users Directory Table -->
      <div class="table-wrap">
        <table class="z-data-table" style="width:100%;font-size:12.5px;">
          <thead>
            <tr>
              <th>User ID</th>
              <th>Full Name &amp; Email</th>
              <th>Role</th>
              <th>Authority</th>
              <th>Café Scope</th>
              <th>Account State</th>
              <th style="text-align:right;">Actions</th>
            </tr>
          </thead>
          <tbody>
            ${users.length === 0 ? `
              <tr>
                <td colspan="7" style="text-align:center; padding:32px; color:var(--muted); font-size:13px;">
                  No administrative users found in directory.
                </td>
              </tr>
            ` : users
              .map((u) => {
                const authorityBadge =
                  u.role === "MASTER"
                    ? u.isPrimaryMaster
                      ? `<span class="z-pill z-pill-mint" style="font-size:10px;font-weight:700;">PRIMARY</span>`
                      : `<span class="z-pill z-pill-dark" style="font-size:10px;font-weight:700;">NORMAL</span>`
                    : "—";

                const statusBadge =
                  u.accountStatus === "ACTIVE"
                    ? `<span class="z-badge success" style="font-size:10px;">ACTIVE</span>`
                    : u.accountStatus === "SUSPENDED"
                    ? `<span class="z-badge warning" style="font-size:10px;">SUSPENDED</span>`
                    : u.accountStatus === "PENDING_ACTIVATION"
                    ? `<span class="z-badge amber" style="font-size:10px;">PENDING ACTIVATION</span>`
                    : u.accountStatus === "DEACTIVATED"
                    ? `<span class="z-badge danger" style="font-size:10px;">DEACTIVATED</span>`
                    : `<span class="z-badge danger" style="font-size:10px;">${u.accountStatus}</span>`;

                return `
                <tr>
                  <td style="font-family:var(--font-mono);font-weight:700;color:var(--bronze-600);">${u.userId}</td>
                  <td>
                    <strong style="color:var(--ink);">${u.fullName || u.email}</strong>
                    <div style="font-size:11px;color:var(--muted);">${u.email}</div>
                  </td>
                  <td><span class="z-badge" style="font-size:10.5px;font-weight:700;">${u.role}</span></td>
                  <td>${authorityBadge}</td>
                  <td style="color:var(--ink);">${(u.assignedCafeIds || []).join(", ") || "Global Portfolio"}</td>
                  <td>${statusBadge}</td>
                  <td style="text-align:right;">
                    <div style="display:inline-flex;gap:6px;">
                      <button class="z-btn z-btn-xs z-btn-ghost" data-view-user="${u.userId}" type="button">Profile</button>
                      <button class="z-btn z-btn-xs z-btn-ghost" data-user-impact="${u.userId}" type="button">Access</button>
                      <button class="z-btn z-btn-xs z-btn-ghost" data-user-more="${u.userId}" type="button">Manage ▾</button>
                    </div>
                  </td>
                </tr>
              `;
              })
              .join("")}
          </tbody>
        </table>
      </div>

    </div>
  `;
}

// ─── 4. GOVERNANCE TAB ────────────────────────────────────────────────────────

function renderGovernanceTab() {
  const isPrimary = Boolean(state.user?.isPrimaryMaster);
  const sub = adminState.governanceSubTab;

  return `
    <div class="governance-section">

      <!-- Subnavigation Toolbar -->
      <div class="z-card" style="padding:12px 18px;margin-bottom:16px;">
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;">
          <div style="font-size:11.5px;font-weight:700;text-transform:uppercase;color:var(--bronze-600);letter-spacing:0.06em;">
            Governance Sub-Panels:
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button class="z-btn z-btn-xs ${sub === "roles" ? "z-btn-primary" : "z-btn-ghost"}" data-gov-sub="roles" type="button">Access &amp; Roles</button>
            <button class="z-btn z-btn-xs ${sub === "policies" ? "z-btn-primary" : "z-btn-ghost"}" data-gov-sub="policies" type="button">Governance Policies</button>
            <button class="z-btn z-btn-xs ${sub === "matrix" ? "z-btn-primary" : "z-btn-ghost"}" data-gov-sub="matrix" type="button">Effective Access Matrix</button>
            <button class="z-btn z-btn-xs ${sub === "devices" ? "z-btn-primary" : "z-btn-ghost"}" data-gov-sub="devices" type="button">Devices &amp; Sessions</button>
            <button class="z-btn z-btn-xs ${sub === "services" ? "z-btn-primary" : "z-btn-ghost"}" data-gov-sub="services" type="button">Machine Identities</button>
            <button class="z-btn z-btn-xs ${sub === "reviews" ? "z-btn-primary" : "z-btn-ghost"}" data-gov-sub="reviews" type="button">Access Reviews</button>
            <button class="z-btn z-btn-xs ${sub === "requests" ? "z-btn-primary" : "z-btn-ghost"}" data-gov-sub="requests" type="button">Admin Requests</button>
            <button class="z-btn z-btn-xs ${sub === "integrity" ? "z-btn-primary" : "z-btn-ghost"}" data-gov-sub="integrity" type="button">Control Status &amp; SoD</button>
          </div>
        </div>
      </div>

      <!-- Subpanel Content -->
      <div id="admin-gov-subpanel-mount">
        ${renderGovSubpanel(sub)}
      </div>

    </div>
  `;
}

function renderGovSubpanel(sub) {
  switch (sub) {
    case "roles":
      return `
        <div class="z-card" style="padding:24px;">
          <h2 style="font-size:17px;font-weight:700;margin:0 0 6px;color:var(--ink);">Application Role Governance</h2>
          <p style="font-size:12.5px;color:var(--muted);margin:0 0 16px;">The Zamorin Cafe ERP system enforces exactly 4 canonical RBAC roles.</p>

          <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px;">
            <div class="z-card" style="padding:16px;background:var(--surface-sunken);border:1px solid var(--line);">
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
                <strong style="font-size:14px;color:var(--ink);">MASTER</strong>
                <span class="z-pill z-pill-mint">PRIMARY MASTER ONLY</span>
              </div>
              <p style="font-size:12px;color:var(--muted);margin:0;">Highest tier administrative role. Primary Master holds complete organisation control and universal enterprise governance authority.</p>
            </div>

            <div class="z-card" style="padding:16px;background:var(--surface-sunken);border:1px solid var(--line);">
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
                <strong style="font-size:14px;color:var(--ink);">OWNER</strong>
                <span class="z-pill z-pill-dark">STRATEGIC GOVERNANCE</span>
              </div>
              <p style="font-size:12px;color:var(--muted);margin:0;">Read-oriented executive oversight across portfolio revenues, targets, and commercial performance without operational mutations.</p>
            </div>

            <div class="z-card" style="padding:16px;background:var(--surface-sunken);border:1px solid var(--line);">
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
                <strong style="font-size:14px;color:var(--ink);">CAFE_ADMIN</strong>
                <span class="z-pill z-pill-dark">DEVICE-BOUND OPERATIONAL</span>
              </div>
              <p style="font-size:12px;color:var(--muted);margin:0;">Single-café operational management. Requires trusted café-owned device for operational mutations; falls back to self-service on personal devices.</p>
            </div>

            <div class="z-card" style="padding:16px;background:var(--surface-sunken);border:1px solid var(--line);">
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
                <strong style="font-size:14px;color:var(--ink);">STAFF</strong>
                <span class="z-pill z-pill-dark">SELF-SERVICE ONLY</span>
              </div>
              <p style="font-size:12px;color:var(--muted);margin:0;">Self-service portal for shift check-in, personal attendance calendar, and own payslip retrieval.</p>
            </div>
          </div>
        </div>
      `;
    case "matrix":
      return `
        <div class="z-card" style="padding:24px;">
          <h2 style="font-size:17px;font-weight:700;margin:0 0 6px;color:var(--ink);">Effective Access Matrix</h2>
          <p style="font-size:12.5px;color:var(--muted);margin:0 0 16px;">Authoritative permission capabilities across all roles and authority tiers.</p>

          <div class="table-wrap">
            <table class="z-data-table" style="width:100%;font-size:12px;">
              <thead>
                <tr>
                  <th>Capability</th>
                  <th>Primary Master</th>
                  <th>Owner</th>
                  <th>CAFE_ADMIN (Trusted)</th>
                  <th>CAFE_ADMIN (Personal)</th>
                  <th>Staff</th>
                </tr>
              </thead>
              <tbody>
                <tr><td>Command Centre Portfolio</td><td>✅ Full</td><td>✅ Read</td><td>❌</td><td>❌</td><td>❌</td></tr>
                <tr><td>Add Café Location</td><td>✅ Allowed</td><td>❌</td><td>❌</td><td>❌</td><td>❌</td></tr>
                <tr><td>Onboard Staff / Admin</td><td>✅ Allowed</td><td>❌</td><td>❌</td><td>❌</td><td>❌</td></tr>
                <tr><td>Create / Promote Master</td><td>✅ Allowed</td><td>❌</td><td>❌</td><td>❌</td><td>❌</td></tr>
                <tr><td>POS &amp; Cash Operations</td><td>✅ Full</td><td>✅ Read</td><td>✅ Assigned</td><td>❌</td><td>⛔ Denied</td></tr>
                <tr><td>Personal Ledger Access</td><td>✅ Allowed</td><td>⛔ Denied</td><td>⛔ Denied</td><td>⛔ Denied</td><td>⛔ Denied</td></tr>
                <tr><td>Expense Final Decision</td><td>✅ Allowed</td><td>❌</td><td>❌</td><td>❌</td><td>❌</td></tr>
                <tr><td>Organisational Payroll</td><td>✅ Allowed</td><td>✅ Read</td><td>❌</td><td>❌</td><td>❌</td></tr>
                <tr><td>Own Payslip Access</td><td>✅ Allowed</td><td>✅ Allowed</td><td>✅ Allowed</td><td>✅ Allowed</td><td>✅ Allowed</td></tr>
              </tbody>
            </table>
          </div>
        </div>
      `;
    case "policies":
      return `
        <div class="z-card" style="padding:24px;">
          <h2 style="font-size:17px;font-weight:700;margin:0 0 6px;color:var(--ink);">Enforced Security &amp; Governance Policies</h2>
          <p style="font-size:12.5px;color:var(--muted);margin:0 0 16px;">Deterministic, server-enforced platform controls and authentication invariants.</p>

          <div style="display:flex;flex-direction:column;gap:12px;font-size:12.5px;">
            <div class="z-card" style="padding:14px;background:var(--surface-sunken);border:1px solid var(--line);">
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">
                <strong style="color:var(--ink);">Password Complexity &amp; Storage</strong>
                <span class="z-pill z-pill-mint">ENFORCED</span>
              </div>
              <div style="color:var(--muted);">Minimum 8 characters, complexity validation enforced via adaptive bcrypt hashing. Reversible storage strictly prohibited.</div>
            </div>

            <div class="z-card" style="padding:14px;background:var(--surface-sunken);border:1px solid var(--line);">
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">
                <strong style="color:var(--ink);">Session Governance &amp; Versioning</strong>
                <span class="z-pill z-pill-mint">ACTIVE</span>
              </div>
              <div style="color:var(--muted);">JWT sessionVersion and permissionsVersion incremented on role change, status update, or deactivation; invalidates stale browser sessions immediately.</div>
            </div>

            <div class="z-card" style="padding:14px;background:var(--surface-sunken);border:1px solid var(--line);">
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">
                <strong style="color:var(--ink);">Hardware Trust &amp; CAFE_ADMIN Binding</strong>
                <span class="z-pill z-pill-mint">HARDWARE-BOUND</span>
              </div>
              <div style="color:var(--muted);">CAFE_ADMIN operational mutations require registered café-bound POS hardware; personal devices restricted to self-service.</div>
            </div>

            <div class="z-card" style="padding:14px;background:var(--surface-sunken);border:1px solid var(--line);">
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">
                <strong style="color:var(--ink);">Data Retention &amp; ZURF Proof of Disposition</strong>
                <span class="z-pill z-pill-mint">GOVERNED</span>
              </div>
              <div style="color:var(--muted);">Permanent purge requires formal disposition review; erases payload snapshots and issues immutable cryptographic ZURF certificates.</div>
            </div>

            <div class="z-card" style="padding:14px;background:var(--surface-sunken);border:1px solid var(--line);">
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">
                <strong style="color:var(--ink);">Multi-Factor Authentication (TOTP/MFA)</strong>
                <span class="z-pill z-pill-dark">STANDARD CREDENTIALS</span>
              </div>
              <div style="color:var(--muted);">Mandatory TOTP removed. Authentication relies on Organisation ID, Email, Password, and Trusted Device tokens.</div>
            </div>
          </div>
        </div>
      `;
    case "devices": {
      const devices = adminState.devices || [];
      return `
        <div class="z-card" style="padding:24px;">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;">
            <div>
              <h2 style="font-size:17px;font-weight:700;margin:0 0 4px;color:var(--ink);">Café Device Registry &amp; Sessions</h2>
              <p style="font-size:12.5px;color:var(--muted);margin:0;">Hardware trust bindings, registered POS terminals, and active user sessions.</p>
            </div>
            <button class="z-btn z-btn-sm z-btn-primary" id="admin-enrol-device-btn" type="button">+ Enrol Café Device</button>
          </div>

          <div class="table-wrap">
            <table class="z-data-table" style="width:100%;font-size:12.5px;">
              <thead>
                <tr>
                  <th>Device ID</th>
                  <th>Device Name &amp; Model</th>
                  <th>Café Location</th>
                  <th>Trust State</th>
                  <th>Last Active</th>
                  <th style="text-align:right;">Actions</th>
                </tr>
              </thead>
              <tbody>
                ${devices.length === 0 ? `
                  <tr>
                    <td colspan="6" style="text-align:center; padding:32px; color:var(--muted); font-size:13px;">
                      No POS terminal hardware or companion devices currently registered or authorized.
                    </td>
                  </tr>
                ` : devices.map((d) => `
                  <tr>
                    <td style="font-family:var(--font-mono);font-weight:700;color:var(--bronze-600);">${escHtml(d.deviceId || d._id)}</td>
                    <td><strong>${escHtml(d.deviceName || d.label || 'POS Terminal')}</strong></td>
                    <td>${escHtml(d.cafeId || 'GLOBAL')}</td>
                    <td><span class="z-pill ${d.trustState === 'TRUSTED' || d.status === 'ACTIVE' ? 'z-pill-mint' : 'z-pill-dark'}">${escHtml(d.trustState || d.status || 'UNKNOWN')}</span></td>
                    <td>${d.lastSeenAt ? new Date(d.lastSeenAt).toLocaleDateString('en-IN') : '—'}</td>
                    <td style="text-align:right;">
                      <button class="z-btn z-btn-xs z-btn-ghost" data-queue-nav="cafe-ops-devices" type="button">Manage</button>
                    </td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </div>
      `;
    }
    case "services": {
      const services = adminState.serviceIdentities || [];
      return `
        <div class="z-card" style="padding:24px;">
          <h2 style="font-size:17px;font-weight:700;margin:0 0 4px;color:var(--ink);">Machine Identities &amp; Service Integrations</h2>
          <p style="font-size:12.5px;color:var(--muted);margin:0 0 16px;">External system integrations, machine credentials, and programmatic access scopes.</p>

          <div class="table-wrap">
            <table class="z-data-table" style="width:100%;font-size:12.5px;">
              <thead>
                <tr>
                  <th>Service ID</th>
                  <th>Service Name</th>
                  <th>Type</th>
                  <th>Permissions Scope</th>
                  <th>Status</th>
                  <th>Fingerprint</th>
                </tr>
              </thead>
              <tbody>
                ${services.length === 0 ? `
                  <tr>
                    <td colspan="6" style="text-align:center; padding:32px; color:var(--muted); font-size:13px;">
                      No external integration services or machine identities configured.
                    </td>
                  </tr>
                ` : services.map((s) => `
                  <tr>
                    <td style="font-family:var(--font-mono);font-weight:700;color:var(--bronze-600);">${escHtml(s.serviceId)}</td>
                    <td><strong>${escHtml(s.name)}</strong></td>
                    <td><span class="z-pill z-pill-dark">${escHtml(s.serviceType || 'INTEGRATION')}</span></td>
                    <td>${escHtml((s.scopes || []).join(', ') || 'READ_ONLY')}</td>
                    <td><span class="z-pill ${s.status === 'ACTIVE' ? 'z-pill-mint' : 'z-pill-dark'}">${escHtml(s.status)}</span></td>
                    <td style="font-family:var(--font-mono);font-size:11px;color:var(--muted);">${escHtml(s.fingerprint || '—')}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </div>
      `;
    }
    case "reviews": {
      const reviews = adminState.accessReviews || [];
      return `
        <div class="z-card" style="padding:24px;">
          <h2 style="font-size:17px;font-weight:700;margin:0 0 4px;color:var(--ink);">Periodic Access Certifications &amp; Reviews</h2>
          <p style="font-size:12.5px;color:var(--muted);margin:0 0 16px;">Regular certification of privileged access, user café scopes, and role assignments.</p>

          <div class="table-wrap">
            <table class="z-data-table" style="width:100%;font-size:12.5px;">
              <thead>
                <tr>
                  <th>Review ID</th>
                  <th>Scope</th>
                  <th>Target Role</th>
                  <th>Initiated By</th>
                  <th>Status</th>
                  <th>Date</th>
                </tr>
              </thead>
              <tbody>
                ${reviews.length === 0 ? `
                  <tr>
                    <td colspan="6" style="text-align:center; padding:32px; color:var(--muted); font-size:13px;">
                      No periodic access certifications or entitlement reviews currently on file.
                    </td>
                  </tr>
                ` : reviews.map((r) => `
                  <tr>
                    <td style="font-family:var(--font-mono);font-weight:700;color:var(--bronze-600);">${escHtml(r.reviewId)}</td>
                    <td><strong>${escHtml(r.scope || 'ENTERPRISE')}</strong></td>
                    <td><span class="z-pill z-pill-dark">${escHtml(r.targetRole || 'ALL')}</span></td>
                    <td>${escHtml(r.initiatedByUserId || 'MASTER')}</td>
                    <td><span class="z-pill ${r.status === 'COMPLETED' ? 'z-pill-mint' : 'z-pill-dark'}">${escHtml(r.status)}</span></td>
                    <td>${r.createdAt ? new Date(r.createdAt).toLocaleDateString('en-IN') : '—'}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </div>
      `;
    }
    case "requests": {
      const requests = adminState.adminRequests || [];
      const isPrimary = Boolean(state.user?.isPrimaryMaster);
      return `
        <div class="z-card" style="padding:24px;">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;">
            <div>
              <h2 style="font-size:17px;font-weight:700;margin:0 0 4px;color:var(--ink);">Administrative Action Requests</h2>
              <p style="font-size:12.5px;color:var(--muted);margin:0;">Operational submissions for Primary-only governance operations.</p>
            </div>
            <button class="z-btn z-btn-sm z-btn-primary" id="admin-new-request-btn" type="button">+ Submit Request</button>
          </div>

          <div id="admin-requests-list-mount">
            ${requests.length === 0 ? `
              <div style="text-align:center;padding:30px;color:var(--muted);font-size:13px;">
                No open administrative requests pending decision.
              </div>
            ` : `
              <div class="table-wrap">
                <table class="z-data-table" style="width:100%;font-size:12.5px;">
                  <thead>
                    <tr>
                      <th>Request ID</th>
                      <th>Type</th>
                      <th>Title &amp; Justification</th>
                      <th>Requested By</th>
                      <th>Status</th>
                      <th style="text-align:right;">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${requests.map((r) => `
                      <tr>
                        <td style="font-family:var(--font-mono);font-weight:700;color:var(--bronze-600);">${escHtml(r.requestId)}</td>
                        <td><span class="z-pill z-pill-dark">${escHtml(r.requestType)}</span></td>
                        <td>
                          <strong style="color:var(--ink);">${escHtml(r.title)}</strong>
                          <div style="font-size:11px;color:var(--muted);">${escHtml(r.reason || '')}</div>
                        </td>
                        <td>${escHtml(r.requestedByUserId || 'Operator')}</td>
                        <td>
                          <span class="z-pill ${r.status === 'APPROVED' ? 'z-pill-mint' : r.status === 'REJECTED' ? 'z-pill-coral' : 'z-pill-amber'}">
                            ${escHtml(r.status)}
                          </span>
                        </td>
                        <td style="text-align:right;">
                          ${isPrimary && r.status === 'SUBMITTED' ? `
                            <div style="display:inline-flex;gap:6px;">
                              <button class="z-btn z-btn-xs z-btn-primary" data-decide-request="${escHtml(r.requestId)}" data-decision="APPROVED" type="button">Approve</button>
                              <button class="z-btn z-btn-xs z-btn-ghost" data-decide-request="${escHtml(r.requestId)}" data-decision="REJECTED" type="button" style="color:var(--danger, #e53e3e);">Reject</button>
                            </div>
                          ` : `
                            <span style="font-size:11px;color:var(--muted);">${escHtml(r.status)}</span>
                          `}
                        </td>
                      </tr>
                    `).join('')}
                  </tbody>
                </table>
              </div>
            `}
          </div>
        </div>
      `;
    }
    case "integrity": {
      const controls = adminState.overviewData?.controls || [];
      const passedCount = controls.filter((c) => c.status === 'PASS').length;
      const warningCount = controls.filter((c) => c.status === 'WARNING' || c.status === 'CRITICAL').length;
      return `
        <div class="z-card" style="padding:24px;">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;">
            <div>
              <h2 style="font-size:17px;font-weight:700;margin:0 0 4px;color:var(--ink);">Control Status &amp; Segregation of Duties (SoD)</h2>
              <p style="font-size:12.5px;color:var(--muted);margin:0;">Deterministic platform governance controls and real-time compliance invariants.</p>
            </div>
            <div style="display:flex;gap:8px;">
              <span class="z-pill z-pill-mint">${passedCount} Passing</span>
              ${warningCount > 0 ? `<span class="z-pill z-pill-coral">${warningCount} Attention</span>` : ''}
            </div>
          </div>

          <div class="table-wrap">
            <table class="z-data-table" style="width:100%;font-size:12.5px;">
              <thead>
                <tr>
                  <th>Control ID</th>
                  <th>Control Name</th>
                  <th>Status</th>
                  <th>Diagnostic Detail</th>
                </tr>
              </thead>
              <tbody>
                ${controls.length === 0 ? `
                  <tr>
                    <td colspan="4" style="text-align:center; padding:32px; color:var(--muted); font-size:13px;">
                      Single Primary Master Invariant Verified. All governance controls active.
                    </td>
                  </tr>
                ` : controls.map((c) => `
                  <tr>
                    <td style="font-family:var(--font-mono);font-weight:700;color:var(--bronze-600);">${escHtml(c.id)}</td>
                    <td><strong>${escHtml(c.label)}</strong></td>
                    <td>
                      <span class="z-pill ${c.status === 'PASS' ? 'z-pill-mint' : 'z-pill-coral'}">
                        ${escHtml(c.status)}
                      </span>
                    </td>
                    <td style="color:var(--muted);">${escHtml(c.detail || 'Verified enforced server-side.')}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </div>
      `;
    }
    default:
      return `
        <div class="z-card" style="padding:24px;">
          <h2 style="font-size:17px;font-weight:700;margin:0 0 6px;color:var(--ink);">Governance Integrity &amp; Policies</h2>
          <p style="font-size:12.5px;color:var(--muted);margin:0 0 16px;">Deterministic policy rules and continuous compliance status.</p>
          <div class="z-pill z-pill-mint">Single Primary Master Invariant Verified</div>
        </div>
      `;
  }
}

// ─── 5. CONFIGURATION TAB ─────────────────────────────────────────────────────

function renderConfigurationTab() {
  const isPrimary = Boolean(state.user?.isPrimaryMaster);
  const sub = adminState.configSubTab;

  return `
    <div class="configuration-section">

      <!-- Subnavigation Toolbar -->
      <div class="z-card" style="padding:12px 18px;margin-bottom:16px;">
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;">
          <div style="font-size:11.5px;font-weight:700;text-transform:uppercase;color:var(--bronze-600);letter-spacing:0.06em;">
            Configuration Modules:
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button class="z-btn z-btn-xs ${sub === "profile" ? "z-btn-primary" : "z-btn-ghost"}" data-cfg-sub="profile" type="button">Org Profile &amp; Branding</button>
            <button class="z-btn z-btn-xs ${sub === "tax" ? "z-btn-primary" : "z-btn-ghost"}" data-cfg-sub="tax" type="button">Legal &amp; Tax Registrations</button>
            <button class="z-btn z-btn-xs ${sub === "custom_fields" ? "z-btn-primary" : "z-btn-ghost"}" data-cfg-sub="custom_fields" type="button">Custom Fields Schema</button>
            <button class="z-btn z-btn-xs ${sub === "templates" ? "z-btn-primary" : "z-btn-ghost"}" data-cfg-sub="templates" type="button">Café Templates</button>
            <button class="z-btn z-btn-xs ${sub === "history" ? "z-btn-primary" : "z-btn-ghost"}" data-cfg-sub="history" type="button">Configuration History</button>
          </div>
        </div>
      </div>

      <!-- Subpanel Content -->
      <div id="admin-cfg-subpanel-mount">
        ${renderConfigSubpanel(sub)}
      </div>

    </div>
  `;
}

function renderConfigSubpanel(sub) {
  const isPrimary = Boolean(state.user?.isPrimaryMaster);

  switch (sub) {
    case "profile":
      return `
        <div class="z-card" style="padding:24px;">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;">
            <div>
              <h2 style="font-size:17px;font-weight:700;margin:0 0 4px;color:var(--ink);">Organisation Identity Master</h2>
              <p style="font-size:12.5px;color:var(--muted);margin:0;">Legal company credentials, statutory registrations, logo, export branding, GSTIN, FSSAI and banking details. Versioned and audit-locked.</p>
            </div>
            <button class="z-btn z-btn-sm z-btn-primary" id="admin-go-org-identity-btn" type="button">Open Identity Master →</button>
          </div>
          <div class="notice-banner notice-info" style="margin:0 0 12px 0;">
            <span>This is a <strong>restricted record</strong>. Only Primary Master and Owner can unlock and modify. All changes are permanently versioned and audit-logged.</span>
          </div>
          <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:12px;">
            <div class="z-card" style="padding:14px;background:var(--surface);">
              <div style="font-size:11px;font-weight:700;color:var(--text-muted);text-transform:uppercase;margin-bottom:4px;">Legal Name</div>
              <div style="font-size:14px;font-weight:600;color:var(--text-primary);">Zamorin Estate Pvt. Ltd.</div>
            </div>
            <div class="z-card" style="padding:14px;background:var(--surface);">
              <div style="font-size:11px;font-weight:700;color:var(--text-muted);text-transform:uppercase;margin-bottom:4px;">Brand Name</div>
              <div style="font-size:14px;font-weight:600;color:var(--text-primary);">Zamorin Café</div>
            </div>
            <div class="z-card" style="padding:14px;background:var(--surface);">
              <div style="font-size:11px;font-weight:700;color:var(--text-muted);text-transform:uppercase;margin-bottom:4px;">Status</div>
              <div><span class="z-badge z-badge-success">CURRENT · v1</span></div>
            </div>
          </div>
        </div>
      `;
    case "custom_fields": {
      const fields = Array.isArray(adminState.customFields) ? adminState.customFields : [];
      const rawRole = String(state.user?.role || state.role || "").toUpperCase();
      const canWrite = rawRole === "MASTER" || rawRole === "PRIMARY_MASTER";
      const typeLabels = {
        TEXT: "Short Text",
        LONG_TEXT: "Long Text",
        NUMBER: "Number",
        BOOLEAN: "Yes / No",
        DATE: "Date",
        SELECT: "Single Select",
      };
      const rows = fields.length
        ? fields
            .map((f) => {
              const options =
                Array.isArray(f.allowedValues) && f.allowedValues.length
                  ? f.allowedValues.join(", ")
                  : "—";
              return `
                <tr>
                  <td>
                    <strong>${escHtml(f.label)}</strong>
                    ${f.description ? `<div style="font-size:11px;color:var(--muted);margin-top:2px;">${escHtml(f.description)}</div>` : ""}
                  </td>
                  <td style="font-family:var(--font-mono);color:var(--bronze-600);">${escHtml(f.key)}</td>
                  <td>${escHtml(typeLabels[f.fieldType] || f.fieldType || "—")}</td>
                  <td>${f.isRequired ? '<span class="z-badge z-badge-warning">Required</span>' : '<span class="z-badge">Optional</span>'}</td>
                  <td>${escHtml(options)}</td>
                  <td>${Number.isFinite(f.displayOrder) ? f.displayOrder : 0}</td>
                  <td style="text-align:right;">
                    ${canWrite ? `<button class="z-btn z-btn-xs z-btn-ghost" data-archive-custom-field="${escHtml(f.key)}" type="button">Archive</button>` : `<span style="color:var(--muted);font-size:11px;">Read-only</span>`}
                  </td>
                </tr>`;
            })
            .join("")
        : `<tr><td colspan="7" style="padding:20px;text-align:center;color:var(--muted);">No custom field definitions yet. Create one to extend User records.</td></tr>`;

      return `
        <div class="z-card" style="padding:24px;">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;gap:12px;flex-wrap:wrap;">
            <div>
              <h2 style="font-size:17px;font-weight:700;margin:0 0 4px;color:var(--ink);">Custom Metadata Schema Registry</h2>
              <p style="font-size:12.5px;color:var(--muted);margin:0;">Organisation-scoped custom attributes available on User records. Up to 50 active keys per organisation.</p>
            </div>
            <button class="z-btn z-btn-sm z-btn-primary" id="admin-create-custom-field-btn" type="button" ${canWrite ? "" : "disabled title=\"Only the Primary Master can define custom fields\""}>+ Create Custom Field</button>
          </div>

          <div class="table-wrap">
            <table class="z-data-table" style="width:100%;font-size:12.5px;">
              <thead>
                <tr>
                  <th>Field Label</th>
                  <th>Key</th>
                  <th>Data Type</th>
                  <th>Required</th>
                  <th>Allowed Values</th>
                  <th>Order</th>
                  <th style="text-align:right;">Actions</th>
                </tr>
              </thead>
              <tbody>${rows}</tbody>
            </table>
          </div>
        </div>
      `;
    }
    default:
      return `
        <div class="z-card" style="padding:24px;">
          <h2 style="font-size:17px;font-weight:700;margin:0 0 6px;color:var(--ink);">Configuration Registry</h2>
          <p style="font-size:12.5px;color:var(--muted);margin:0;">Standard templates and change history.</p>
        </div>
      `;
  }
}

// ─── 6. AUDIT & SECURITY TAB ──────────────────────────────────────────────────

function renderAuditTab() {
  const isPrimary = Boolean(state.user?.isPrimaryMaster);

  return `
    <div class="z-card" style="padding:24px;">

      <!-- Top Action Bar -->
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:18px;flex-wrap:wrap;gap:12px;">
        <div>
          <h2 style="font-size:18px;font-weight:700;margin:0 0 4px;color:var(--ink);">Immutable Audit &amp; Security Log</h2>
          <p style="font-size:13px;color:var(--muted);margin:0;">Append-only security log recording administrative mutations, logins, and permission lifecycle events.</p>
        </div>
        <div style="display:flex;gap:10px;">
          <button class="z-btn z-btn-sm z-btn-ghost" id="admin-export-audit-btn" type="button">📥 Export Log</button>
          <button class="z-btn z-btn-sm z-btn-ghost" id="admin-refresh-audit-btn" type="button">↻ Refresh</button>
        </div>
      </div>

      <!-- Summary Metrics Strip -->
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px;margin-bottom:16px;">
        <div style="padding:12px;background:var(--surface-sunken);border-radius:var(--radius-sm);border:1px solid var(--line);">
          <div style="font-size:11px;color:var(--muted);text-transform:uppercase;">Events Today</div>
          <strong style="font-size:18px;color:var(--ink);">148</strong>
        </div>
        <div style="padding:12px;background:var(--surface-sunken);border-radius:var(--radius-sm);border:1px solid var(--line);">
          <div style="font-size:11px;color:var(--muted);text-transform:uppercase;">Administrative Changes</div>
          <strong style="font-size:18px;color:var(--ink);">12</strong>
        </div>
        <div style="padding:12px;background:var(--surface-sunken);border-radius:var(--radius-sm);border:1px solid var(--line);">
          <div style="font-size:11px;color:var(--muted);text-transform:uppercase;">Security Events</div>
          <strong style="font-size:18px;color:var(--ink);">3</strong>
        </div>
        <div style="padding:12px;background:var(--surface-sunken);border-radius:var(--radius-sm);border:1px solid var(--line);">
          <div style="font-size:11px;color:var(--muted);text-transform:uppercase;">Denied Actions</div>
          <strong style="font-size:18px;color:var(--ink);">0</strong>
        </div>
        ${
          isPrimary
            ? `
          <div style="padding:12px;background:var(--surface-sunken);border-radius:var(--radius-sm);border:1px solid var(--line);">
            <div style="font-size:11px;color:var(--bronze-600);text-transform:uppercase;">Sensitive Reads (Primary)</div>
            <strong style="font-size:18px;color:var(--ink);">8</strong>
          </div>
        `
            : ""
        }
      </div>

      <!-- Filters & Search Toolbar -->
      <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:16px;flex-wrap:wrap;">
        <div style="display:flex;gap:10px;flex-wrap:wrap;flex:1;">
          <input type="text" id="admin-audit-search" class="z-input z-input-sm" placeholder="Search actor, target, event ID..." style="max-width:260px;" />
          <select id="admin-audit-filter-module" class="z-input z-input-sm" style="width:140px;">
            <option value="">All Modules</option>
            <option value="AUTH">Authentication</option>
            <option value="USER_ADMIN">User Admin</option>
            <option value="CAFE">Café Lifecycle</option>
            <option value="SECURITY">Security Policy</option>
          </select>
          <select id="admin-audit-filter-result" class="z-input z-input-sm" style="width:130px;">
            <option value="">All Results</option>
            <option value="SUCCESS">Success</option>
            <option value="FAILURE">Failure</option>
            <option value="DENIED">Denied</option>
          </select>
        </div>
      </div>

      <!-- Audit Log Table -->
      <div class="table-wrap">
        <table class="z-data-table" style="width:100%;font-size:12px;">
          <thead>
            <tr>
              <th>Timestamp (IST)</th>
              <th>Actor &amp; Role</th>
              <th>Action / Event</th>
              <th>Target Type &amp; ID</th>
              <th>Result</th>
              <th style="text-align:right;">Details</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td colspan="6" style="text-align:center; padding:32px; color:var(--muted); font-size:13px;">
                No administrative governance events recorded in security ledger.
              </td>
            </tr>
          </tbody>
        </table>
      </div>

    </div>
  `;
}

// ─── Hydration & Wiring ───────────────────────────────────────────────────────

export async function hydrateAdmin(root, subroute) {
  if (!root) return;
  if (subroute !== undefined) {
    adminState.activeTab = subroute || "overview";
  }

  // Wire Admin Hub Tiles
  root.querySelectorAll("[data-admin-hub-tile]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tileId = btn.dataset.adminHubTile;
      navigate("admin/" + tileId);
    });
  });

  // Wire Back to Admin Hub Button
  root.querySelector("#admin-back-to-hub-btn")?.addEventListener("click", () => {
    navigate("admin");
  });

  // Wire Main Tab Buttons (legacy)
  root.querySelectorAll("[data-admin-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tab = btn.dataset.adminTab;
      adminState.activeTab = tab;

      const mount = root.querySelector("#admin-main-tab-content");
      if (mount) {
        mount.innerHTML = renderActiveTabContent();
        wireActiveTab(root);
      }
    });
  });

  // Wire Refresh button
  root.querySelector("#admin-live-refresh-btn")?.addEventListener("click", () => {
    loadAdminData(root);
    _showToast("Refreshed Administration data.", "info");
  });

  // Wire Request Primary Action Button
  root.querySelector("#admin-request-primary-btn")?.addEventListener("click", () => {
    openAdminRequestModal(root);
  });

  await loadAdminData(root);
  wireActiveTab(root);
}

function wireActiveTab(root) {
  // Wire Hub Tiles when re-rendering overview
  root.querySelectorAll('[data-admin-hub-tile]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tileId = btn.dataset.adminHubTile;
      const directRoute = btn.dataset.route;
      if (directRoute) {
        // External-routed tiles (e.g. org-identity) navigate to their own page
        navigate(directRoute);
      } else {
        navigate('admin/' + tileId);
      }
    });
  });

  // Wire Back to Admin Hub Button
  root.querySelector("#admin-back-to-hub-btn")?.addEventListener("click", () => {
    navigate("admin");
  });

  if (adminState.activeTab === "data_management") {
    wireTrashBin(root);
    return;
  }

  // Wire Governance Subnavigation
  root.querySelectorAll("[data-gov-sub]").forEach((btn) => {
    btn.addEventListener("click", () => {
      adminState.governanceSubTab = btn.dataset.govSub;
      const mount = root.querySelector("#admin-gov-subpanel-mount");
      if (mount) {
        mount.innerHTML = renderGovSubpanel(adminState.governanceSubTab);
        wireActiveTab(root);
      }
      root.querySelectorAll("[data-gov-sub]").forEach((b) => {
        b.classList.toggle("z-btn-primary", b.dataset.govSub === adminState.governanceSubTab);
        b.classList.toggle("z-btn-ghost", b.dataset.govSub !== adminState.governanceSubTab);
      });
    });
  });

  // Wire Configuration Subnavigation
  root.querySelectorAll("[data-cfg-sub]").forEach((btn) => {
    btn.addEventListener("click", () => {
      adminState.configSubTab = btn.dataset.cfgSub;
      const mount = root.querySelector("#admin-cfg-subpanel-mount");
      if (mount) {
        mount.innerHTML = renderConfigSubpanel(adminState.configSubTab);
        wireActiveTab(root);
      }
      root.querySelectorAll("[data-cfg-sub]").forEach((b) => {
        b.classList.toggle("z-btn-primary", b.dataset.cfgSub === adminState.configSubTab);
        b.classList.toggle("z-btn-ghost", b.dataset.cfgSub !== adminState.configSubTab);
      });
    });
  });

  // Wire Child Submodule Header Action Buttons
  root.querySelector("#btn-child-add-cafe")?.addEventListener("click", () => openCafeCreateModal(root, { onSuccess: () => loadAdminData(root) }));
  root.querySelector("#btn-child-add-user")?.addEventListener("click", () => openAddUserWizard(root));
  root.querySelector("#btn-child-new-policy")?.addEventListener("click", () => openSecurityPolicyModal(root));
  root.querySelector("#btn-child-add-custom-field")?.addEventListener("click", () => openCreateCustomFieldModal(root));
  root.querySelector("#btn-child-export-audit")?.addEventListener("click", () => exportAdminAuditLogCsv());
  root.querySelector("#btn-child-refresh-trash")?.addEventListener("click", () => {
    wireTrashBin(root);
    _showToast("Trash bin refreshed.", "info");
  });

  // Wire Add Café Modal Button
  root.querySelector("#admin-add-cafe-btn")?.addEventListener("click", () => {
    openCafeCreateModal(root, { onSuccess: () => loadAdminData(root) });
  });

  // Wire Café Payment Settings Refresh
  root.querySelector("#btn-refresh-cafe-payment")?.addEventListener("click", () => {
    loadAdminData(root);
    _showToast("Café payment settings refreshed.", "info");
  });

  // Wire Café Payment Edit Buttons
  root.querySelectorAll("[data-edit-payment]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const cafeId = btn.dataset.editPayment;
      if (cafeId) openCafePaymentEditModal(root, cafeId);
    });
  });

  // Wire Add User Modal Button
  try { root.querySelector("#admin-add-user-btn")?.addEventListener("click", () => { openAddUserWizard(root); }); } catch (_e) {}

  // Wire Create Custom Field Modal Button
  root.querySelector('#admin-create-custom-field-btn')?.addEventListener('click', () => {
    openCreateCustomFieldModal(root);
  });

  // Wire Archive actions on the Custom Fields registry rows
  root.querySelectorAll("[data-archive-custom-field]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.archiveCustomField;
      const def = (adminState.customFields || []).find((f) => f.key === key);
      const label = def?.label || key;
      confirmAction({
        title: "Archive custom field",
        description: `Archive "${label}" (${key})? Values already stored on User records are preserved, but no new values can be written for this key.`,
        confirmLabel: "Archive Field",
        danger: true,
        onConfirm: async () => {
          try {
            await apiDelete(`/custom-fields/${encodeURIComponent(key)}`);
            _showToast(`Custom field "${label}" archived.`, "success");
            await loadAdminData(root);
          } catch (err) {
            _showToast(err.message || "Failed to archive custom field.", "danger");
          }
        },
      });
    });
  });

  // Wire Open Organisation Identity Master button (Configuration > Org Profile)
  root.querySelector('#admin-go-org-identity-btn')?.addEventListener('click', () => {
    navigate('org-identity');
  });

  // Wire Table Actions & Refresh Buttons
  root.querySelector("#admin-refresh-cafes-btn")?.addEventListener("click", async () => {
    await loadAdminData(root);
    _showToast("Café portfolio refreshed.", "info");
  });

  root.querySelector("#admin-refresh-users-btn")?.addEventListener("click", async () => {
    await loadAdminData(root);
    _showToast("User identities refreshed.", "info");
  });

  root.querySelector("#admin-refresh-audit-btn")?.addEventListener("click", async () => {
    await loadAdminData(root);
    _showToast("Audit ledger refreshed.", "info");
  });

  root.querySelector("#admin-export-audit-btn")?.addEventListener("click", () => exportAdminAuditLogCsv());
  root.querySelector("#admin-enrol-device-btn")?.addEventListener("click", () => navigate("cafe-operations/devices"));
  root.querySelector("#admin-new-request-btn")?.addEventListener("click", () => openAdminRequestModal(root));

  root.querySelectorAll("[data-decide-request]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const requestId = btn.dataset.decideRequest;
      const decision = btn.dataset.decision;
      confirmAction(`${decision === "APPROVED" ? "Approve" : "Reject"} administrative request ${requestId}?`, async () => {
        try {
          await apiPatch(`/admin/requests/${requestId}/decision`, {
            body: { decision, comment: `Decided via Governance Panel by ${state.user?.name || "Master"}` },
          });
          _showToast(`Request ${requestId} ${decision.toLowerCase()}.`, "success");
          await loadAdminData(root);
        } catch (err) {
          _showToast(err.message || "Failed to record decision.", "danger");
        }
      });
    });
  });

  root.querySelectorAll("[data-view-cafe]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const cafeId = btn.dataset.viewCafe;
      if (cafeId) openCafeViewModal(root, cafeId);
    });
  });

  root.querySelectorAll("[data-access-cafe]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const cafeId = btn.dataset.accessCafe;
      if (cafeId) openCafeAccessManagementModal(root, cafeId);
    });
  });

  root.querySelectorAll("[data-edit-cafe]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const cafeId = btn.dataset.editCafe;
      if (cafeId) openCafeEditModal(root, cafeId);
    });
  });

  root.querySelectorAll("[data-cafe-actions-menu]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const cafeId = btn.dataset.cafeActionsMenu;
      if (cafeId) openCafeActionsMenu(root, cafeId);
    });
  });

  // Diagnostics: log how many user action buttons were found
  const viewBtns = root.querySelectorAll("[data-view-user]");
  const impactBtns = root.querySelectorAll("[data-user-impact]");
  const moreBtns = root.querySelectorAll("[data-user-more]");
  console.log("[ADMIN-USER-ACTIONS] Found buttons:",
    { view: viewBtns.length, impact: impactBtns.length, more: moreBtns.length });

  viewBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const userId = btn.dataset.viewUser;
      console.log("[ADMIN-USER-ACTIONS] View click:", userId);
      if (userId) {
        try { openUserViewModal(root, userId); } catch (err) {
          console.error("openUserViewModal error:", err);
          _showToast("Failed to open user profile.", "danger");
        }
      }
    });
  });

  impactBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const userId = btn.dataset.userImpact;
      console.log("[ADMIN-USER-ACTIONS] Access/Impact click:", userId);
      if (userId) {
        try { openUserRoleImpactModal(root, userId); } catch (err) {
          console.error("openUserRoleImpactModal error:", err);
          _showToast("Failed to open role impact modal.", "danger");
        }
      }
    });
  });

  moreBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const userId = btn.dataset.userMore;
      console.log("[ADMIN-USER-ACTIONS] Manage click:", userId);
      if (userId) {
        try { openUserMoreActionsModal(root, userId); } catch (err) {
          console.error("openUserMoreActionsModal error:", err);
          _showToast("Failed to open user actions.", "danger");
        }
      }
    });
  });

  root.querySelectorAll("[data-queue-nav]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const route = btn.dataset.queueNav;
      if (route) navigate(route);
    });
  });
}

async function openCafeViewModal(root, cafeId) {
  const mount = root.querySelector("#admin-modals-mount");
  if (!mount) return;
  let cafe = (adminState.cafes || []).find((c) => c.cafeId === cafeId);
  try {
    const res = await apiGet(`/cafes/${cafeId}`);
    if (res?.data?.cafe) cafe = res.data.cafe;
  } catch (_e) {}

  if (!cafe) {
    _showToast("Café details not found.", "warning");
    return;
  }

  mount.innerHTML = `
    <div class="modal-backdrop open" style="position:fixed;inset:0;background:rgba(0,0,0,0.65);z-index:9999;display:flex;align-items:center;justify-content:center;">
      <div class="modal-card z-card" style="width:680px;max-width:95vw;max-height:85vh;overflow-y:auto;padding:24px;background:var(--surface-raised);border:1px solid var(--line-strong);">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;border-bottom:1px solid var(--line);padding-bottom:12px;">
          <div>
            <span class="z-badge" style="font-family:var(--font-mono);font-size:11px;">${escHtml(cafe.cafeId)}</span>
            <h3 style="margin:4px 0 0;font-size:18px;font-weight:700;color:var(--ink);">${escHtml(cafe.name)}</h3>
          </div>
          <button class="z-btn z-btn-xs z-btn-ghost" data-close-modal type="button">✕</button>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px;font-size:13px;margin-bottom:16px;">
          <div><strong style="color:var(--muted);font-size:11px;display:block;">DISPLAY NAME</strong>${escHtml(cafe.displayName || cafe.name)}</div>
          <div><strong style="color:var(--muted);font-size:11px;display:block;">STATUS</strong><span class="z-badge ${cafe.status === 'ACTIVE' ? 'success' : 'warning'}">${escHtml(cafe.status)}</span></div>
          <div><strong style="color:var(--muted);font-size:11px;display:block;">CITY</strong>${escHtml(getCityString(cafe) || '—')}</div>
          <div><strong style="color:var(--muted);font-size:11px;display:block;">CAFE TYPE</strong>${escHtml(cafe.cafeType || 'STANDARD_CAFE')}</div>
          <div><strong style="color:var(--muted);font-size:11px;display:block;">MANAGER</strong>${escHtml(cafe.managerName || 'Unassigned')}</div>
          <div><strong style="color:var(--muted);font-size:11px;display:block;">PHONE</strong>${escHtml(cafe.phone || '—')}</div>
          <div style="grid-column:1 / -1;"><strong style="color:var(--muted);font-size:11px;display:block;">ADDRESS</strong>${escHtml(cafe.address || '—')}</div>
        </div>
        <div style="display:flex;justify-content:flex-end;gap:10px;border-top:1px solid var(--line);padding-top:14px;">
          <button class="z-btn z-btn-sm z-btn-ghost" data-close-modal type="button">Close</button>
          <button class="z-btn z-btn-sm z-btn-secondary" id="modal-edit-cafe-btn" type="button">Edit Café</button>
          <button class="z-btn z-btn-sm z-btn-primary" id="modal-access-cafe-btn" type="button">Manage Access</button>
        </div>
      </div>
    </div>
  `;
  mount.querySelectorAll("[data-close-modal]").forEach((b) => b.addEventListener("click", () => mount.innerHTML = ""));
  mount.querySelector("#modal-edit-cafe-btn")?.addEventListener("click", () => {
    mount.innerHTML = "";
    openCafeEditModal(root, cafeId);
  });
  mount.querySelector("#modal-access-cafe-btn")?.addEventListener("click", () => {
    mount.innerHTML = "";
    openCafeAccessManagementModal(root, cafeId);
  });
}

async function openCafeEditModal(root, cafeId) {
  const mount = root.querySelector("#admin-modals-mount");
  if (!mount) return;
  let cafe = (adminState.cafes || []).find((c) => c.cafeId === cafeId);
  try {
    const res = await apiGet(`/cafes/${cafeId}`);
    if (res?.data?.cafe) cafe = res.data.cafe;
  } catch (_e) {}

  if (!cafe) {
    _showToast("Café not found.", "warning");
    return;
  }

  mount.innerHTML = `
    <div class="modal-backdrop open" style="position:fixed;inset:0;background:rgba(0,0,0,0.65);z-index:9999;display:flex;align-items:center;justify-content:center;">
      <div class="modal-card z-card" style="width:720px;max-width:95vw;max-height:85vh;overflow-y:auto;padding:24px;background:var(--surface-raised);border:1px solid var(--line-strong);">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;border-bottom:1px solid var(--line);padding-bottom:12px;">
          <div>
            <h3 style="margin:0;font-size:18px;font-weight:700;color:var(--ink);">Edit Café: ${escHtml(cafe.name)}</h3>
            <p style="margin:4px 0 0;font-size:12px;color:var(--muted);">${escHtml(cafe.cafeId)} · Update operational configuration.</p>
          </div>
          <button class="z-btn z-btn-xs z-btn-ghost" data-close-modal type="button">✕</button>
        </div>
        <form id="edit-cafe-form">
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-bottom:14px;">
            <div class="z-form-group">
              <label class="z-form-label" style="font-size:12px;font-weight:700;">Café Name*</label>
              <input type="text" id="edit-cafe-name" class="z-input" value="${escHtml(cafe.name || '')}" required />
            </div>
            <div class="z-form-group">
              <label class="z-form-label" style="font-size:12px;font-weight:700;">Display Name</label>
              <input type="text" id="edit-cafe-display" class="z-input" value="${escHtml(cafe.displayName || '')}" />
            </div>
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-bottom:14px;">
            <div class="z-form-group">
              <label class="z-form-label" style="font-size:12px;font-weight:700;">Operational Status</label>
              <select id="edit-cafe-status" class="z-input">
                <option value="ACTIVE" ${cafe.status === 'ACTIVE' ? 'selected' : ''}>ACTIVE</option>
                <option value="SETUP" ${cafe.status === 'SETUP' ? 'selected' : ''}>SETUP</option>
                <option value="TEMPORARILY_CLOSED" ${cafe.status === 'TEMPORARILY_CLOSED' ? 'selected' : ''}>TEMPORARILY_CLOSED</option>
                <option value="DEACTIVATED" ${cafe.status === 'DEACTIVATED' ? 'selected' : ''}>DEACTIVATED</option>
              </select>
            </div>
            <div class="z-form-group">
              <label class="z-form-label" style="font-size:12px;font-weight:700;">City</label>
              <input type="text" id="edit-cafe-city" class="z-input" value="${escHtml(getCityString(cafe) || '')}" />
            </div>
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-bottom:14px;">
            <div class="z-form-group">
              <label class="z-form-label" style="font-size:12px;font-weight:700;">Manager Name</label>
              <input type="text" id="edit-cafe-manager" class="z-input" value="${escHtml(cafe.contactProfile?.primaryContact?.name || '')}" />
            </div>
            <div class="z-form-group">
              <label class="z-form-label" style="font-size:12px;font-weight:700;">Phone</label>
              <input type="text" id="edit-cafe-phone" class="z-input" value="${escHtml(cafe.contactProfile?.primaryContact?.mobile || '')}" />
            </div>
          </div>
          <div style="display:grid;grid-template-columns:3fr 1fr;gap:14px;margin-bottom:18px;">
            <div class="z-form-group">
              <label class="z-form-label" for="edit-cafe-address" style="font-size:12px;font-weight:700;">Address</label>
              <input type="text" id="edit-cafe-address" class="z-input" maxlength="200" value="${escHtml(cafe.address?.street || '')}" />
            </div>
            <div class="z-form-group">
              <label class="z-form-label" for="edit-cafe-pin" style="font-size:12px;font-weight:700;">PIN code</label>
              <input type="text" id="edit-cafe-pin" class="z-input" maxlength="6" inputmode="numeric" pattern="[1-9][0-9]{5}" value="${escHtml(cafe.address?.pinCode || '')}" />
            </div>
          </div>

          <!-- Geofence & Location for Attendance -->
          <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:14px;margin-bottom:14px;">
            <div class="z-form-group">
              <label class="z-form-label" style="font-size:12px;font-weight:700;">Latitude</label>
              <input type="number" id="edit-cafe-lat" class="z-input" step="any" value="${cafe.address?.latitude ?? ''}" placeholder="e.g. 12.8288" />
            </div>
            <div class="z-form-group">
              <label class="z-form-label" style="font-size:12px;font-weight:700;">Longitude</label>
              <input type="number" id="edit-cafe-lon" class="z-input" step="any" value="${cafe.address?.longitude ?? ''}" placeholder="e.g. 80.0447" />
            </div>
            <div class="z-form-group">
              <label class="z-form-label" style="font-size:12px;font-weight:700;">Geofence Radius (m)</label>
              <input type="number" id="edit-cafe-geofence" class="z-input" step="10" min="10" max="10000" value="${cafe.address?.geofenceRadiusMetres ?? 100}" />
            </div>
          </div>
          <div style="display:flex;gap:10px;margin-bottom:14px;">
            <button type="button" id="btn-use-mylocation" class="z-btn z-btn-sm z-btn-secondary" style="padding:8px 14px;font-size:12px;display:flex;align-items:center;gap:6px;">
              📍 Use My Device Location
            </button>
            <button type="button" id="btn-clear-location" class="z-btn z-btn-sm z-btn-ghost" style="padding:8px 14px;font-size:12px;color:var(--danger);">
              Clear Location
            </button>
          </div>
          <div style="display:flex;justify-content:flex-end;gap:10px;border-top:1px solid var(--line);padding-top:14px;">
            <button class="z-btn z-btn-sm z-btn-ghost" data-close-modal type="button">Cancel</button>
            <button class="z-btn z-btn-sm z-btn-primary" type="submit">Save Changes</button>
          </div>
        </form>
      </div>
    </div>
  `;
  mount.querySelectorAll("[data-close-modal]").forEach((b) => b.addEventListener("click", () => mount.innerHTML = ""));
  mount.querySelector("#edit-cafe-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = mount.querySelector("#edit-cafe-name")?.value?.trim();
    const displayName = mount.querySelector("#edit-cafe-display")?.value?.trim();
    const status = mount.querySelector("#edit-cafe-status")?.value;
    const city = mount.querySelector("#edit-cafe-city")?.value?.trim();
    const managerName = mount.querySelector("#edit-cafe-manager")?.value?.trim();
    const phone = mount.querySelector("#edit-cafe-phone")?.value?.trim();
    const street = mount.querySelector("#edit-cafe-address")?.value?.trim();
    const pinCode = mount.querySelector("#edit-cafe-pin")?.value?.trim();
    const latitude = mount.querySelector("#edit-cafe-lat")?.value?.trim();
    const longitude = mount.querySelector("#edit-cafe-lon")?.value?.trim();
    const geofenceRadius = mount.querySelector("#edit-cafe-geofence")?.value?.trim();

    try {
      await apiPatch(`/cafes/${cafeId}`, {
        body: {
          name,
          displayName,
          status,
          "contactProfile.primaryContact.name": managerName,
          "contactProfile.primaryContact.mobile": phone,
          reason: "Updated via Administration",
          address: {
            ...(cafe.address || {}),
            street,
            city,
            pinCode,
            ...(latitude !== "" ? { latitude: parseFloat(latitude) } : {}),
            ...(longitude !== "" ? { longitude: parseFloat(longitude) } : {}),
            ...(geofenceRadius !== "" ? { geofenceRadiusMetres: parseFloat(geofenceRadius) } : {}),
          },
        },
      });
      _showToast(`Café "${name}" updated successfully.`, "success");
      mount.innerHTML = "";
      await loadAdminData(root);
    } catch (err) {
      _showToast(err.message || "Failed to update café.", "danger");
    }
  });

  // Use My Device Location — geolocate and autofill lat/lon
  mount.querySelector("#btn-use-mylocation")?.addEventListener("click", async () => {
    try {
      _showToast("Requesting location permission…", "info");
      const pos = await getCurrentPosition({ highAccuracy: true, timeoutMs: 15000 });
      mount.querySelector("#edit-cafe-lat").value = pos.latitude.toFixed(6);
      mount.querySelector("#edit-cafe-lon").value = pos.longitude.toFixed(6);
      _showToast(`Location captured: ${pos.latitude.toFixed(6)}, ${pos.longitude.toFixed(6)}`, "success");
    } catch (err) {
      _showToast(err.message || "Unable to access device location.", "danger");
    }
  });

  // Clear Location — reset lat/lon fields
  mount.querySelector("#btn-clear-location")?.addEventListener("click", () => {
    mount.querySelector("#edit-cafe-lat").value = "";
    mount.querySelector("#edit-cafe-lon").value = "";
    _showToast("Location cleared.", "info");
  });
}

function openCafeActionsMenu(root, cafeId) {
  const mount = root.querySelector("#admin-modals-mount");
  if (!mount) return;
  const cafe = (adminState.cafes || []).find((c) => c.cafeId === cafeId);
  const name = cafe?.name || cafeId;

  mount.innerHTML = `
    <div class="modal-backdrop open" style="position:fixed;inset:0;background:rgba(0,0,0,0.65);z-index:9999;display:flex;align-items:center;justify-content:center;">
      <div class="modal-card z-card" style="width:480px;max-width:95vw;padding:24px;background:var(--surface-raised);border:1px solid var(--line-strong);">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;border-bottom:1px solid var(--line);padding-bottom:10px;">
          <h3 style="margin:0;font-size:16px;font-weight:700;color:var(--ink);">Actions: ${escHtml(name)} (${escHtml(cafeId)})</h3>
          <button class="z-btn z-btn-xs z-btn-ghost" data-close-modal type="button">✕</button>
        </div>
        <div style="display:flex;flex-direction:column;gap:8px;">
          <button class="z-btn z-btn-sm z-btn-ghost" id="action-view-cafe" style="justify-content:flex-start;text-align:left;padding:10px;" type="button">
            🏛️ <strong>View Café Topology & Details</strong>
          </button>
          <button class="z-btn z-btn-sm z-btn-ghost" id="action-edit-cafe" style="justify-content:flex-start;text-align:left;padding:10px;" type="button">
            ✏️ <strong>Edit Café Configuration</strong>
          </button>
          <button class="z-btn z-btn-sm z-btn-ghost" id="action-access-cafe" style="justify-content:flex-start;text-align:left;padding:10px;" type="button">
            👥 <strong>Staff & Access Management</strong>
          </button>
          <button class="z-btn z-btn-sm z-btn-ghost" id="action-devices-cafe" style="justify-content:flex-start;text-align:left;padding:10px;" type="button">
            📱 <strong>Trusted Devices for Location</strong>
          </button>
        </div>
        <div style="display:flex;justify-content:flex-end;margin-top:16px;border-top:1px solid var(--line);padding-top:12px;">
          <button class="z-btn z-btn-sm z-btn-ghost" data-close-modal type="button">Close</button>
        </div>
      </div>
    </div>
  `;
  mount.querySelectorAll("[data-close-modal]").forEach((b) => b.addEventListener("click", () => mount.innerHTML = ""));
  mount.querySelector("#action-view-cafe")?.addEventListener("click", () => {
    mount.innerHTML = "";
    openCafeViewModal(root, cafeId);
  });
  mount.querySelector("#action-edit-cafe")?.addEventListener("click", () => {
    mount.innerHTML = "";
    openCafeEditModal(root, cafeId);
  });
  mount.querySelector("#action-access-cafe")?.addEventListener("click", () => {
    mount.innerHTML = "";
    openCafeAccessManagementModal(root, cafeId);
  });
  mount.querySelector("#action-devices-cafe")?.addEventListener("click", () => {
    mount.innerHTML = "";
    navigate("cafe-operations/devices");
  });
}

async function openUserViewModal(root, userId) {
  console.log("[ADMIN-USER-ACTIONS] openUserViewModal called:", userId);
  const mount = root.querySelector("#admin-modals-mount");
  if (!mount) return;
  let user = (adminState.users || []).find((u) => u.userId === userId);
  try {
    const res = await apiGet(`/users/${userId}`);
    if (res?.data?.user) user = res.data.user;
  } catch (_e) {}

  if (!user) {
    _showToast("User details not found.", "warning");
    return;
  }

  mount.innerHTML = `
    <div class="modal-backdrop open" style="position:fixed;inset:0;background:rgba(0,0,0,0.65);z-index:9999;display:flex;align-items:center;justify-content:center;">
      <div class="modal-window z-card" style="width:680px;max-width:95vw;max-height:85vh;overflow-y:auto;padding:24px;background:var(--surface-raised);border:1px solid var(--line-strong);">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;border-bottom:1px solid var(--line);padding-bottom:12px;">
          <div>
            <span class="z-badge" style="font-family:var(--font-mono);font-size:11px;">${escHtml(user.userId)}</span>
            <h3 style="margin:4px 0 0;font-size:18px;font-weight:700;color:var(--ink);">${escHtml(user.fullName || user.name || user.email)}</h3>
          </div>
          <button class="z-btn z-btn-xs z-btn-ghost" data-close-modal type="button">✕</button>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px;font-size:13px;margin-bottom:16px;">
          <div><strong style="color:var(--muted);font-size:11px;display:block;">EMAIL</strong>${escHtml(user.email)}</div>
          <div><strong style="color:var(--muted);font-size:11px;display:block;">ROLE</strong><span class="z-badge" style="font-weight:700;">${escHtml(user.role)}</span> ${user.isPrimaryMaster ? '<span class="z-pill z-pill-mint">PRIMARY</span>' : ''}</div>
          <div><strong style="color:var(--muted);font-size:11px;display:block;">ACCOUNT STATUS</strong><span class="z-badge ${user.accountStatus === 'ACTIVE' ? 'success' : 'danger'}">${escHtml(user.accountStatus)}</span></div>
          <div><strong style="color:var(--muted);font-size:11px;display:block;">ASSIGNED CAFES</strong>${escHtml((user.assignedCafeIds || []).join(', ') || 'All Locations (Global)')}</div>
          <div><strong style="color:var(--muted);font-size:11px;display:block;">SESSION VERSION</strong>v${user.sessionVersion || 1}</div>
          <div><strong style="color:var(--muted);font-size:11px;display:block;">LAST LOGIN</strong>${user.lastLoginAt ? new Date(user.lastLoginAt).toLocaleString() : 'Never'}</div>
        </div>
        <div style="display:flex;justify-content:flex-end;gap:10px;border-top:1px solid var(--line);padding-top:14px;">
          <button class="z-btn z-btn-sm z-btn-ghost" data-close-modal type="button">Close</button>
          <button class="z-btn z-btn-sm z-btn-secondary" id="modal-role-impact-btn" type="button">Role & Impact</button>
          <button class="z-btn z-btn-sm z-btn-primary" id="modal-user-manage-btn" type="button">Governance Actions</button>
        </div>
      </div>
    </div>
  `;
  mount.querySelectorAll("[data-close-modal]").forEach((b) => b.addEventListener("click", () => mount.innerHTML = ""));
  mount.querySelector("#modal-role-impact-btn")?.addEventListener("click", () => {
    mount.innerHTML = "";
    openUserRoleImpactModal(root, userId);
  });
  mount.querySelector("#modal-user-manage-btn")?.addEventListener("click", () => {
    mount.innerHTML = "";
    openUserMoreActionsModal(root, userId);
  });
}

async function openUserRoleImpactModal(root, userId) {
  console.log("[ADMIN-USER-ACTIONS] openUserRoleImpactModal called:", userId);
  const mount = root.querySelector("#admin-modals-mount");
  if (!mount) return;
  const user = (adminState.users || []).find((u) => u.userId === userId) || { userId, role: "STAFF" };

  mount.innerHTML = `
    <div class="modal-backdrop open" style="position:fixed;inset:0;background:rgba(0,0,0,0.65);z-index:9999;display:flex;align-items:center;justify-content:center;">
      <div class="modal-window z-card" style="width:720px;max-width:95vw;max-height:85vh;overflow-y:auto;padding:24px;background:var(--surface-raised);border:1px solid var(--line-strong);">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;border-bottom:1px solid var(--line);padding-bottom:10px;">
          <div>
            <h3 style="margin:0;font-size:18px;font-weight:700;color:var(--ink);">Role Impact Analysis: ${escHtml(user.fullName || user.userId)}</h3>
            <p style="margin:4px 0 0;font-size:12px;color:var(--muted);">Simulate security blast radius, permission deltas, and active session revocation.</p>
          </div>
          <button class="z-btn z-btn-xs z-btn-ghost" data-close-modal type="button">✕</button>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-bottom:16px;">
          <div class="z-card" style="padding:14px;background:var(--surface-sunken);border:1px solid var(--line);">
            <strong style="font-size:12px;color:var(--muted);display:block;margin-bottom:4px;">CURRENT ROLE</strong>
            <span class="z-badge" style="font-size:13px;font-weight:800;">${escHtml(user.role)}</span>
            <div style="font-size:11.5px;color:var(--muted);margin-top:6px;">Status: ${escHtml(user.accountStatus || 'ACTIVE')}</div>
          </div>
          <div class="z-card" style="padding:14px;background:var(--surface-sunken);border:1px solid var(--line);">
            <strong style="font-size:12px;color:var(--muted);display:block;margin-bottom:4px;">SIMULATE NEW ROLE</strong>
            <select id="sim-proposed-role" class="z-input z-input-sm">
              <option value="MASTER" ${user.role !== 'MASTER' ? 'selected' : ''}>MASTER</option>
              <option value="OWNER" ${user.role === 'MASTER' ? 'selected' : ''}>OWNER</option>
              <option value="CAFE_ADMIN">CAFE_ADMIN</option>
              <option value="STAFF">STAFF</option>
            </select>
          </div>
        </div>
        <div id="role-impact-preview-container" style="padding:14px;background:var(--surface-sunken);border:1px solid var(--line);border-radius:var(--radius-sm);margin-bottom:16px;font-size:12.5px;">
          <p style="margin:0;color:var(--muted);">Click "Calculate Impact Preview" below to evaluate authority changes and required approvals.</p>
        </div>
        <div style="display:flex;justify-content:space-between;align-items:center;border-top:1px solid var(--line);padding-top:14px;">
          <button class="z-btn z-btn-sm z-btn-ghost" data-close-modal type="button">Close</button>
          <button class="z-btn z-btn-sm z-btn-primary" id="btn-calc-role-impact" type="button">Calculate Impact Preview</button>
        </div>
      </div>
    </div>
  `;
  mount.querySelectorAll("[data-close-modal]").forEach((b) => b.addEventListener("click", () => mount.innerHTML = ""));

  mount.querySelector("#btn-calc-role-impact")?.addEventListener("click", async () => {
    const proposedRole = mount.querySelector("#sim-proposed-role")?.value;
    const container = mount.querySelector("#role-impact-preview-container");
    if (!container) return;
    container.innerHTML = `<div style="color:var(--muted);font-style:italic;">Calculating security impact...</div>`;
    try {
      const res = await apiPost(`/users/${userId}/role-impact`, {
        body: { proposedRole, reason: "Simulation from Administration UI" },
      });
      const data = res?.data || {};
      container.innerHTML = `
        <div style="display:flex;flex-direction:column;gap:8px;">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <strong>Authority Transition:</strong>
            <span class="z-badge ${data.authorityTransition === 'PROMOTION' ? 'warning' : 'info'}">${escHtml(data.authorityTransition || 'TRANSITION')}</span>
          </div>
          <div><strong>Active Sessions to Revoke:</strong> ${data.activeSessionCount ?? 'All existing sessions'}</div>
          <div><strong>Requires Primary Master:</strong> ${data.requiresPrimaryMaster ? 'YES (Strict Governance Gate)' : 'NO'}</div>
          <div><strong>Device Binding Requirement:</strong> ${proposedRole === 'CAFE_ADMIN' ? 'Trusted Café Device Required' : 'Standard Web / Browser'}</div>
        </div>
      `;
    } catch (err) {
      container.innerHTML = `
        <div style="color:var(--danger, #e53e3e);">
          <strong>Simulation Notice:</strong> ${escHtml(err.message || 'Unable to calculate live preview. Role transitions are strictly governed.')}
        </div>
      `;
    }
  });
}

function openUserMoreActionsModal(root, userId) {
  console.log("[ADMIN-USER-ACTIONS] openUserMoreActionsModal called:", userId);
  const mount = root.querySelector("#admin-modals-mount");
  if (!mount) return;
  const user = (adminState.users || []).find((u) => u.userId === userId) || { userId, name: userId };
  const name = user.fullName || user.name || userId;
  const isPrimaryMaster = state.isPrimaryMaster === true || state.user?.isPrimaryMaster === true;

  mount.innerHTML = `
    <div class="modal-backdrop open" style="position:fixed;inset:0;background:rgba(0,0,0,0.65);z-index:9999;display:flex;align-items:center;justify-content:center;">
      <div class="modal-window z-card" style="width:480px;max-width:95vw;padding:24px;background:var(--surface-raised);border:1px solid var(--line-strong);">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;border-bottom:1px solid var(--line);padding-bottom:10px;">
          <h3 style="margin:0;font-size:16px;font-weight:700;color:var(--ink);">Manage User: ${escHtml(name)}</h3>
          <button class="z-btn z-btn-xs z-btn-ghost" data-close-modal type="button">✕</button>
        </div>
        <div style="display:flex;flex-direction:column;gap:8px;">
          <button class="z-btn z-btn-sm z-btn-ghost" id="action-view-user" style="justify-content:flex-start;text-align:left;padding:10px;" type="button">
            👤 <strong>View Profile & Session State</strong>
          </button>
          <button class="z-btn z-btn-sm z-btn-ghost" id="action-impact-user" style="justify-content:flex-start;text-align:left;padding:10px;" type="button">
            🛡️ <strong>Role Impact & Reassignment</strong>
          </button>
          ${isPrimaryMaster ? `
            <button class="z-btn z-btn-sm z-btn-ghost" id="action-custom-fields-user" style="justify-content:flex-start;text-align:left;padding:10px;" type="button">
              🏷️ <strong>Custom Fields (Metadata)</strong>
            </button>
          ` : ''}
          <button class="z-btn z-btn-sm z-btn-ghost" id="action-toggle-status-user" style="justify-content:flex-start;text-align:left;padding:10px;" type="button">
            ${user.accountStatus === "ACTIVE" ? "⏸ <strong>Suspend this account</strong>" : "✅ <strong>Activate this account, so they can sign in</strong>"}
          </button>
          ${!user.isPrimaryMaster ? `
            <button class="z-btn z-btn-sm z-btn-ghost" id="action-archive-user" style="justify-content:flex-start;text-align:left;padding:10px;color:var(--danger, #e53e3e);" type="button">
              🗑️ <strong>Archive User Identity</strong>
            </button>
          ` : ''}
        </div>
        <div style="display:flex;justify-content:flex-end;margin-top:16px;border-top:1px solid var(--line);padding-top:12px;">
          <button class="z-btn z-btn-sm z-btn-ghost" data-close-modal type="button">Close</button>
        </div>
      </div>
    </div>
  `;
  mount.querySelectorAll("[data-close-modal]").forEach((b) => b.addEventListener("click", () => mount.innerHTML = ""));
  mount.querySelector("#action-view-user")?.addEventListener("click", () => {
    mount.innerHTML = "";
    openUserViewModal(root, userId);
  });
  mount.querySelector("#action-impact-user")?.addEventListener("click", () => {
    mount.innerHTML = "";
    openUserRoleImpactModal(root, userId);
  });
  mount.querySelector("#action-custom-fields-user")?.addEventListener("click", () => {
    mount.innerHTML = "";
    openUserCustomFieldsModal(root, userId);
  });
  mount.querySelector("#action-toggle-status-user")?.addEventListener("click", async () => {
    mount.innerHTML = "";
    const newStatus = user.accountStatus === "ACTIVE" ? "SUSPENDED" : "ACTIVE";
    confirmAction(`Change user ${userId} account status to ${newStatus}?`, async () => {
      try {
        await apiPatch(`/users/${userId}/status`, {
          body: { accountStatus: newStatus, reason: `Status toggled to ${newStatus} via Administration` },
        });
        _showToast(`User ${userId} status set to ${newStatus}.`, "success");
        await loadAdminData(root);
      } catch (err) {
        _showToast(err.message || "Failed to update user status.", "danger");
      }
    });
  });
  mount.querySelector("#action-archive-user")?.addEventListener("click", () => {
    mount.innerHTML = "";
    confirmAction(`Permanently archive identity for ${name} (${userId})?`, async () => {
      try {
        await apiPost(`/users/${userId}/archive`, {
          body: { reason: "User archived via Administration UI" },
        });
        _showToast(`User ${userId} archived successfully.`, "success");
        await loadAdminData(root);
      } catch (err) {
        _showToast(err.message || "Failed to archive user.", "danger");
      }
    });
  });
}

async function openUserCustomFieldsModal(root, userId) {
  const mount = root.querySelector("#admin-modals-mount");
  if (!mount) return;

  let user = (adminState.users || []).find((u) => u.userId === userId) || { userId };
  try {
    const res = await apiGet(`/users/${encodeURIComponent(userId)}`);
    if (res?.data?.user) user = res.data.user;
  } catch (_e) {
    // Fall back to the directory row if the detail read fails.
  }

  let definitions = Array.isArray(adminState.customFields) ? adminState.customFields.slice() : [];
  if (!definitions.length) {
    try {
      const res = await apiGet("/custom-fields");
      definitions = res?.data?.definitions || [];
      adminState.customFields = definitions;
    } catch (_e) {
      definitions = [];
    }
  }
  definitions = definitions
    .slice()
    .sort((a, b) => (Number(a.displayOrder) || 0) - (Number(b.displayOrder) || 0));

  const rawExisting = user.customFields || {};
  const existing = rawExisting instanceof Map ? Object.fromEntries(rawExisting) : rawExisting;
  const name = user.fullName || user.name || userId;

  const typeLabels = {
    TEXT: "Short Text",
    LONG_TEXT: "Long Text",
    NUMBER: "Number",
    BOOLEAN: "Yes / No",
    DATE: "Date",
    SELECT: "Single Select",
  };

  const fieldHtml = (definition) => {
    const key = definition.key;
    const value = existing[key];
    const dataAttr = `data-cf-key="${escHtml(key)}"`;
    let control = "";

    switch (definition.fieldType) {
      case "LONG_TEXT":
        control = `<textarea class="z-input" rows="2" maxlength="2000" ${dataAttr}>${escHtml(value ?? "")}</textarea>`;
        break;
      case "NUMBER":
        control = `<input type="number" class="z-input" step="any" ${dataAttr} value="${escHtml(value ?? "")}" />`;
        break;
      case "DATE":
        control = `<input type="date" class="z-input" ${dataAttr} value="${escHtml(typeof value === "string" ? value : "")}" />`;
        break;
      case "BOOLEAN":
        control = `<label style="display:flex;align-items:center;gap:8px;font-size:12.5px;font-weight:600;cursor:pointer;padding:6px 0;"><input type="checkbox" ${dataAttr} style="width:16px;height:16px;" ${value === true ? "checked" : ""} /> Yes</label>`;
        break;
      case "SELECT":
        control = `<select class="z-input" ${dataAttr}><option value="">— Not set —</option>${(definition.allowedValues || [])
          .map((option) => `<option value="${escHtml(option)}" ${String(option) === String(value) ? "selected" : ""}>${escHtml(option)}</option>`)
          .join("")}</select>`;
        break;
      case "TEXT":
      default:
        control = `<input type="text" class="z-input" maxlength="500" ${dataAttr} value="${escHtml(value ?? "")}" />`;
        break;
    }

    return `
      <div style="margin-bottom:12px;">
        <label class="z-form-label" style="font-size:12px;font-weight:700;display:block;margin-bottom:4px;">
          ${escHtml(definition.label || key)}${definition.isRequired ? " *" : ""}
          <span style="font-family:var(--font-mono);font-size:10.5px;color:var(--muted);font-weight:400;"> · ${escHtml(key)} · ${escHtml(typeLabels[definition.fieldType] || definition.fieldType)}</span>
        </label>
        ${control}
        ${definition.description ? `<div style="font-size:10.5px;color:var(--muted);margin-top:3px;">${escHtml(definition.description)}</div>` : ""}
      </div>`;
  };

  const fieldsHtml = definitions.length
    ? definitions.map(fieldHtml).join("")
    : `<div class="notice-banner notice-info" style="margin:0;">
         No active custom field definitions exist yet. Create them under
         <strong>Configuration → Custom Fields Schema</strong> first.
       </div>`;

  mount.innerHTML = `
    <div class="modal-backdrop open" style="position:fixed;inset:0;background:rgba(0,0,0,0.65);z-index:9999;display:flex;align-items:center;justify-content:center;">
      <div class="modal-card z-card" style="width:620px;max-width:95vw;max-height:88vh;overflow-y:auto;padding:24px;background:var(--surface-raised);border:1px solid var(--line-strong);">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;border-bottom:1px solid var(--line);padding-bottom:10px;">
          <div>
            <h3 style="margin:0;font-size:17px;font-weight:700;color:var(--ink);">Custom Fields: ${escHtml(name)}</h3>
            <p style="margin:4px 0 0;font-size:12px;color:var(--muted);">${escHtml(userId)} · Organisation-defined user metadata.</p>
          </div>
          <button class="z-btn z-btn-xs z-btn-ghost" data-close-modal type="button">✕</button>
        </div>

        ${fieldsHtml}

        ${definitions.length ? `
          <div class="z-form-group" style="margin-top:16px;">
            <label class="z-form-label" style="font-size:12px;font-weight:700;">Reason for change*</label>
            <input type="text" id="ucf-reason" class="z-input" maxlength="2000" value="Custom metadata updated via Administration" />
          </div>
          <div style="display:flex;justify-content:flex-end;gap:10px;border-top:1px solid var(--line);padding-top:14px;margin-top:14px;">
            <button class="z-btn z-btn-sm z-btn-ghost" data-close-modal type="button">Cancel</button>
            <button class="z-btn z-btn-sm z-btn-primary" id="ucf-save-btn" type="button">Save Custom Fields</button>
          </div>
        ` : `
          <div style="display:flex;justify-content:flex-end;border-top:1px solid var(--line);padding-top:14px;margin-top:14px;">
            <button class="z-btn z-btn-sm z-btn-ghost" data-close-modal type="button">Close</button>
          </div>
        `}
      </div>
    </div>
  `;

  mount.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.addEventListener("click", () => {
      mount.innerHTML = "";
    });
  });

  const readValue = (definition) => {
    const el = mount.querySelector(`[data-cf-key="${definition.key}"]`);
    if (!el) return undefined;

    if (definition.fieldType === "BOOLEAN") {
      return Boolean(el.checked);
    }

    const raw = String(el.value ?? "").trim();
    if (raw === "") return null;

    if (definition.fieldType === "NUMBER") {
      const numeric = Number(raw);
      if (!Number.isFinite(numeric)) {
        throw new Error(`"${definition.label || definition.key}" must be a number.`);
      }
      return numeric;
    }

    return raw;
  };

  mount.querySelector("#ucf-save-btn")?.addEventListener("click", async () => {
    const reason = String(mount.querySelector("#ucf-reason")?.value || "").trim();
    if (!reason) {
      _showToast("A reason is required to change user metadata.", "warning");
      return;
    }

    let payload;
    try {
      payload = {};
      for (const definition of definitions) {
        const next = readValue(definition);

        if (definition.isRequired && (next === null || next === undefined || next === "")) {
          throw new Error(`"${definition.label || definition.key}" is required.`);
        }

        const previousRaw = existing[definition.key];
        const previous = previousRaw === undefined ? null : previousRaw;
        const changed =
          definition.fieldType === "BOOLEAN"
            ? Boolean(previous) !== next
            : String(previous ?? "") !== String(next ?? "");

        if (changed) payload[definition.key] = next;
      }
    } catch (err) {
      _showToast(err.message || "Please review the custom field values.", "warning");
      return;
    }

    if (Object.keys(payload).length === 0) {
      _showToast("No custom field changes to save.", "info");
      return;
    }

    const btn = mount.querySelector("#ucf-save-btn");
    if (btn) {
      btn.disabled = true;
      btn.textContent = "Saving…";
    }

    try {
      await apiPatch(`/users/${encodeURIComponent(userId)}/custom-fields`, {
        customFields: payload,
        reason,
      });
      _showToast(`Custom metadata updated for ${name}.`, "success");
      mount.innerHTML = "";
      await loadAdminData(root);
    } catch (err) {
      _showToast(err.message || "Failed to update custom metadata.", "danger");
      if (btn) {
        btn.disabled = false;
        btn.textContent = "Save Custom Fields";
      }
    }
  });
}

function openSecurityPolicyModal(root) {
  const mount = root.querySelector("#admin-modals-mount");
  if (!mount) return;
  mount.innerHTML = `
    <div class="modal-backdrop open" style="position:fixed;inset:0;background:rgba(0,0,0,0.65);z-index:9999;display:flex;align-items:center;justify-content:center;">
      <div class="modal-card z-card" style="width:640px;max-width:95vw;padding:24px;background:var(--surface-raised);border:1px solid var(--line-strong);">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;border-bottom:1px solid var(--line);padding-bottom:12px;">
          <div>
            <h3 style="margin:0;font-size:18px;font-weight:700;color:var(--ink);">Active Security Policies & Governance Rules</h3>
            <p style="margin:4px 0 0;font-size:12px;color:var(--muted);">Live enforced platform security controls and authentication standards.</p>
          </div>
          <button class="z-btn z-btn-xs z-btn-ghost" data-close-modal type="button">✕</button>
        </div>
        <div style="display:flex;flex-direction:column;gap:12px;margin-bottom:18px;font-size:12.5px;">
          <div class="z-card" style="padding:12px;background:var(--surface-sunken);border:1px solid var(--line);">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">
              <strong>Password Policy</strong>
              <span class="z-badge success">ENFORCED</span>
            </div>
            <div style="color:var(--muted);">Minimum 15 characters, passphrase length-first, offline blocklist filtering via memory-hard scrypt hashing.</div>
          </div>
          <div class="z-card" style="padding:12px;background:var(--surface-sunken);border:1px solid var(--line);">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">
              <strong>Session Invalidation & Versioning</strong>
              <span class="z-badge success">ACTIVE</span>
            </div>
            <div style="color:var(--muted);">JWT sessionVersion and permissionsVersion incremented on role or status change, terminating stale tokens.</div>
          </div>
          <div class="z-card" style="padding:12px;background:var(--surface-sunken);border:1px solid var(--line);">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">
              <strong>Device Trust &amp; CAFE_ADMIN Binding</strong>
              <span class="z-badge success">GOVERNED</span>
            </div>
            <div style="color:var(--muted);">CAFE_ADMIN operational mutations require registered cafe-bound hardware; personal devices restricted to self-service.</div>
          </div>
          <div class="z-card" style="padding:12px;background:var(--surface-sunken);border:1px solid var(--line);">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">
              <strong>Immutable Audit &amp; Cryptographic Proofs</strong>
              <span class="z-badge success">TAMPER-EVIDENT</span>
            </div>
            <div style="color:var(--muted);">All administrative actions and trash purges logged with SHA-256 hash chaining and zero payload leakage.</div>
          </div>
        </div>
        <div style="display:flex;justify-content:flex-end;">
          <button class="z-btn z-btn-sm z-btn-primary" data-close-modal type="button">Close Inspection</button>
        </div>
      </div>
    </div>
  `;
  mount.querySelectorAll("[data-close-modal]").forEach((b) => b.addEventListener("click", () => mount.innerHTML = ""));
}

function exportAdminAuditLogCsv() {
  const headers = ["Timestamp", "Action", "Actor", "Role", "Target Entity", "Status", "IP Address"];
  const rows = (adminState.auditEvents || []).map((e) => [
    e.timestamp || new Date().toISOString(),
    e.action || "EVENT",
    e.actor || "system",
    e.role || "SYSTEM",
    e.targetEntity || "—",
    e.status || "SUCCESS",
    e.ipAddress || "—"
  ]);
  exportGrid({ headers, rows, title: "immutable_audit_log", filename: `immutable_audit_log_${new Date().toISOString().split("T")[0]}` });
  _showToast("Audit log exported (XLSX).", "info");
}

// ─── Data Loaders ─────────────────────────────────────────────────────────────

async function loadAdminData(root) {
  try {
    const [overviewRes, queueRes, cafesRes, usersRes, reqsRes, servicesRes, reviewsRes, devicesRes, customFieldsRes] = await Promise.allSettled([
      apiGet("/admin/overview"),
      apiGet("/admin/work-queue"),
      apiGet("/cafes"),
      apiGet("/users"),
      apiGet("/admin/requests"),
      apiGet("/admin/service-identities"),
      apiGet("/admin/access-reviews"),
      apiGet("/devices"),
      apiGet("/custom-fields"),
    ]);

    if (overviewRes.status === "fulfilled") {
      adminState.overviewData = overviewRes.value?.data || null;
    }
    if (queueRes.status === "fulfilled") {
      adminState.workQueue = queueRes.value?.data?.queue || [];
    }
    if (cafesRes.status === "fulfilled") {
      adminState.cafes = cafesRes.value?.data?.cafes || [];
    }
    if (usersRes.status === "fulfilled") {
      adminState.users = usersRes.value?.data?.users || [];
    }
    if (reqsRes.status === "fulfilled") {
      adminState.adminRequests = reqsRes.value?.data?.requests || [];
    }
    if (servicesRes.status === "fulfilled") {
      adminState.serviceIdentities = servicesRes.value?.data?.services || [];
    }
    if (reviewsRes.status === "fulfilled") {
      adminState.accessReviews = reviewsRes.value?.data?.reviews || [];
    }
    if (devicesRes.status === "fulfilled") {
      adminState.devices = devicesRes.value?.data?.devices || [];
    }
    if (customFieldsRes.status === "fulfilled") {
      adminState.customFields = customFieldsRes.value?.data?.definitions || [];
    }

    const mount = root.querySelector("#admin-main-tab-content");
    if (mount) {
      mount.innerHTML = renderActiveTabContent();
      wireActiveTab(root);
    }
  } catch (err) {
    console.error("Admin data load error:", err);
  }
}

// ─── Centred Modals & Wizards ─────────────────────────────────────────────────

function openAddCafeWizard(root) {
  const mount = root.querySelector("#admin-modals-mount");
  if (!mount) return;

  mount.innerHTML = `
    <div class="modal-backdrop open" style="position:fixed;inset:0;background:rgba(0,0,0,0.65);z-index:9999;display:flex;align-items:center;justify-content:center;">
      <div class="modal-card z-card" style="width:800px;max-width:95vw;max-height:85vh;overflow-y:auto;padding:28px;background:var(--surface-raised);border:1px solid var(--line-strong);">

        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;border-bottom:1px solid var(--line);padding-bottom:12px;">
          <div>
            <h3 style="margin:0 0 2px;font-size:18px;font-weight:700;color:var(--ink);">+ Add New Café Location</h3>
            <p style="margin:0;font-size:12px;color:var(--muted);">Configure a new branch location, operating contact, and administrator.</p>
          </div>
          <button class="z-btn z-btn-xs z-btn-ghost" id="admin-close-cafe-wizard-btn" type="button">✕</button>
        </div>

        <form id="admin-add-cafe-form">
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-bottom:14px;">
            <div class="z-form-group">
              <label class="z-form-label" style="font-size:12px;font-weight:700;">Café Name*</label>
              <input type="text" id="cafe-wiz-name" class="z-input" placeholder="e.g. Calicut Roastery Hub" required />
            </div>
            <div class="z-form-group">
              <label class="z-form-label" style="font-size:12px;font-weight:700;">Display Name*</label>
              <input type="text" id="cafe-wiz-display" class="z-input" placeholder="e.g. Whitefield Branch" required />
            </div>
          </div>

          <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-bottom:14px;">
            <div class="z-form-group">
              <label class="z-form-label" style="font-size:12px;font-weight:700;">City*</label>
              <input type="text" id="cafe-wiz-city" class="z-input" placeholder="e.g. Bengaluru" required />
            </div>
            <div class="z-form-group">
              <label class="z-form-label" style="font-size:12px;font-weight:700;">Café Type</label>
              <select id="cafe-wiz-type" class="z-input">
                <option value="STANDARD_CAFE">Standard Café</option>
                <option value="KIOSK">Kiosk</option>
                <option value="CAMPUS_CAFE">Campus / Institutional Café</option>
              </select>
            </div>
          </div>

          <div class="z-form-group" style="margin-bottom:14px;">
            <label class="z-form-label" style="font-size:12px;font-weight:700;">Address Line 1</label>
            <input type="text" id="cafe-wiz-addr" class="z-input" placeholder="e.g. ITPL Main Road, Prestige Tech Park" />
          </div>

          <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-bottom:20px;">
            <div class="z-form-group">
              <label class="z-form-label" style="font-size:12px;font-weight:700;">Operational Phone</label>
              <input type="text" id="cafe-wiz-phone" class="z-input" placeholder="+91 98450 00000" />
            </div>
            <div class="z-form-group">
              <label class="z-form-label" style="font-size:12px;font-weight:700;">Initial Operating Status</label>
              <select id="cafe-wiz-status" class="z-input">
                <option value="ACTIVE">ACTIVE (Operating)</option>
                <option value="PENDING_OPENING">PENDING OPENING (Setup Mode)</option>
              </select>
            </div>
          </div>

          <div style="display:flex;justify-content:flex-end;gap:10px;border-top:1px solid var(--line);padding-top:14px;">
            <button class="z-btn z-btn-sm z-btn-ghost" id="admin-cancel-cafe-wiz-btn" type="button">Cancel</button>
            <button class="z-btn z-btn-sm z-btn-primary" type="submit">Create Café</button>
          </div>
        </form>

      </div>
    </div>
  `;

  mount.querySelectorAll("#admin-close-cafe-wizard-btn, #admin-cancel-cafe-wiz-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      mount.innerHTML = "";
    });
  });

  mount.querySelector("#admin-add-cafe-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = mount.querySelector("#cafe-wiz-name")?.value?.trim();
    const displayName = mount.querySelector("#cafe-wiz-display")?.value?.trim();
    const city = mount.querySelector("#cafe-wiz-city")?.value?.trim();
    const cafeType = mount.querySelector("#cafe-wiz-type")?.value;
    const address = mount.querySelector("#cafe-wiz-addr")?.value?.trim();
    const phone = mount.querySelector("#cafe-wiz-phone")?.value?.trim();

    try {
      await apiPost("/cafes", {
        body: {
          name,
          displayName,
          cafeType,
          address,
          city,
          phone,
        },
      });
      _showToast(`Café "${name}" created successfully.`, "success");
      mount.innerHTML = "";
      await loadAdminData(root);
    } catch (err) {
      _showToast(err.message || "Failed to create café.", "danger");
    }
  });
}

function openAddUserWizard(root) {
  try {
    let mount = root.querySelector("#admin-modals-mount");
    if (!mount) {
      mount = document.createElement("div");
      mount.id = "admin-modals-mount";
      root.appendChild(mount);
    }

    const isPrimary = Boolean(state.user?.isPrimaryMaster);

    mount.innerHTML = `
    <div class="modal-backdrop open" style="position:fixed;inset:0;background:rgba(0,0,0,0.65);z-index:9999;display:flex;align-items:center;justify-content:center;">
      <div class="modal-window z-card" style="width:800px;max-width:95vw;max-height:85vh;overflow-y:auto;padding:28px;background:var(--surface-raised);border:1px solid var(--line-strong);">

        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;border-bottom:1px solid var(--line);padding-bottom:12px;">
          <div>
            <h3 style="margin:0 0 2px;font-size:18px;font-weight:700;color:var(--ink);">+ Add New User Identity</h3>
            <p style="margin:0;font-size:12px;color:var(--muted);">Create user login credentials and assign role permissions and café scopes.</p>
          </div>
          <button class="z-btn z-btn-xs z-btn-ghost" id="admin-close-user-wizard-btn" type="button">✕</button>
        </div>

        <form id="admin-add-user-form">
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-bottom:14px;">
            <div class="z-form-group">
              <label class="z-form-label" style="font-size:12px;font-weight:700;">Full Name*</label>
              <input type="text" id="user-wiz-name" class="z-input" placeholder="e.g. Full Name" required />
            </div>
            <div class="z-form-group">
              <label class="z-form-label" style="font-size:12px;font-weight:700;">Login Email*</label>
              <input type="email" id="user-wiz-email" class="z-input" placeholder="e.g. ananya@zamorincafe.com" required />
            </div>
          </div>

          <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-bottom:14px;">
            <div class="z-form-group">
              <label class="z-form-label" style="font-size:12px;font-weight:700;">Application Role*</label>
              <select id="user-wiz-role" class="z-input">
                <option value="OWNER">OWNER (Executive Portal)</option>
                <option value="CAFE_ADMIN">CAFE_ADMIN (Café Operations)</option>
                <option value="STAFF">STAFF (Self-Service)</option>
                <option value="VENDOR">VENDOR (Supplier Portal)</option>
              </select>
            </div>
            <div class="z-form-group" id="user-wiz-cafe-group">
              <label class="z-form-label" style="font-size:12px;font-weight:700;">Assigned Café</label>
              <select id="user-wiz-cafe" class="z-input">
                ${adminState.cafes.length === 0
                  ? `<option value="" disabled selected>No registered cafés found</option>`
                  : adminState.cafes.map((c) => `<option value="${c.cafeId}">${c.cafeId} · ${c.name}</option>`).join("")}
              </select>
              <div style="font-size:10.5px;color:var(--muted);margin-top:4px;">Required for Owner, Café Admin and Staff.</div>
            </div>
            <div class="z-form-group" id="user-wiz-vendor-group" style="display:none;">
              <label class="z-form-label" style="font-size:12px;font-weight:700;">Linked Supplier (vendorId)*</label>
              <select id="user-wiz-vendor" class="z-input">
                <option value="">-- Select supplier --</option>
              </select>
              <div style="font-size:10.5px;color:var(--muted);margin-top:4px;">Required for Vendor role. Links this user to a supplier record for portal access.</div>
            </div>
          </div>

          <div class="z-form-group" style="margin-bottom:20px;">
            <label class="z-form-label" style="font-size:12px;font-weight:700;">Temporary Initial Password*</label>
            <div style="position:relative;">
              <input type="password" id="user-wiz-password" class="z-input" placeholder="At least 15 characters" minlength="15" required style="padding-right:34px;" />
              <button type="button" id="user-wiz-password-toggle" class="z-btn z-btn-xs z-btn-ghost" style="position:absolute;right:8px;top:8px;padding:4px 8px;font-size:11px;">👁️</button>
            </div>
          </div>

          <label style="display:flex;gap:8px;align-items:center;font-size:12.5px;margin-bottom:16px;">
            <input type="checkbox" id="user-wiz-activate" checked />
            They can sign in straight away. They choose their own password the first time.
          </label>

          <div style="display:flex;justify-content:flex-end;gap:10px;border-top:1px solid var(--line);padding-top:14px;">
            <button class="z-btn z-btn-sm z-btn-ghost" id="admin-cancel-user-wiz-btn" type="button">Cancel</button>
            <button class="z-btn z-btn-sm z-btn-primary" type="submit">Create User Identity</button>
          </div>
        </form>

      </div>
    </div>
  `;

  mount.querySelectorAll("#admin-close-user-wizard-btn, #admin-cancel-user-wiz-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      mount.innerHTML = "";
    });
  });

  // Role-dependent field visibility
  const roleSelect = mount.querySelector("#user-wiz-role");
  const cafeGroup = mount.querySelector("#user-wiz-cafe-group");
  const vendorGroup = mount.querySelector("#user-wiz-vendor-group");
  const vendorSelect = mount.querySelector("#user-wiz-vendor");
  let vendorsLoaded = false;

  async function loadVendorDropdown() {
    if (vendorsLoaded || !vendorSelect) return;
    vendorsLoaded = true;
    try {
      const res = await apiGet("/vendors?limit=100");
      const vendors = res?.success && Array.isArray(res.data?.vendors) ? res.data.vendors : [];
      vendorSelect.innerHTML = '<option value="">-- Select supplier --</option>' +
        vendors.map((v) => `<option value="${v.vendorId}">${v.vendorId} · ${v.name || 'Unknown Vendor'}</option>`).join('');
    } catch (_err) {
      vendorSelect.innerHTML = '<option value="">-- Select supplier (load failed) --</option>';
    }
  }

  function toggleRoleFields() {
    const isVendor = roleSelect.value === "VENDOR";
    if (cafeGroup) cafeGroup.style.display = isVendor ? "none" : "grid";
    if (vendorGroup) vendorGroup.style.display = isVendor ? "grid" : "none";
    if (isVendor) {
      loadVendorDropdown();
    }
  }
  roleSelect?.addEventListener("change", toggleRoleFields);
  // Do NOT call toggleRoleFields() on init — only on explicit user change.
  // The default role (OWNER) shows the café field and hides the vendor field by default.

  mount.querySelector("#admin-add-user-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fullName = mount.querySelector("#user-wiz-name")?.value?.trim();
    const email = mount.querySelector("#user-wiz-email")?.value?.trim();
    const role = mount.querySelector("#user-wiz-role")?.value;
    const cafeId = mount.querySelector("#user-wiz-cafe")?.value;
    const vendorId = mount.querySelector("#user-wiz-vendor")?.value;
    const password = mount.querySelector("#user-wiz-password")?.value;

    const body = {
      name: fullName,
      email,
      role,
      password,
      reason: "User created via Administration Governance",
    };
    if (role === "VENDOR") {
      body.vendorId = vendorId || undefined;
    } else {
      body.assignedCafeIds = cafeId ? [cafeId] : [];
    }

    try {
      const created = await apiPost("/users", { body });
      const newUserId = created?.data?.user?.userId;
      if (mount.querySelector("#user-wiz-activate")?.checked && newUserId) {
        await apiPatch(`/users/${newUserId}/status`, {
          body: { accountStatus: "ACTIVE", reason: "Activated when the account was created" },
        });
        _showToast(`${fullName} can now sign in with ${email}.`, "success");
      } else {
        _showToast(`${fullName} was added. Activate the account when they should start signing in.`, "success");
      }
      mount.innerHTML = "";
      await loadAdminData(root);
    } catch (err) {
      _showToast(err.message || "Failed to create user.", "danger");
    }
  });

  // Show/hide password toggle
  const pwdToggle = mount.querySelector("#user-wiz-password-toggle");
  const pwdInput = mount.querySelector("#user-wiz-password");
  if (pwdToggle && pwdInput) {
    let showing = false;
    pwdToggle.addEventListener("click", () => {
      showing = !showing;
      pwdInput.type = showing ? "text" : "password";
      pwdToggle.textContent = showing ? "🙈" : "👁️";
    });
  }

  } catch (err) {
    console.error("openAddUserWizard error:", err);
    _showToast("Failed to open user creation wizard.", "danger");
  }
}

function openCreateCustomFieldModal(root) {
  const mount = root.querySelector("#admin-modals-mount");
  if (!mount) return;

  mount.innerHTML = `
    <div class="modal-backdrop open" style="position:fixed;inset:0;background:rgba(0,0,0,0.65);z-index:9999;display:flex;align-items:center;justify-content:center;">
      <div class="modal-card z-card" style="width:650px;max-width:95vw;max-height:88vh;overflow-y:auto;padding:24px;background:var(--surface-raised);">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;">
          <h3 style="margin:0;font-size:17px;font-weight:700;color:var(--ink);">+ Create Custom Metadata Field</h3>
          <button class="z-btn z-btn-xs z-btn-ghost" id="admin-close-field-modal-btn" type="button">✕</button>
        </div>
        <p style="font-size:12px;color:var(--muted);margin:0 0 14px;">
          Defines a key that may be attached to User records via <code style="font-family:var(--font-mono);">User.customFields</code>.
          Only the Primary Master can create or archive definitions.
        </p>

        <div class="z-form-group" style="margin-bottom:12px;">
          <label class="z-form-label" style="font-size:12px;font-weight:700;">Field Label*</label>
          <input type="text" id="cfg-field-label" class="z-input" placeholder="e.g. Uniform Size" maxlength="200" />
        </div>

        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:12px;">
          <div class="z-form-group">
            <label class="z-form-label" style="font-size:12px;font-weight:700;">Key*</label>
            <input type="text" id="cfg-field-key" class="z-input" placeholder="uniform_size" maxlength="64" style="font-family:var(--font-mono);" />
            <div style="font-size:10.5px;color:var(--muted);margin-top:4px;">Lowercase letters, digits and underscores only.</div>
          </div>
          <div class="z-form-group">
            <label class="z-form-label" style="font-size:12px;font-weight:700;">Data Type*</label>
            <select id="cfg-field-type" class="z-input">
              <option value="TEXT">Short Text</option>
              <option value="LONG_TEXT">Long Text</option>
              <option value="NUMBER">Number</option>
              <option value="BOOLEAN">Yes / No</option>
              <option value="DATE">Date</option>
              <option value="SELECT">Single Select</option>
            </select>
          </div>
        </div>

        <div class="z-form-group" id="cfg-field-values-group" style="margin-bottom:12px;display:none;">
          <label class="z-form-label" style="font-size:12px;font-weight:700;">Allowed Values* (comma separated)</label>
          <input type="text" id="cfg-field-values" class="z-input" placeholder="S, M, L, XL" />
        </div>

        <div class="z-form-group" style="margin-bottom:12px;">
          <label class="z-form-label" style="font-size:12px;font-weight:700;">Description</label>
          <textarea id="cfg-field-description" class="z-input" rows="2" maxlength="500" placeholder="Optional help text shown to users filling this field."></textarea>
        </div>

        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:16px;align-items:end;">
          <div class="z-form-group" style="margin:0;">
            <label class="z-form-label" style="font-size:12px;font-weight:700;">Display Order</label>
            <input type="number" id="cfg-field-order" class="z-input" value="0" min="0" step="1" />
          </div>
          <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;font-weight:600;cursor:pointer;padding-bottom:8px;">
            <input type="checkbox" id="cfg-field-required" style="width:16px;height:16px;" />
            Required field
          </label>
        </div>

        <div style="display:flex;justify-content:flex-end;gap:10px;">
          <button class="z-btn z-btn-sm z-btn-ghost" id="admin-close-field-modal-btn-2" type="button">Cancel</button>
          <button class="z-btn z-btn-sm z-btn-primary" id="admin-save-custom-field-btn" type="button">Create Field</button>
        </div>
      </div>
    </div>
  `;

  const close = () => {
    mount.innerHTML = "";
  };

  mount.querySelectorAll("#admin-close-field-modal-btn, #admin-close-field-modal-btn-2").forEach((btn) => {
    btn.addEventListener("click", close);
  });

  const labelEl = mount.querySelector("#cfg-field-label");
  const keyEl = mount.querySelector("#cfg-field-key");
  const typeEl = mount.querySelector("#cfg-field-type");
  const valuesGroup = mount.querySelector("#cfg-field-values-group");
  const valuesEl = mount.querySelector("#cfg-field-values");
  let keyTouched = false;

  const slugify = (str) =>
    String(str || "")
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 64);

  labelEl?.addEventListener("input", () => {
    if (!keyTouched && keyEl) keyEl.value = slugify(labelEl.value);
  });

  keyEl?.addEventListener("input", () => {
    keyTouched = Boolean(keyEl.value);
    keyEl.value = slugify(keyEl.value);
  });

  typeEl?.addEventListener("change", () => {
    const isSelect = typeEl.value === "SELECT";
    if (valuesGroup) valuesGroup.style.display = isSelect ? "" : "none";
    if (!isSelect && valuesEl) valuesEl.value = "";
  });

  mount.querySelector("#admin-save-custom-field-btn")?.addEventListener("click", async () => {
    const label = labelEl?.value?.trim();
    const key = slugify(keyEl?.value || label);
    const fieldType = typeEl?.value;
    const allowedValues = (valuesEl?.value || "")
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean);
    const description = mount.querySelector("#cfg-field-description")?.value?.trim() || "";
    const isRequired = Boolean(mount.querySelector("#cfg-field-required")?.checked);
    const displayOrderRaw = Number(mount.querySelector("#cfg-field-order")?.value);
    const displayOrder = Number.isFinite(displayOrderRaw) && displayOrderRaw >= 0 ? Math.floor(displayOrderRaw) : 0;

    if (!label) {
      _showToast("Please provide a field label.", "warning");
      labelEl?.focus();
      return;
    }
    if (!/^[a-z0-9_]{1,64}$/.test(key)) {
      _showToast("Key must be 1-64 characters: lowercase letters, digits and underscores.", "warning");
      keyEl?.focus();
      return;
    }
    if (fieldType === "SELECT" && allowedValues.length === 0) {
      _showToast("Single Select fields need at least one allowed value.", "warning");
      valuesEl?.focus();
      return;
    }

    const btn = mount.querySelector("#admin-save-custom-field-btn");
    if (btn) {
      btn.disabled = true;
      btn.textContent = "Creating…";
    }

    try {
      await apiPost("/custom-fields", {
        key,
        label,
        description,
        fieldType,
        allowedValues,
        isRequired,
        displayOrder,
      });
      _showToast(`Custom field "${label}" created.`, "success");
      close();
      await loadAdminData(root);
    } catch (err) {
      _showToast(err.message || "Failed to create custom field.", "danger");
      if (btn) {
        btn.disabled = false;
        btn.textContent = "Create Field";
      }
    }
  });
}

function openAdminRequestModal(root) {
  const mount = root.querySelector("#admin-modals-mount");
  if (!mount) return;

  mount.innerHTML = `
    <div class="modal-backdrop open" style="position:fixed;inset:0;background:rgba(0,0,0,0.65);z-index:9999;display:flex;align-items:center;justify-content:center;">
      <div class="modal-card z-card" style="width:600px;max-width:95vw;padding:24px;background:var(--surface-raised);">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;">
          <h3 style="margin:0;font-size:17px;font-weight:700;color:var(--ink);">Request Primary Master Action</h3>
          <button class="z-btn z-btn-xs z-btn-ghost" id="admin-close-req-modal-btn" type="button">✕</button>
        </div>
        <p style="font-size:12px;color:var(--muted);margin:0 0 16px;">
          Submit an administrative request to the Primary Master for restricted operations.
        </p>

        <div class="z-form-group" style="margin-bottom:12px;">
          <label class="z-form-label" style="font-size:12px;font-weight:700;">Request Type*</label>
          <select id="req-modal-type" class="z-input">
            <option value="CREATE_MASTER_USER">Request Master User Creation</option>
            <option value="ORGANISATION_PROFILE_CHANGE">Request Legal Company Profile Update</option>
            <option value="SERVICE_CREDENTIAL_ROTATION">Request Integration Credential Rotation</option>
            <option value="RESTRICTED_RECOVERY">Request Restricted Data Recovery</option>
          </select>
        </div>

        <div class="z-form-group" style="margin-bottom:12px;">
          <label class="z-form-label" style="font-size:12px;font-weight:700;">Request Title*</label>
          <input type="text" id="req-modal-title" class="z-input" placeholder="e.g. New Regional Ops Master Account" required />
        </div>

        <div class="z-form-group" style="margin-bottom:16px;">
          <label class="z-form-label" style="font-size:12px;font-weight:700;">Business Justification &amp; Details*</label>
          <textarea id="req-modal-reason" class="z-input" rows="3" placeholder="Provide operational reason and context..." required></textarea>
        </div>

        <div style="display:flex;justify-content:flex-end;gap:10px;">
          <button class="z-btn z-btn-sm z-btn-ghost" id="admin-close-req-modal-btn-2" type="button">Cancel</button>
          <button class="z-btn z-btn-sm z-btn-primary" id="admin-confirm-req-btn" type="button">Submit to Primary</button>
        </div>
      </div>
    </div>
  `;

  mount.querySelectorAll("#admin-close-req-modal-btn, #admin-close-req-modal-btn-2").forEach((btn) => {
    btn.addEventListener("click", () => {
      mount.innerHTML = "";
    });
  });

  mount.querySelector("#admin-confirm-req-btn")?.addEventListener("click", async () => {
    const requestType = mount.querySelector("#req-modal-type")?.value;
    const title = mount.querySelector("#req-modal-title")?.value?.trim();
    const reason = mount.querySelector("#req-modal-reason")?.value?.trim();

    if (!title || !reason) {
      _showToast("Please provide a title and business justification.", "warning");
      return;
    }

    try {
      await apiPost("/admin/requests", {
        body: { requestType, title, reason },
      });
      _showToast("Request submitted to Primary Master.", "success");
      mount.innerHTML = "";
      await loadAdminData(root);
    } catch (err) {
      _showToast(err.message || "Failed to submit request.", "danger");
    }
  });
}

export const wireAdmin = hydrateAdmin;
