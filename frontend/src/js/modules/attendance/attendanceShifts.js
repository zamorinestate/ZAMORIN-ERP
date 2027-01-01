// =============================================================================
// ZAMORIN CAFE ERP — ADM-SCR-003 / SCR-004: ATTENDANCE & SHIFTS
// Canonical Attendance Engine + Single-Cafe Cafe Operations Projection
// + Master Parity UX Reflection
// =============================================================================

import { apiGet, apiPost, apiPatch } from "../../apiClient.js";
import { showToast, openModal, confirmAction, renderChildHeader } from "../../components.js";
import { state } from "../../state.js";
import { ROLES } from "../../navigation.js";
import { navigate } from "../../router.js";
import { openAttendanceEvidenceViewer } from "./attendanceEvidenceViewer.js";
import {
  attendancePanelHtml, mountAttendancePanel, openAttendanceEdit, openManualAttendance, showEmployeeHistory,
} from "./attendancePanels.js";
import { generateQrSvg } from "../../utils/qrCodeGen.js";
import { renderAttendanceQrScannerPage, wireAttendanceQrScannerPage, cleanupAttendanceQrScannerPage } from "../../pages/people/attendanceQrScannerPage.js";

let activeSubTab = "overview"; // 'overview' | 'live' | 'roster' | 'calendar360' | 'exceptions' | 'policies' | 'closure' | 'analytics'
let liveFilterStatus = "ALL"; // 'ALL' | 'NEEDS_ATTENTION' | 'PRESENT' | 'LATE' | 'MISSING_PUNCH' | 'ABSENT' | 'ON_LEAVE' | 'OVERTIME'
let liveSearchQuery = "";
let cachedOverview = null;
let cachedLiveAttendance = [];
// Set when the backend refuses attendance administration because this browser
// is not an enrolled/trusted café device (Cafe Admin privilege profile is
// SELF_ONLY). Rendered as an actionable banner instead of a silent failure.
let attendanceAccessNotice = "";

function escapeNotice(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[ch]));
}
let cachedServerTime = null;
let selectedRosterCafe = "";

let cachedShifts = [];
let cachedExceptions = [];
let cachedOvertime = [];

const CAFE_NAMES = {};


let cachedCafes = [];

async function loadCafesList() {
  if (cachedCafes.length) return cachedCafes;
  try {
    const res = await apiGet("/cafes");
    cachedCafes = res?.data?.cafes || res?.cafes || (Array.isArray(res?.data) ? res.data : []) || [];
    cachedCafes.forEach(c => {
      const id = c.cafeId || c.code || c.id || c._id;
      if (id) CAFE_NAMES[id] = c.name || id;
    });
  } catch (err) {
    cachedCafes = [];
  }
  return cachedCafes;
}

export function setAttendanceActiveTab(tab) {
  const norm = (tab || "overview").toLowerCase();
  const aliasMap = {
    "shifts": "shifts",
    "shift": "shifts",
    "templates": "shifts",
    "rosters": "roster",
    "daily": "live",
    "approvals": "exceptions",
    "exceptions": "exceptions",
    "reports": "analytics",
    "analytics": "analytics",
    "history": "calendar360",
    "calendar360": "calendar360",
    "calendar": "calendar360",
    "rules": "policies",
    "compliance": "policies",
    "policies": "policies",
    "timesheets": "closure",
    "closure": "closure",
    "qr-scanner": "qrScanner",
    "qrscanner": "qrScanner",
    "qr": "qrScanner",
    "scanner": "qrScanner",
  };
  activeSubTab = aliasMap[norm] || norm || "overview";
}

export function renderAttendance(subroute) {
  if (subroute !== undefined) {
    setAttendanceActiveTab(subroute);
  }
  const role = state.role || state.user?.role || ROLES.MASTER;
  const isPrimary = state.user?.isPrimaryMaster === true;
  const isNormalMaster = role === ROLES.MASTER && !isPrimary;
  const isCafeAdmin = role === ROLES.CAFE_ADMIN;
  const isOwner = role === ROLES.OWNER;

  const assignedCafe = state.user?.primaryCafeId || state.user?.assignedCafeIds?.[0] || state.currentCafeId || "";
  const cafeDisplayName = state.user?.primaryCafeName || CAFE_NAMES[assignedCafe] || (assignedCafe ? `Outlet ${assignedCafe}` : "Assigned Outlet");
  const operatorName = state.user?.name || state.user?.fullName || (isCafeAdmin ? "Duty Lead" : "Zamorin Master");
  const operatorEmpId = state.user?.permanentEmployeeId || state.user?.employeeId || state.user?.userId || "";

  if (activeSubTab && activeSubTab !== "overview") {
    return `
      <div class="page-enter attendance-page-container" style="padding-bottom:60px;">
        <div id="attendance-subpanel-root">
          ${renderActiveSubpanel()}
        </div>
      </div>
    `;
  }

  return `
    <div class="page-enter attendance-page-container" style="padding-bottom:60px;">
      <!-- Page Header & Context Strip -->
      <div style="display:flex; justify-content:space-between; align-items:flex-start; flex-wrap:wrap; gap:16px; margin-bottom:18px; border-bottom:1px solid var(--border-subtle); padding-bottom:16px;">
        <div>
          <div style="display:flex; align-items:center; flex-wrap:wrap; gap:10px; margin-bottom:4px;">
            <h1 class="page-title" style="font-size:23px; font-weight:800; margin:0; color:var(--ink); letter-spacing:-0.3px;">Attendance &amp; Shifts</h1>
            <span class="z-badge info" style="font-size:10.5px; font-weight:700; text-transform:uppercase; letter-spacing:0.5px;">SCR-004</span>
            ${
              isCafeAdmin
                ? `<span class="z-badge warning" style="font-size:10px; font-weight:800; letter-spacing:0.5px;">CAFE OPERATIONS</span>`
                : isPrimary
                ? `<span class="z-badge success" style="font-size:10px; font-weight:800;">PRIMARY MASTER</span>`
                : `<span class="z-badge info" style="font-size:10px; font-weight:800;">OPERATIONAL MASTER</span>`
            }
          </div>

          <p style="font-size:12.5px; color:var(--muted); margin:0 0 8px;">
            ${
              isCafeAdmin
                ? `Today's attendance, live presence, roster, exceptions and attendance operations for this cafe.`
                : `Multi-Café Workforce Presence, Shift Matrix, Employee 360 Calendar, Overtime Governance &amp; Period Closure`
            }
          </p>

          <!-- Fixed Context Strip for Cafe Operations & Master -->
          <div style="display:flex; align-items:center; flex-wrap:wrap; gap:8px; font-size:12px; color:var(--ink);">
            <div style="display:inline-flex; align-items:center; gap:6px; background:var(--surface-sunken); padding:4px 10px; border-radius:6px; border:1px solid var(--line);">
              <span style="font-weight:700; color:var(--bronze-600);">📍 ${isCafeAdmin ? cafeDisplayName : "All Outlets (Portfolio)"}</span>
              ${isCafeAdmin ? `<span style="font-size:11px; color:var(--muted);">· Main Counter Mobile</span>` : ""}
            </div>

            <div style="display:inline-flex; align-items:center; gap:5px; background:var(--surface-sunken); padding:4px 10px; border-radius:6px; border:1px solid var(--line);">
              <span>👤 <strong>${operatorName}</strong></span>
              <span style="font-size:11px; color:var(--muted); font-family:var(--font-mono);">(${operatorEmpId})</span>
            </div>

            <div style="display:inline-flex; align-items:center; gap:5px; background:var(--surface-sunken); padding:4px 10px; border-radius:6px; border:1px solid var(--line); font-family:var(--font-mono); font-size:11.5px;">
              <span style="display:inline-block; width:7px; height:7px; border-radius:50%; background:var(--color-success, #2E7D32);"></span>
              <span>Server Time: <strong id="server-time-indicator">11:35 IST</strong> · Online · Synced</span>
            </div>
          </div>
        </div>

        <div style="display:flex; gap:10px; align-items:center; flex-wrap:wrap;">
          <button class="z-btn z-btn-secondary" id="btn-attendance-qr-scanner" data-attendance-hub-tile="qrScanner" type="button" style="font-size:12.5px; padding:7px 14px; display:inline-flex; align-items:center; gap:6px;">
            📱 <span>Attendance QR &amp; Scanner</span>
          </button>
          <button class="z-btn z-btn-ghost" id="refresh-attendance-btn" type="button" style="font-size:12.5px; padding:7px 14px;">
            🔄 Refresh
          </button>
        </div>
      </div>

      ${
        attendanceAccessNotice
          ? `<div class="alert alert-warn attendance-access-notice" role="status" style="margin-bottom:16px;">
               <div>
                 <b>Attendance administration is locked on this device.</b>
                 ${escapeNotice(attendanceAccessNotice)}
                 Ask for this computer to be approved from
                 <a href="#cafe-ops-devices" style="color:inherit;text-decoration:underline;">Devices &amp; Sessions</a>.
                 Once a master approves it, attendance, overtime and exceptions open here.
               </div>
             </div>`
          : ""
      }

      <!-- Subpanel Content Container -->
      <div id="attendance-subpanel-root">
        ${renderActiveSubpanel()}
      </div>
    </div>
  `;
}

function renderActiveSubpanel() {
  if (activeSubTab === "overview") {
    return renderOverviewSubpanel();
  }

  const role = state.role || state.user?.role || ROLES.MASTER;
  const isCafeAdmin = role === ROLES.CAFE_ADMIN;

  const submodules = {
    live: {
      title: isCafeAdmin ? "Live Attendance & Shift Status" : "Live Multi-Café Attendance",
      icon: "🟢",
      actionsHtml: `
        <button class="z-btn z-btn-secondary z-btn-sm" id="btn-live-show-attendance-qr" type="button" style="font-size:12px; font-weight:700; margin-right:8px;">📱 Attendance QR</button>
        <button class="z-btn z-btn-primary z-btn-sm" id="open-manual-attendance-btn" type="button" style="font-size:12px; font-weight:700;">${isCafeAdmin ? "+ Record attendance" : "+ Record attendance"}</button>
      `
    },
    roster: {
      title: "Shifts & Scheduling Roster",
      icon: "📅",
      desc: "Weekly shift rosters, opening/closing coverage and staff assignments.",
      actionsHtml: ""
    },
    shifts: {
      title: "Shift Master & Templates",
      icon: "⏰",
      desc: "Configure standard café shift templates, working hours, grace periods and meal break allowances.",
      actionsHtml: `<button class="z-btn z-btn-primary z-btn-sm" id="open-create-shift-template-btn" type="button" style="font-size:12px; font-weight:700;">+ New Shift Template</button>`
    },
    calendar360: {
      title: isCafeAdmin ? "Attendance History & Records" : "Employee 360° Attendance History",
      icon: "👤",
      desc: "Monthly punch cards, timesheets, leave balances and individual records.",
      actionsHtml: ""
    },
    exceptions: {
      title: "Attendance Exceptions & Overtime",
      icon: "⚠️",
      desc: "Missing checkouts, late punches, overtime requests and supervisor approvals.",
      actionsHtml: `<button class="z-btn z-btn-primary z-btn-sm" id="open-manual-attendance-btn" type="button" style="font-size:12px; font-weight:700;">${isCafeAdmin ? "+ Record attendance" : "+ Record attendance"}</button>`
    },
    policies: {
      title: isCafeAdmin ? "Attendance Policies & Guidelines" : "Attendance Policies & Compliance Evidence",
      icon: "📜",
      desc: "Grace periods, half-day deduction rules, OT formulas and statutory proofs.",
      actionsHtml: ""
    },
    closure: {
      title: "Payroll Period Timesheet Closure",
      icon: "🔒",
      desc: "Month-end timesheet locks, adjustments reconciliation and payroll handoff.",
      actionsHtml: ""
    },
    analytics: {
      title: "Punctuality & Labour Hours Analytics",
      icon: "📈",
      desc: "Average shift adherence, OT trends, absenteeism rates and peak hour staffing.",
      actionsHtml: `
        <button class="z-btn z-btn-secondary z-btn-sm" id="btn-analytics-attendance-qr-scanner" data-attendance-hub-tile="qrScanner" type="button" style="font-size:12px; font-weight:700; margin-right:8px;">📱 Attendance QR &amp; Scanner</button>
      `
    },
    qrScanner: {
      title: "Attendance QR & Scanner",
      icon: "📱",
      desc: "Secure Attendance Presence Verification — Live rotating QR, kiosk display & diagnostic verification scanner",
      actionsHtml: `<button class="z-btn z-btn-ghost z-btn-sm" id="btn-qr-sub-refresh" type="button" style="font-size:12px;">🔄 Refresh Status</button>`
    },
  };

  const cur = submodules[activeSubTab] || { title: "Submodule", icon: "📁", desc: "", actionsHtml: "" };

  let bodyHtml = "";
  switch (activeSubTab) {
    case "live":
      bodyHtml = renderLiveSubpanel();
      break;
    case "roster":
      bodyHtml = attendancePanelHtml("roster");
      break;
    case "shifts":
      bodyHtml = renderShiftsMasterSubpanel();
      break;
    case "calendar360":
      bodyHtml = attendancePanelHtml("calendar360");
      break;
    case "exceptions":
      bodyHtml = renderExceptionsSubpanel();
      break;
    case "policies":
      bodyHtml = attendancePanelHtml("policies");
      break;
    case "closure":
      bodyHtml = attendancePanelHtml("closure");
      break;
    case "analytics":
      bodyHtml = attendancePanelHtml("analytics");
      break;
    case "qrScanner":
      bodyHtml = renderAttendanceQrScannerPage();
      break;
    default:
      bodyHtml = renderOverviewSubpanel();
  }

  return `
    <div style="display:flex; flex-direction:column; gap:16px;">
      ${renderChildHeader({
        parentLabel: "Attendance & Shifts",
        parentRoute: "attendance",
        childTitle: cur.title,
        icon: cur.icon,
        description: cur.desc,
        backBtnId: "attendance-back-to-hub-btn",
        actionsHtml: cur.actionsHtml || ""
      })}
      <div>
        ${bodyHtml}
      </div>
    </div>
  `;
}

// =============================================================================
// 1. OVERVIEW & PRESENCE SUBPANEL
// =============================================================================
function renderOverviewSubpanel() {
  const role = state.role || state.user?.role || ROLES.MASTER;
  const isCafeAdmin = role === ROLES.CAFE_ADMIN;

  const ov = cachedOverview || {
    kpis: {
      scheduledToday: 0,
      presentNow: 0,
      onTime: 0,
      late: 0,
      absent: 0,
      onLeave: 0,
      missingPunches: 0,
      overtimePending: 0,
    },
    cafeWorkforce: (cachedCafes || []).map(c => ({
      cafeId: c.cafeId || c.code,
      cafeName: c.name || 'Outlet',
      scheduled: 0,
      present: 0,
      adequacyStatus: "ADEQUATE"
    })),
    needsAttention: [],
  };

  const totalExceptions = (ov.kpis.missingPunches || 0) + (ov.kpis.overtimePending || 0) + (ov.kpis.late || 0);

  const attendanceTiles = [
    { id: "live", icon: "🟢", title: isCafeAdmin ? "Live Attendance" : "Live Multi-Café Attendance", subtitle: "Real-time employee clock-ins, biometric scans & duty floor", badge: `${ov.kpis.presentNow || 0} Present`, badgeType: "success" },
    { id: "roster", icon: "📅", title: "Shifts & Roster", subtitle: "Weekly shift schedules, opening/closing coverage & staff shifts", badge: `${ov.kpis.scheduledToday || 0} Rostered`, badgeType: "accent" },
    { id: "shifts", icon: "⏰", title: "Shift Master", subtitle: "Standard shift templates, timing & grace periods", badge: `${cachedShifts.length || 0} Templates`, badgeType: "accent" },
    { id: "calendar360", icon: "👤", title: isCafeAdmin ? "Attendance History" : "Employee Attendance (360)", subtitle: "Monthly punch cards, timesheets & individual attendance", badge: "", badgeType: "" },
    { id: "exceptions", icon: "⚠️", title: "Exceptions & Overtime", subtitle: "Missing checkouts, late punches & overtime authorizations", badge: `${totalExceptions} Items`, badgeType: totalExceptions > 0 ? "warning" : "success" },
    { id: "policies", icon: "📜", title: isCafeAdmin ? "Attendance Rules" : "Policies & Compliance", subtitle: "Grace periods, half-day deduction rules & OT formulas", badge: "", badgeType: "" },
    ...(!isCafeAdmin ? [{ id: "closure", icon: "🔒", title: "Period Closure", subtitle: "Month-end timesheet locks & payroll handover", badge: "", badgeType: "" }] : []),
    { id: "analytics", icon: "📈", title: "Punctuality & Labour Hours Analytics", subtitle: "Average shift adherence, OT trends & peak hour coverage", badge: "", badgeType: "" },
    { id: "qrScanner", icon: "📱", title: "Attendance QR & Scanner", subtitle: "Live rotating QR, kiosk display & diagnostic verification scanner", badge: "", badgeType: "" },
  ];

  return `
    <div style="display:flex; flex-direction:column; gap:24px;">
      <!-- Control Centre Button Hub Section -->
      <div class="module-hub-section">
        <h3 class="module-hub-section-title">Attendance &amp; Workforce Roster Workspaces</h3>
        <div class="module-tile-grid">
          ${attendanceTiles.map((t) => `
            <button class="module-hub-tile" data-attendance-hub-tile="${t.id}" type="button">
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

      <!-- Top Readiness Strip -->
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; background:var(--surface-sunken); padding:12px 18px; border-radius:var(--radius-sm, 8px); border:1px solid var(--line);">
      <div style="display:flex; align-items:center; gap:10px;">
        <span style="font-size:20px;">${totalExceptions > 0 ? "⚠️" : "✅"}</span>
        <div>
          <strong style="font-size:14px; color:var(--ink);">
            ${totalExceptions > 0 ? `${totalExceptions} Attendance Items Require Operational Attention` : "Attendance Operations Clear"}
          </strong>
          <div style="font-size:12px; color:var(--muted);">
            ${totalExceptions > 0 ? "Review exception queue, missing checkouts, and pending overtime records below." : ov.kpis.scheduledToday ? "Nothing needs attention right now." : "No roster is published for today, so late or missing staff cannot be spotted yet."}
          </div>
        </div>
      </div>

      <div style="display:flex; gap:8px;">
        <button class="z-btn z-btn-sm z-btn-ghost view-filter-btn" data-filter="LATE" type="button">Late (${ov.kpis.late})</button>
        <button class="z-btn z-btn-sm z-btn-ghost view-filter-btn" data-filter="MISSING_PUNCH" type="button">Missing Punch (${ov.kpis.missingPunches})</button>
        <button class="z-btn z-btn-sm z-btn-ghost view-filter-btn" data-filter="OVERTIME" type="button">Overtime (${ov.kpis.overtimePending})</button>
      </div>
    </div>

    <!-- Interactive Top KPI Grid (Clickable Filters) -->
    <div class="attendance-kpi-grid" style="display:grid; grid-template-columns:repeat(auto-fit, minmax(135px, 1fr)); gap:12px; margin-bottom:24px;">
      ${clickableKpiCard("Scheduled Today", ov.kpis.scheduledToday, "Rostered Shifts", "var(--ink)", "ALL")}
      ${clickableKpiCard("Present Now", ov.kpis.presentNow, "Checked In / Floor", "var(--color-success, #2E7D32)", "PRESENT")}
      ${clickableKpiCard("On Time", ov.kpis.onTime, "Punctual Check-in", "var(--ink)", "PRESENT")}
      ${clickableKpiCard("Late Arrivals", ov.kpis.late, "Grace Exceeded", ov.kpis.late > 0 ? "var(--color-warning, #ED6C02)" : "var(--muted)", "LATE")}
      ${clickableKpiCard("Absent", ov.kpis.absent, "Unexcused", ov.kpis.absent > 0 ? "var(--color-danger, #D32F2F)" : "var(--muted)", "ABSENT")}
      ${clickableKpiCard("On Leave", ov.kpis.onLeave, "Approved Time Off", "var(--ink)", "ON_LEAVE")}
      ${clickableKpiCard("Missing Checkout", ov.kpis.missingPunches, "Pending Punch", ov.kpis.missingPunches > 0 ? "var(--color-danger)" : "var(--muted)", "MISSING_PUNCH")}
      ${clickableKpiCard("Overtime Pending", ov.kpis.overtimePending, isCafeAdmin ? "Awaiting Review" : "Awaiting Decision", "var(--color-accent-amber, #C89D5C)", "OVERTIME")}
    </div>

    <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(360px, 1fr)); gap:20px; margin-bottom:24px;">
      <!-- Staffing Panel: Single Cafe vs Multi-Cafe -->
      <div class="z-card" style="padding:20px;">
        <h3 style="font-size:15px; font-weight:700; margin:0 0 12px; color:var(--ink); display:flex; justify-content:space-between; align-items:center;">
          <span>${isCafeAdmin ? "Today's Staffing & Shift Coverage" : "Café Workforce & Staffing Adequacy"}</span>
        </h3>

          <div style="display:flex; flex-direction:column; gap:10px;">
            ${ov.cafeWorkforce
              .map(
                (c) => `
              <div style="display:flex; justify-content:space-between; align-items:center; padding:10px 14px; background:var(--surface-sunken); border-radius:6px; border:1px solid var(--line);">
                <div>
                  <strong style="font-size:13.5px; color:var(--ink);">${c.cafeName}</strong>
                  <div style="font-size:11px; color:var(--muted); font-family:var(--font-mono);">${c.cafeId}</div>
                </div>
                <div style="text-align:right;">
                  <span class="z-badge ${c.adequacyStatus === "ADEQUATE" ? "success" : c.adequacyStatus === "UNDERSTAFFED" ? "danger" : ""}" style="font-size:10.5px;">${{ ADEQUATE: "Enough staff", UNDERSTAFFED: "Short of staff" }[c.adequacyStatus] || "No roster"}</span>
                  <div style="font-size:11.5px; color:var(--muted); margin-top:2px;">Rostered: ${c.scheduled} · Present: ${c.present}</div>
                </div>
              </div>
            `
              )
              .join("")}
          </div>
      </div>

      <!-- Latest check-ins -->
      <div class="z-card" style="padding:20px;">
        <h3 style="font-size:15px; font-weight:700; margin:0 0 12px; color:var(--ink);">Latest check-ins today</h3>
        ${cachedLiveAttendance.length ? cachedLiveAttendance.slice(0, 6).map((r) => `
          <div style="display:flex; justify-content:space-between; gap:12px; padding:8px 0; border-bottom:1px solid var(--border-subtle); font-size:13px;">
            <span>${escapeNotice(r.name || r.userId)}</span>
            <strong>${timeText(r.checkInAt)}${r.isLate ? " (late)" : ""}</strong>
          </div>`).join("") : `<p style="font-size:13px; color:var(--muted); margin:0;">Nobody has checked in yet today.</p>`}
      </div>
    </div>

    <!-- Needs Attention Exception Queue -->
    <div class="z-card" style="padding:20px;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px; flex-wrap:wrap; gap:8px;">
        <div>
          <h3 style="font-size:15px; font-weight:700; margin:0 0 2px; color:var(--ink);">Prioritised Attendance Exception Queue</h3>
          <p style="font-size:12px; color:var(--muted); margin:0;">Real-time exceptions requiring operational action or review</p>
        </div>
        <span class="z-badge warning" style="font-size:11px;">${ov.needsAttention.length} Pending</span>
      </div>

      <div style="display:flex; flex-direction:column; gap:10px;">
        ${ov.needsAttention
          .map(
            (item) => `
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; padding:12px 14px; background:var(--surface-sunken); border-radius:6px; border:1px solid var(--line);">
            <div>
              <div style="display:flex; align-items:center; gap:8px;">
                <strong style="font-size:13.5px; color:var(--ink);">${escapeNotice(item.name || item.userId)}</strong>
                <span class="z-badge ${item.severity === "HIGH" ? "danger" : "warning"}" style="font-size:10px;">${item.type.replace(/_/g, " ").toLowerCase()}</span>
              </div>
              <div style="font-size:12px; color:var(--muted); margin-top:3px;">
                ${escapeNotice(CAFE_NAMES[item.cafeId] || item.cafeId)} · ${escapeNotice(item.message)}
              </div>
            </div>

            <div style="display:flex; align-items:center; gap:10px;">
              <button class="z-btn z-btn-sm z-btn-secondary view-employee-history-btn" data-user="${item.userId}" data-cafe="${item.cafeId}" type="button">Open</button>
            </div>
          </div>
        `
          )
          .join("")}
      </div>
    </div>
  `;
}

function clickableKpiCard(title, value, subtitle, valColor, filterStatus) {
  return `
    <div class="z-card kpi-card-clickable" data-kpi-filter="${filterStatus}" style="padding:14px 16px; cursor:pointer; transition:transform 0.1s ease, border-color 0.15s ease;">
      <div style="font-size:11px; font-weight:700; color:var(--muted); text-transform:uppercase; letter-spacing:0.4px; margin-bottom:4px;">${title}</div>
      <div style="font-size:23px; font-weight:800; color:${valColor}; font-family:var(--font-mono); line-height:1.1;">${value}</div>
      <div style="font-size:11px; color:var(--muted); margin-top:4px;">${subtitle}</div>
    </div>
  `;
}

// =============================================================================
// 2. LIVE ATTENDANCE SUBPANEL
// =============================================================================
function renderLiveSubpanel() {
  const role = state.role || state.user?.role || ROLES.MASTER;
  const isCafeAdmin = role === ROLES.CAFE_ADMIN;

  const fallbackCafe = state.user?.assignedCafeIds?.[0] || state.currentCafeId || "";
  const records = cachedLiveAttendance.length > 0 ? cachedLiveAttendance : [];


  // Filter records
  const filtered = records.filter((r) => {
    if (liveFilterStatus === "PRESENT" && r.status !== "CHECKED_IN" && r.status !== "ON_BREAK") return false;
    if (liveFilterStatus === "LATE" && !r.isLate) return false;
    if (liveFilterStatus === "MISSING_PUNCH" && r.status !== "MISSED_PUNCH") return false;
    if (liveFilterStatus === "ABSENT" && r.status !== "ABSENT") return false;
    if (liveFilterStatus === "ON_LEAVE" && r.status !== "ON_LEAVE") return false;

    if (liveSearchQuery) {
      const q = liveSearchQuery.toLowerCase();
      const matchName = (r.name || "").toLowerCase().includes(q);
      const matchId = (r.userId || "").toLowerCase().includes(q);
      const matchRole = (r.role || "").toLowerCase().includes(q);
      if (!matchName && !matchId && !matchRole) return false;
    }
    return true;
  });

  return `
    <div class="z-card" style="padding:22px;">
      <!-- Filter and Search Bar -->
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; margin-bottom:18px;">
        <input type="text" id="live-search-input" class="z-input" placeholder="Search staff by name or EMP ID..." value="${liveSearchQuery}" style="max-width:340px; font-size:13px;" />

        <!-- Quick Filter Chips -->
        <div style="display:flex; gap:6px; flex-wrap:wrap;">
          ${renderFilterChip("ALL", "All Staff")}
          ${renderFilterChip("PRESENT", "Present")}
          ${renderFilterChip("LATE", "Late")}
          ${renderFilterChip("MISSING_PUNCH", "Missing Punch")}
          ${renderFilterChip("ABSENT", "Absent")}
          ${renderFilterChip("ON_LEAVE", "On Leave")}
        </div>
      </div>

      <!-- Live Attendance Table -->
      <div class="table-wrap">
        <table class="z-data-table" style="width:100%;">
          <thead>
            <tr>
              <th>Employee</th>
              ${!isCafeAdmin ? "<th>Location</th>" : ""}
              <th>Status</th>
              <th>Check-In</th>
              <th>Check-Out</th>
              <th>Hours</th>
              <th>Source</th>
              <th>Markers</th>
              <th style="text-align:right;">Actions</th>
            </tr>
          </thead>
          <tbody>
            ${
              filtered.length === 0
                ? `<tr><td colspan="9" style="text-align:center; padding:30px; color:var(--muted);">No attendance records found matching current criteria.</td></tr>`
                : filtered
                    .map(
                      (r) => `
              <tr>
                <td>
                  <strong style="color:var(--ink); font-size:13.5px;">${r.name || r.userId}</strong>
                  <div style="font-size:11.5px; color:var(--color-accent-amber); font-family:var(--font-mono); font-weight:700;">${r.userId}</div>
                </td>
                ${!isCafeAdmin ? `<td><div style="font-size:12.5px; font-family:var(--font-mono);">${r.cafeId}</div></td>` : ""}
                <td>
                  <span class="z-badge ${r.status === "CHECKED_IN" ? "success" : r.status === "ON_BREAK" ? "warning" : r.status === "MISSED_PUNCH" ? "danger" : "info"}" style="font-size:11px; font-weight:700;">
                    ${r.status}
                  </span>
                </td>
                <td style="font-family:var(--font-mono); font-size:12.5px;">${timeText(r.checkInAt)}</td>
                <td style="font-family:var(--font-mono); font-size:12.5px;">${timeText(r.checkOutAt)}</td>
                <td style="font-family:var(--font-mono); font-size:12.5px;">${((r.totalWorkedMinutes || 0) / 60).toFixed(1)} hrs</td>
                <td>
                  <span style="font-size:11px; font-family:var(--font-mono); background:var(--surface-sunken); padding:2px 6px; border-radius:4px; border:1px solid var(--line);">
                    ${r.source || (r.isManualEntry ? "MANUAL" : "QR")}
                  </span>
                </td>
                <td>
                  ${r.isLate ? `<span class="z-badge warning" style="font-size:10px;">LATE</span> ` : ""}
                  ${r.isManualEntry ? `<span class="z-badge info" style="font-size:10px;">MANUAL</span>` : ""}
                </td>
                <td style="text-align:right; white-space:nowrap;">
                  <button class="z-btn z-btn-ghost z-btn-sm view-employee-history-btn" data-user="${r.userId}" data-cafe="${r.cafeId || ""}" type="button" style="font-size:11.5px; padding:4px 8px;">
                    ${isCafeAdmin ? "History" : "360 History"}
                  </button>
                  <button class="z-btn z-btn-sm z-btn-secondary edit-attendance-record-btn" data-attendance-id="${r.attendanceId || r._id}" data-user="${r.userId}" type="button" style="font-size:11.5px; padding:4px 8px; margin-left:4px;">
                    ✏️ Edit
                  </button>
                  <button class="z-btn z-btn-sm z-btn-ghost view-evidence-btn" data-attendance-id="${r.attendanceId || r._id}" data-user="${r.userId}" type="button" title="View Presence Evidence" style="font-size:11.5px; padding:4px 8px; margin-left:4px;">
                    📷 Evidence
                  </button>
                </td>
              </tr>
            `
                    )
                    .join("")
            }
          </tbody>
        </table>
      </div>
    </div>
  `;
}

const timeText = (value) =>
  value ? new Date(value).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" }) : "—";

function renderFilterChip(filterKey, label) {
  const isSelected = liveFilterStatus === filterKey;
  return `
    <button class="z-btn z-btn-sm ${isSelected ? "z-btn-primary" : "z-btn-ghost"} live-filter-chip" data-filter="${filterKey}" type="button" style="font-size:12px; padding:4px 10px;">
      ${label}
    </button>
  `;
}


// =============================================================================
// 3b. SHIFT MASTER SUBPANEL (P1)
// =============================================================================
function renderShiftsMasterSubpanel() {
  const role = state.role || state.user?.role || ROLES.MASTER;
  const isCafeAdmin = role === ROLES.CAFE_ADMIN;
  const activeCafeId = isCafeAdmin
    ? (state.user?.assignedCafeIds?.[0] || state.currentCafeId || "")
    : (selectedRosterCafe || state.currentCafeId || cachedCafes[0]?.cafeId || cachedCafes[0]?.code || "");

  const shifts = (cachedShifts || []).filter(s => {
    if (!activeCafeId) return true;
    return !s.cafeId || s.cafeId === activeCafeId;
  });

  return `
    <div class="z-card" style="padding:22px;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:18px; flex-wrap:wrap; gap:12px; border-bottom:1px solid var(--border-subtle); padding-bottom:16px;">
        <div>
          <h3 style="font-size:17px; font-weight:800; margin:0 0 4px; color:var(--ink);">Shift Master &amp; Standard Templates</h3>
          <p style="font-size:12.5px; color:var(--muted); margin:0;">Standard working hours, grace tolerances, and cafe-specific shift policies.</p>
        </div>
        <div style="display:flex; gap:10px; align-items:center; flex-wrap:wrap;">
          ${!isCafeAdmin ? `
            <div style="display:inline-flex; align-items:center; gap:6px; background:var(--surface-sunken); padding:4px 8px; border-radius:6px; border:1px solid var(--line);">
              <span style="font-size:12px; font-weight:700; color:var(--ink);">🏛️ Outlet:</span>
              <select id="shift-cafe-select" class="z-input" style="font-size:12.5px; padding:4px 8px; width:auto; font-weight:600;">
                <option value="">All Outlets (Portfolio)</option>
                ${cachedCafes.map(c => {
                  const cid = c.cafeId || c.code || c.id || c._id;
                  return `<option value="${cid}" ${activeCafeId === cid ? "selected" : ""}>${cid} · ${c.name || 'Outlet'}</option>`;
                }).join('')}
              </select>
            </div>
          ` : ''}
          <button class="z-btn z-btn-primary z-btn-sm" id="open-create-shift-btn" type="button" style="font-size:12px; font-weight:700;">+ New Shift Template</button>
        </div>
      </div>

      <div style="overflow-x:auto;">
        <table class="z-data-table" style="width:100%; border-collapse:collapse; font-size:13px;">
          <thead>
            <tr style="border-bottom:2px solid var(--border-subtle); text-align:left; font-size:11.5px; color:var(--muted); text-transform:uppercase;">
              <th style="padding:10px 12px;">Shift ID</th>
              <th style="padding:10px 12px;">Name</th>
              <th style="padding:10px 12px;">Scope / Café</th>
              <th style="padding:10px 12px;">Working Hours</th>
              <th style="padding:10px 12px;">Grace</th>
              <th style="padding:10px 12px;">Default</th>
              <th style="padding:10px 12px;">Status</th>
              <th style="padding:10px 12px; text-align:right;">Actions</th>
            </tr>
          </thead>
          <tbody>
            ${shifts.length === 0 ? `
              <tr>
                <td colspan="8" style="padding:32px 12px; text-align:center; color:var(--muted);">
                  <div style="font-size:24px; margin-bottom:6px;">⏰</div>
                  <div style="font-weight:700; color:var(--ink);">No Shift Templates Configured</div>
                  <div style="font-size:12px; margin-top:2px;">Click "+ New Shift Template" to define operational shifts for this café.</div>
                </td>
              </tr>
            ` : shifts.map((s) => `
              <tr style="border-bottom:1px solid var(--border-subtle);">
                <td style="padding:10px 12px; font-family:var(--font-mono); font-weight:700; color:var(--ink); font-size:12px;">${s.shiftId}</td>
                <td style="padding:10px 12px; font-weight:700; color:var(--ink);">${s.name}</td>
                <td style="padding:10px 12px; color:var(--muted); font-size:12px;">${s.cafeId ? (CAFE_NAMES[s.cafeId] || s.cafeId) : '<span class="z-badge info" style="font-size:10px;">ORG-WIDE</span>'}</td>
                <td style="padding:10px 12px; font-family:var(--font-mono); font-size:12.5px;">${s.startTime} – ${s.endTime}</td>
                <td style="padding:10px 12px; font-size:12px; color:var(--muted);">${s.graceMinutes ?? 15} min</td>
                <td style="padding:10px 12px;">${s.isDefault ? '<span class="z-badge success" style="font-size:10.5px; font-weight:700;">DEFAULT</span>' : '<span style="color:var(--muted); font-size:11.5px;">—</span>'}</td>
                <td style="padding:10px 12px;">
                  <span class="z-badge ${s.isActive !== false ? 'success' : 'neutral'}" style="font-size:11px; font-weight:700;">
                    ${s.isActive !== false ? 'ACTIVE' : 'INACTIVE'}
                  </span>
                </td>
                <td style="padding:10px 12px; text-align:right;">
                  <div style="display:inline-flex; gap:6px;">
                    <button class="z-btn z-btn-ghost z-btn-sm edit-shift-template-btn" data-shift-id="${s.shiftId}" type="button" style="font-size:11.5px; padding:4px 8px;">Edit</button>
                    ${s.isActive !== false ? `
                      <button class="z-btn z-btn-ghost z-btn-sm deactivate-shift-btn" data-shift-id="${s.shiftId}" type="button" style="font-size:11.5px; padding:4px 8px; color:var(--color-danger);">Deactivate</button>
                    ` : `
                      <button class="z-btn z-btn-ghost z-btn-sm activate-shift-btn" data-shift-id="${s.shiftId}" type="button" style="font-size:11.5px; padding:4px 8px; color:var(--color-success);">Activate</button>
                    `}
                  </div>
                </td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

// =============================================================================
// 5. EXCEPTIONS & OVERTIME SUBPANEL
// =============================================================================
function renderExceptionsSubpanel() {
  const role = state.role || state.user?.role || ROLES.MASTER;
  const isPrimary = state.user?.isPrimaryMaster === true;
  const isCafeAdmin = role === ROLES.CAFE_ADMIN;

  const otRecords = cachedOvertime || [];
  const exceptions = cachedExceptions || [];

  return `
    <div style="display:flex; flex-direction:column; gap:20px;">
      <!-- Overtime Decision Queue -->
      <div class="z-card" style="padding:20px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px; border-bottom:1px solid var(--border-subtle); padding-bottom:12px;">
          <div>
            <h3 style="font-size:16px; font-weight:800; margin:0 0 2px; color:var(--ink);">Overtime Governance &amp; Decision Queue</h3>
            <p style="font-size:12px; color:var(--muted); margin:0;">
              ${isCafeAdmin ? "Review & recommend overtime for Primary Master decision" : "CAFE_ADMIN verify → Primary Master final decision"}
            </p>
          </div>
          <span class="z-badge ${otRecords.length > 0 ? 'warning' : 'success'}" style="font-size:11px; font-weight:700;">
            ${otRecords.length} Records
          </span>
        </div>

        <div style="overflow-x:auto;">
          <table class="z-data-table" style="width:100%; border-collapse:collapse; font-size:12.5px;">
            <thead>
              <tr style="border-bottom:2px solid var(--border-subtle); text-align:left; font-size:11px; color:var(--muted); text-transform:uppercase;">
                <th style="padding:8px 10px;">Employee</th>
                <th style="padding:8px 10px;">Date</th>
                <th style="padding:8px 10px;">Café</th>
                <th style="padding:8px 10px;">Shift</th>
                <th style="padding:8px 10px;">Worked</th>
                <th style="padding:8px 10px;">Detected OT</th>
                <th style="padding:8px 10px;">Approved OT</th>
                <th style="padding:8px 10px;">Status</th>
                <th style="padding:8px 10px; text-align:right;">Actions</th>
              </tr>
            </thead>
            <tbody>
              ${otRecords.length === 0 ? `
                <tr>
                  <td colspan="9" style="padding:24px; text-align:center; color:var(--muted);">
                    All overtime claims have been processed.
                  </td>
                </tr>
              ` : otRecords.map((r) => `
                <tr style="border-bottom:1px solid var(--border-subtle);">
                  <td style="padding:8px 10px; font-weight:700; color:var(--ink);">${escapeNotice(r.name || r.userId)}</td>
                  <td style="padding:8px 10px; font-family:var(--font-mono); font-size:12px;">${r.businessDate}</td>
                  <td style="padding:8px 10px; color:var(--muted);">${r.cafeId || '—'}</td>
                  <td style="padding:8px 10px;">${r.shiftName || 'Standard'}</td>
                  <td style="padding:8px 10px; font-family:var(--font-mono);">${r.totalWorkedMinutes || 0}m</td>
                  <td style="padding:8px 10px; font-weight:700; color:var(--warning); font-family:var(--font-mono);">${r.detectedOvertimeMinutes || 0}m</td>
                  <td style="padding:8px 10px; font-weight:700; color:var(--color-success); font-family:var(--font-mono);">${r.approvedOvertimeMinutes || 0}m</td>
                  <td style="padding:8px 10px;">
                    <span class="z-badge ${r.overtimeStatus === 'APPROVED_BY_PRIMARY' ? 'success' : (r.overtimeStatus === 'REJECTED' ? 'danger' : 'warning')}" style="font-size:10.5px; font-weight:700;">
                      ${r.overtimeStatus || 'PENDING_REVIEW'}
                    </span>
                  </td>
                  <td style="padding:8px 10px; text-align:right;">
                    <div style="display:inline-flex; gap:6px;">
                      ${isCafeAdmin && r.overtimeStatus === 'PENDING_REVIEW' ? `
                        <button class="z-btn z-btn-primary z-btn-sm recommend-ot-row-btn" data-attendance-id="${r.attendanceId}" type="button" style="font-size:11px; padding:3px 8px;">Recommend</button>
                      ` : ''}
                      ${(isPrimary || role === ROLES.MASTER || role === ROLES.OWNER) && r.overtimeStatus !== 'APPROVED_BY_PRIMARY' ? `
                        <button class="z-btn z-btn-primary z-btn-sm approve-ot-row-btn" data-attendance-id="${r.attendanceId}" data-detected="${r.detectedOvertimeMinutes || 0}" type="button" style="font-size:11px; padding:3px 8px;">Approve</button>
                        <button class="z-btn z-btn-ghost z-btn-sm reject-ot-row-btn" data-attendance-id="${r.attendanceId}" type="button" style="font-size:11px; padding:3px 8px; color:var(--color-danger);">Reject</button>
                      ` : ''}
                    </div>
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>

      <!-- Attendance Exceptions -->
      <div class="z-card" style="padding:20px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px; border-bottom:1px solid var(--border-subtle); padding-bottom:12px;">
          <div>
            <h3 style="font-size:16px; font-weight:800; margin:0 0 2px; color:var(--ink);">Unresolved Attendance Exceptions</h3>
            <p style="font-size:12px; color:var(--muted); margin:0;">Lateness, missing checkouts, conflicts, and validation warnings.</p>
          </div>
          <span class="z-badge ${exceptions.length > 0 ? 'warning' : 'success'}" style="font-size:11px; font-weight:700;">
            ${exceptions.length} Exceptions
          </span>
        </div>

        <div style="overflow-x:auto;">
          <table class="z-data-table" style="width:100%; border-collapse:collapse; font-size:12.5px;">
            <thead>
              <tr style="border-bottom:2px solid var(--border-subtle); text-align:left; font-size:11px; color:var(--muted); text-transform:uppercase;">
                <th style="padding:8px 10px;">ID</th>
                <th style="padding:8px 10px;">Type</th>
                <th style="padding:8px 10px;">Severity</th>
                <th style="padding:8px 10px;">Employee</th>
                <th style="padding:8px 10px;">Date</th>
                <th style="padding:8px 10px;">Status</th>
                <th style="padding:8px 10px;">Description</th>
                <th style="padding:8px 10px; text-align:right;">Action</th>
              </tr>
            </thead>
            <tbody>
              ${exceptions.length === 0 ? `
                <tr>
                  <td colspan="8" style="padding:24px; text-align:center; color:var(--muted);">
                    No unresolved attendance exceptions found.
                  </td>
                </tr>
              ` : exceptions.map((e) => `
                <tr style="border-bottom:1px solid var(--border-subtle);">
                  <td style="padding:8px 10px; font-family:var(--font-mono); font-size:11.5px; color:var(--muted);">${e.exceptionId || '—'}</td>
                  <td style="padding:8px 10px; font-weight:700; color:var(--ink);">${e.type}</td>
                  <td style="padding:8px 10px;">
                    <span class="z-badge ${e.severity === 'HIGH' ? 'danger' : (e.severity === 'MEDIUM' ? 'warning' : 'info')}" style="font-size:10px; font-weight:700;">
                      ${e.severity}
                    </span>
                  </td>
                  <td style="padding:8px 10px; font-weight:600;">${escapeNotice(e.name || e.userId)}</td>
                  <td style="padding:8px 10px; font-family:var(--font-mono); font-size:12px;">${e.businessDate}</td>
                  <td style="padding:8px 10px;">
                    <span class="z-badge ${e.status === 'RESOLVED' ? 'success' : (e.status === 'DISMISSED' ? 'neutral' : 'warning')}" style="font-size:10.5px; font-weight:700;">
                      ${e.status}
                    </span>
                  </td>
                  <td style="padding:8px 10px; color:var(--muted); max-width:260px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${e.description || ''}">
                    ${e.description || '—'}
                  </td>
                  <td style="padding:8px 10px; text-align:right;">
                    ${e.status !== 'RESOLVED' && e.status !== 'DISMISSED' ? `
                      <button class="z-btn z-btn-primary z-btn-sm resolve-exception-row-btn" data-exception-id="${e.exceptionId}" type="button" style="font-size:11px; padding:3px 8px;">Resolve</button>
                    ` : '<span style="font-size:11px; color:var(--muted);">Completed</span>'}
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

// =============================================================================
// EVENT WIRING & STATE BINDING
// =============================================================================
export function wireAttendance(root, subroute) {
  if (subroute !== undefined) {
    activeSubTab = subroute || "overview";
  }

  // Attendance Hub Tiles
  root.querySelectorAll("[data-attendance-hub-tile]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      const tileId = e.currentTarget.dataset.attendanceHubTile;
      navigate("attendance/" + tileId);
    });
  });

  // Dedicated Attendance QR & Scanner button wiring
  root.querySelectorAll("#btn-attendance-qr-scanner, #btn-show-attendance-qr, #btn-live-show-attendance-qr, #btn-analytics-attendance-qr-scanner").forEach((btn) => {
    btn.addEventListener("click", () => {
      navigate("attendance/qr-scanner");
    });
  });

  // Back to Attendance Hub Button
  root.querySelector("#attendance-back-to-hub-btn")?.addEventListener("click", () => {
    navigate("attendance");
  });

  // Navigation tabs (legacy)
  root.querySelectorAll(".attendance-nav-tab").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      activeSubTab = e.currentTarget.dataset.tab;
      rerender(root);
    });
  });

  // Refresh button
  const refreshBtn = root.querySelector("#refresh-attendance-btn");
  if (refreshBtn) {
    refreshBtn.addEventListener("click", async () => {
      await loadLiveAttendanceData();
      rerender(root);
      showToast("Workforce attendance refreshed.", "info");
    });
  }

  // Wire subpanel actions
  wireAttendanceSubpanelActions(root);

  // Initial fetch
  if (!cachedOverview) {
    loadLiveAttendanceData().then(() => {
      if (state.route?.startsWith("attendance") || state.route === "staff-attendance") {
        rerender(root);
      }
    });
  }
}

async function loadLiveAttendanceData() {
  // Already refused for this device — don't hammer the API with the same
  // guaranteed 403 on every repaint/refresh. A full reload re-checks.
  if (attendanceAccessNotice) return;
  try {
    const role = String(state.role || state.user?.role || ROLES.MASTER).toLowerCase();
    const isCafeAdmin = role === ROLES.CAFE_ADMIN;
    const cafeQuery = isCafeAdmin ? `?cafeId=${state.user?.assignedCafeIds?.[0] || state.currentCafeId || ""}` : "";

    const guarded = (promise) =>
      promise.catch((err) => {
        if (
          err?.status === 403 &&
          /untrusted devices/i.test(String(err?.message || ""))
        ) {
          attendanceAccessNotice = String(err.message);
        }
        return null;
      });

    const [ovRes, liveRes, timeRes, shiftsRes, otRes, excRes] = await Promise.all([
      guarded(apiGet(`/api/v1/attendance/overview${cafeQuery}`)),
      guarded(apiGet(`/api/v1/attendance/live${cafeQuery}`)),
      guarded(apiGet("/api/v1/attendance/server-time")),
      guarded(apiGet(`/api/v1/shifts${cafeQuery}`)),
      guarded(apiGet(`/api/v1/attendance/overtime${cafeQuery}`)),
      guarded(apiGet(`/api/v1/attendance/exceptions${cafeQuery}`)),
    ]);

    if (ovRes?.data) cachedOverview = ovRes.data;
    if (liveRes?.data?.attendance) cachedLiveAttendance = liveRes.data.attendance;
    if (timeRes?.data) cachedServerTime = timeRes.data;
    if (shiftsRes?.data?.shifts) cachedShifts = shiftsRes.data.shifts;
    else if (Array.isArray(shiftsRes?.data)) cachedShifts = shiftsRes.data;
    if (otRes?.data?.records) cachedOvertime = otRes.data.records;
    if (excRes?.data?.exceptions) cachedExceptions = excRes.data.exceptions;
  } catch (err) {
    console.warn("Attendance data load notice:", err);
  }
}

async function refreshAttendance(root) {
  await loadLiveAttendanceData();
  rerender(root);
}

function rerender(root) {
  if (!state.route?.startsWith("attendance") && state.route !== "staff-attendance") return;
  // The access notice lives in the page header, not the subpanel. If it was
  // discovered after the first paint, repaint the whole page once so the
  // actionable banner is visible instead of silently rendering zeroes.
  if (
    attendanceAccessNotice &&
    root?.querySelector &&
    !root.querySelector(".attendance-access-notice")
  ) {
    root.innerHTML = renderAttendance();
    wireAttendance(root);
    return;
  }
  const subpanelRoot = root?.querySelector ? root.querySelector("#attendance-subpanel-root") : null;
  if (subpanelRoot) {
    subpanelRoot.innerHTML = renderActiveSubpanel();
    root.querySelectorAll("[data-attendance-hub-tile]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        const tileId = e.currentTarget.dataset.attendanceHubTile;
        navigate("attendance/" + tileId);
      });
    });
    root.querySelector("#attendance-back-to-hub-btn")?.addEventListener("click", () => {
      navigate("attendance");
    });
    wireAttendanceSubpanelActions(root);
  } else {
    root.innerHTML = renderAttendance();
    wireAttendance(root);
  }
}

function wireAttendanceSubpanelActions(root) {
  mountAttendancePanel(root);

  // Clickable KPI filters
  root.querySelectorAll(".kpi-card-clickable").forEach((card) => {
    card.addEventListener("click", (e) => {
      const filter = e.currentTarget.dataset.kpiFilter;
      if (filter === "OVERTIME" || filter === "MISSING_PUNCH") {
        activeSubTab = "exceptions";
      } else {
        liveFilterStatus = filter;
        activeSubTab = "live";
      }
      rerender(root);
    });
  });

  // Filter chips
  root.querySelectorAll(".live-filter-chip").forEach((chip) => {
    chip.addEventListener("click", (e) => {
      liveFilterStatus = e.currentTarget.dataset.filter;
      rerender(root);
    });
  });

  // Top readiness filter buttons
  root.querySelectorAll(".view-filter-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      const filter = e.currentTarget.dataset.filter;
      if (filter === "OVERTIME" || filter === "MISSING_PUNCH") {
        activeSubTab = "exceptions";
      } else {
        liveFilterStatus = filter;
        activeSubTab = "live";
      }
      rerender(root);
    });
  });

  // Live search input
  const searchInput = root.querySelector("#live-search-input");
  if (searchInput) {
    searchInput.addEventListener("input", (e) => {
      liveSearchQuery = e.target.value;
      rerender(root);
    });
  }

  // Attendance History / 360 buttons
  root.querySelectorAll(".view-employee-history-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      showEmployeeHistory(e.currentTarget.dataset.user, e.currentTarget.dataset.cafe);
      activeSubTab = "calendar360";
      rerender(root);
    });
  });

  // Wire QR Scanner subpanel if active
  if (activeSubTab === "qrScanner") {
    wireAttendanceQrScannerPage(root);
  }

  // Edit Attendance Record button (P0-A01)
  root.querySelectorAll(".edit-attendance-record-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      const attId = e.currentTarget.dataset.attendanceId;
      const record = cachedLiveAttendance.find((r) => r.attendanceId === attId);
      if (record) openAttendanceEdit({ record, name: record.name, onDone: () => refreshAttendance(root) });
    });
  });

  // View Presence Evidence button
  root.querySelectorAll(".view-evidence-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      const attId = e.currentTarget.dataset.attendanceId;
      if (attId) {
        openAttendanceEvidenceViewer({ attendanceId: attId });
      } else {
        showToast("No attendance ID associated with this row.", "warning");
      }
    });
  });

  // Show Attendance QR modal button
  root.querySelectorAll("#btn-show-attendance-qr, #btn-live-show-attendance-qr").forEach((btn) => {
    btn.addEventListener("click", () => {
      const role = state.role || state.user?.role || ROLES.MASTER;
      const isCafeAdmin = role === ROLES.CAFE_ADMIN;
      const activeCafe = isCafeAdmin
        ? (state.user?.primaryCafeId || state.user?.assignedCafeIds?.[0] || state.currentCafeId || "")
        : (selectedRosterCafe || state.currentCafeId || state.user?.primaryCafeId || cachedCafes[0]?.cafeId || cachedCafes[0]?.code || "");
      openAttendanceQrModal({ cafeId: activeCafe, cafeName: CAFE_NAMES[activeCafe] || state.currentCafeName || activeCafe });
    });
  });

  // Open Manual Attendance Modal (Both in Header and Child Header)
  root.querySelectorAll("#open-manual-attendance-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      openManualAttendance({ onDone: () => refreshAttendance(root) }).catch((err) => showToast(err.message, "error"));
    });
  });

  // Shift Master: Create Shift Template Modal
  root.querySelectorAll("#open-create-shift-btn, #open-create-shift-template-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      openCreateShiftTemplateModal(root);
    });
  });

  // Shift Master: Edit Shift Template
  root.querySelectorAll(".edit-shift-template-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      const shiftId = e.currentTarget.dataset.shiftId;
      const shift = (cachedShifts || []).find(s => s.shiftId === shiftId);
      if (shift) {
        openCreateShiftTemplateModal(root, shift);
      } else {
        showToast("Shift template details not found in cache.", "warning");
      }
    });
  });

  // Shift Master: Deactivate Shift Template
  root.querySelectorAll(".deactivate-shift-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      const shiftId = e.currentTarget.dataset.shiftId;
      confirmAction(`Deactivate shift template ${shiftId}?`, async () => {
        try {
          await apiPatch(`/shifts/${shiftId}/deactivate`);
          showToast(`Shift template ${shiftId} deactivated.`, "success");
          await loadLiveAttendanceData();
          rerender(root);
        } catch (err) {
          showToast(err.message || "Failed to deactivate shift template.", "error");
        }
      });
    });
  });

  // Shift Master: Activate Shift Template
  root.querySelectorAll(".activate-shift-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      const shiftId = e.currentTarget.dataset.shiftId;
      confirmAction(`Activate shift template ${shiftId}?`, async () => {
        try {
          await apiPatch(`/shifts/${shiftId}/activate`);
          showToast(`Shift template ${shiftId} activated.`, "success");
          await loadLiveAttendanceData();
          rerender(root);
        } catch (err) {
          showToast(err.message || "Failed to activate shift template.", "error");
        }
      });
    });
  });

  // Shift Master: Outlet Selection Filter
  root.querySelector("#shift-cafe-select")?.addEventListener("change", (e) => {
    selectedRosterCafe = e.target.value;
    rerender(root);
  });

  // Overtime Queue: Frontline Admin Recommendation
  root.querySelectorAll(".recommend-ot-row-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      const attendanceId = e.currentTarget.dataset.attendanceId;
      confirmAction("Verify and recommend this overtime record to Master?", async () => {
        try {
          await apiPost("/attendance/overtime/decide", {
            attendanceId,
            decision: "VERIFY_ADMIN",
            reason: "Frontline admin operational verification",
          });
          showToast("Overtime verified and recommended to Master.", "success");
          await loadLiveAttendanceData();
          rerender(root);
        } catch (err) {
          showToast(err.message || "Failed to recommend overtime.", "error");
        }
      });
    });
  });

  // Overtime Queue: Master/Owner Approval
  root.querySelectorAll(".approve-ot-row-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      const attendanceId = e.currentTarget.dataset.attendanceId;
      const detected = Number(e.currentTarget.dataset.detected) || 0;
      confirmAction(`Approve ${detected} minutes overtime with Master authority?`, async () => {
        try {
          await apiPost("/attendance/overtime/decide", {
            attendanceId,
            decision: "APPROVE",
            approvedMinutes: detected,
            reason: "Approved with Master authority for operational coverage",
          });
          showToast("Overtime approved successfully.", "success");
          await loadLiveAttendanceData();
          rerender(root);
        } catch (err) {
          showToast(err.message || "Failed to approve overtime.", "error");
        }
      });
    });
  });

  // Overtime Queue: Master/Owner Rejection
  root.querySelectorAll(".reject-ot-row-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      const attendanceId = e.currentTarget.dataset.attendanceId;
      confirmAction("Reject this overtime claim?", async () => {
        try {
          await apiPost("/attendance/overtime/decide", {
            attendanceId,
            decision: "REJECT",
            reason: "Overtime rejected during audit review",
          });
          showToast("Overtime rejected.", "info");
          await loadLiveAttendanceData();
          rerender(root);
        } catch (err) {
          showToast(err.message || "Failed to reject overtime.", "error");
        }
      });
    });
  });

  // Exceptions Queue: Resolve Row Action
  root.querySelectorAll(".resolve-exception-row-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      const exceptionId = e.currentTarget.dataset.exceptionId;
      openResolveExceptionModal(root, exceptionId);
    });
  });

  // Exceptions & Overtime: Resolve Attendance Exception Action
  root.querySelectorAll(".resolve-exception-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      const empId = e.currentTarget.dataset.empId || "";
      const empName = e.currentTarget.dataset.empName || empId || "";
      openResolveExceptionModal(root, empId, empName);
    });
  });
}

// Modal: Resolve Attendance Exception (Real API)
function openResolveExceptionModal(root, exceptionId) {
  const exc = (cachedExceptions || []).find(e => e.exceptionId === exceptionId);
  const typeStr = exc ? exc.type : "Attendance Exception";
  const userStr = exc ? exc.userId : "Staff";

  openModal({
    title: `Resolve Attendance Exception — ${typeStr}`,
    maxWidth: "520px",
    body: `
      <div style="display:flex; flex-direction:column; gap:14px; font-size:12.5px;">
        <div style="background:var(--surface-sunken); padding:12px; border-radius:8px; border:1px solid var(--line);">
          <div style="font-size:11px; color:var(--muted); text-transform:uppercase; font-weight:700;">Exception Notice</div>
          <div style="font-size:14px; font-weight:800; color:var(--ink); margin-top:2px;">
            ${userStr} · ${typeStr}
          </div>
          <div style="font-size:12px; color:var(--muted); margin-top:2px;">
            ${exc?.description || 'Review exception conditions and authorize resolution.'}
          </div>
        </div>

        <div class="z-form-group" style="margin:0;">
          <label style="font-weight:700; display:block; margin-bottom:4px; color:var(--ink);">Resolution Action *</label>
          <select id="modal-resolve-action" class="z-input" style="font-size:12.5px; width:100%; box-sizing:border-box;">
            <option value="RESOLVE">RESOLVE (Acknowledge and Clear Exception)</option>
            <option value="DISMISS">DISMISS (Not an operational violation)</option>
          </select>
        </div>

        <div class="z-form-group" style="margin:0;">
          <label style="font-weight:700; display:block; margin-bottom:4px; color:var(--ink);">Mandatory Reason / Notes *</label>
          <textarea id="modal-resolve-notes" class="z-input" rows="3" placeholder="e.g. Verified with supervisor; approved prep coverage" style="font-size:12px; width:100%; box-sizing:border-box;" required></textarea>
        </div>
      </div>
    `,
    saveLabel: "Submit Resolution",
    cancelLabel: "Cancel",
    onSave: async () => {
      const action = document.querySelector("#modal-resolve-action")?.value || "RESOLVE";
      const reason = document.querySelector("#modal-resolve-notes")?.value?.trim();
      if (!reason) {
        showToast("A mandatory reason is required to resolve or dismiss an exception.", "error");
        return false;
      }
      try {
        const res = await apiPost(`/attendance/exceptions/${exceptionId}/resolve`, { action, reason });
        if (res?.success) {
          showToast(`Exception ${action.toLowerCase()}d successfully.`, "success");
          await loadLiveAttendanceData();
          rerender(root);
        }
      } catch (err) {
        showToast(err.message || "Failed to resolve exception.", "error");
        return false;
      }
    },
  });
}

// Modal: Create or Edit Shift Template (P1)
function openCreateShiftTemplateModal(root, shiftToEdit = null) {
  const isEditing = Boolean(shiftToEdit);
  const role = state.role || state.user?.role || ROLES.MASTER;
  const isCafeAdmin = role === ROLES.CAFE_ADMIN;
  const activeCafeId = isCafeAdmin
    ? (state.user?.assignedCafeIds?.[0] || state.currentCafeId || "")
    : (selectedRosterCafe || state.currentCafeId || "");

  openModal({
    title: isEditing ? `Edit Shift Template — ${shiftToEdit.name}` : "Create New Shift Template",
    maxWidth: "520px",
    body: `
      <div style="display:flex; flex-direction:column; gap:14px; font-size:12.5px;">
        <div class="z-form-group" style="margin:0;">
          <label style="font-weight:700; display:block; margin-bottom:4px; color:var(--ink);">Shift Name *</label>
          <input type="text" id="modal-shift-name" class="z-input" placeholder="e.g. Morning Roastery Shift" value="${shiftToEdit?.name || ''}" style="width:100%; box-sizing:border-box; font-size:12.5px;" required />
        </div>

        <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px;">
          <div class="z-form-group" style="margin:0;">
            <label style="font-weight:700; display:block; margin-bottom:4px; color:var(--ink);">Start Time (HH:MM) *</label>
            <input type="time" id="modal-shift-start" class="z-input" value="${shiftToEdit?.startTime || '09:00'}" style="width:100%; box-sizing:border-box; font-size:12.5px;" required />
          </div>
          <div class="z-form-group" style="margin:0;">
            <label style="font-weight:700; display:block; margin-bottom:4px; color:var(--ink);">End Time (HH:MM) *</label>
            <input type="time" id="modal-shift-end" class="z-input" value="${shiftToEdit?.endTime || '17:30'}" style="width:100%; box-sizing:border-box; font-size:12.5px;" required />
          </div>
        </div>

        <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px;">
          <div class="z-form-group" style="margin:0;">
            <label style="font-weight:700; display:block; margin-bottom:4px; color:var(--ink);">Grace Minutes</label>
            <input type="number" id="modal-shift-grace" class="z-input" value="${shiftToEdit?.graceMinutes ?? 15}" min="0" max="60" style="width:100%; box-sizing:border-box; font-size:12.5px;" />
          </div>
          <div class="z-form-group" style="margin:0;">
            <label style="font-weight:700; display:block; margin-bottom:4px; color:var(--ink);">Café Scope</label>
            <select id="modal-shift-cafe" class="z-input" style="width:100%; box-sizing:border-box; font-size:12.5px;" ${isCafeAdmin ? 'disabled' : ''}>
              <option value="">Org-Wide (All Cafés)</option>
              ${cachedCafes.map(c => {
                const cid = c.cafeId || c.code || c.id || c._id;
                const isSel = (shiftToEdit?.cafeId === cid) || (!shiftToEdit && activeCafeId === cid);
                return `<option value="${cid}" ${isSel ? 'selected' : ''}>${cid} · ${c.name || 'Outlet'}</option>`;
              }).join('')}
            </select>
          </div>
        </div>

        <div style="display:flex; align-items:center; gap:8px;">
          <input type="checkbox" id="modal-shift-default" ${shiftToEdit?.isDefault ? 'checked' : ''} />
          <label for="modal-shift-default" style="font-weight:600; color:var(--ink); cursor:pointer;">Set as Default Shift for this café</label>
        </div>

        <div class="z-form-group" style="margin:0;">
          <label style="font-weight:700; display:block; margin-bottom:4px; color:var(--ink);">Description</label>
          <textarea id="modal-shift-desc" class="z-input" rows="2" placeholder="Operational details, opening checklist duties..." style="width:100%; box-sizing:border-box; font-size:12px;">${shiftToEdit?.description || ''}</textarea>
        </div>
      </div>
    `,
    saveLabel: isEditing ? "Save Changes" : "Create Shift Template",
    cancelLabel: "Cancel",
    onSave: async () => {
      const name = document.querySelector("#modal-shift-name")?.value?.trim();
      const startTime = document.querySelector("#modal-shift-start")?.value?.trim();
      const endTime = document.querySelector("#modal-shift-end")?.value?.trim();
      const graceMinutes = Number(document.querySelector("#modal-shift-grace")?.value) || 15;
      const cafeId = isCafeAdmin ? activeCafeId : (document.querySelector("#modal-shift-cafe")?.value || null);
      const isDefault = document.querySelector("#modal-shift-default")?.checked || false;
      const description = document.querySelector("#modal-shift-desc")?.value?.trim() || "";

      if (!name || !startTime || !endTime) {
        showToast("Shift name, start time, and end time are required.", "error");
        return false;
      }

      try {
        if (isEditing) {
          const res = await apiPatch(`/shifts/${shiftToEdit.shiftId}`, {
            name, startTime, endTime, graceMinutes, cafeId, isDefault, description,
          });
          if (res?.success) showToast("Shift template updated successfully.", "success");
        } else {
          const res = await apiPost("/shifts", {
            name, startTime, endTime, graceMinutes, cafeId, isDefault, description,
          });
          if (res?.success) showToast("Shift template created successfully.", "success");
        }
        await loadLiveAttendanceData();
        rerender(root);
      } catch (err) {
        showToast(err.message || "Failed to save shift template.", "error");
        return false;
      }
    },
  });
}

// =============================================================================
// MODAL: ROTATING ATTENDANCE QR DISPLAY (STAFF CHECK-IN / CHECK-OUT)
// =============================================================================
export function openAttendanceQrModal({ cafeId, cafeName } = {}) {
  let existing = document.getElementById("attendance-qr-modal");
  if (existing) {
    if (typeof existing._cleanup === "function") existing._cleanup();
    existing.remove();
  }

  const activeCafeId = cafeId || state.user?.primaryCafeId || state.user?.assignedCafeIds?.[0] || state.currentCafeId || "ZC-MAIN";
  const activeCafeName = cafeName || CAFE_NAMES[activeCafeId] || state.currentCafeName || "Main Outlet";

  const modal = document.createElement("div");
  modal.id = "attendance-qr-modal";
  modal.className = "modal-backdrop open flex items-center justify-center";
  modal.style.cssText = "position:fixed; inset:0; background:rgba(0,0,0,0.85); z-index:1060; padding:16px; backdrop-filter:blur(4px);";

  let rotationTimer = null;
  let countdownTimer = null;
  let countdownSeconds = 45;

  const cleanup = () => {
    if (rotationTimer) clearInterval(rotationTimer);
    if (countdownTimer) clearInterval(countdownTimer);
    rotationTimer = null;
    countdownTimer = null;
  };
  modal._cleanup = cleanup;

  const close = () => {
    cleanup();
    modal.remove();
  };

  modal.innerHTML = `
    <div class="z-card" id="attendance-qr-card" style="width:100%; max-width:440px; padding:24px; background:var(--bg-surface-1, #18181b); border-radius:var(--radius-lg, 12px); box-shadow:var(--shadow-2xl); border:1px solid var(--border-subtle, #3f3f46); text-align:center; color:var(--text-primary, #f4f4f5);">
      <div class="flex items-center justify-between" style="margin-bottom:12px;">
        <div style="font-size:15px; font-weight:800; color:var(--brand-gold, #c89d5c); display:flex; align-items:center; gap:6px;">
          <span>📱</span>
          <span>Attendance Punch QR</span>
        </div>
        <div style="display:flex; gap:6px;">
          <button class="z-btn z-btn-xs z-btn-ghost" id="qr-modal-fullscreen-btn" type="button" title="Toggle Fullscreen" style="font-size:12px;">⛶</button>
          <button class="z-btn z-btn-xs z-btn-ghost" id="qr-modal-close-btn" type="button" style="font-size:16px;">✕</button>
        </div>
      </div>

      <div style="font-size:18px; font-weight:800; color:#ffffff; margin-bottom:2px;" id="qr-modal-cafe-title">
        ${activeCafeName}
      </div>
      <div style="font-size:11.5px; color:var(--text-muted, #a1a1aa); font-family:var(--font-mono, monospace); margin-bottom:16px;">
        Café ID: ${activeCafeId} · IST Synced
      </div>

      <!-- Rotating QR Container -->
      <div id="qr-modal-svg-wrap" style="background:#ffffff; padding:14px; border-radius:12px; display:inline-flex; align-items:center; justify-content:center; margin-bottom:16px; min-width:240px; min-height:240px; box-shadow:0 10px 25px rgba(0,0,0,0.5);">
        <div class="za-spinner" style="width:32px; height:32px; border:3px solid rgba(0,0,0,0.1); border-top-color:#c89d5c; border-radius:50%; animation:spin 0.8s linear infinite;"></div>
      </div>

      <div style="font-size:12.5px; font-weight:600; color:var(--text-secondary, #d4d4d8); margin-bottom:14px;">
        Staff scan this QR code using their mobile Attendance Check-In / Check-Out
      </div>

      <div class="flex justify-between items-center" style="padding:10px 14px; background:var(--bg-surface-2, #27272a); border-radius:8px; font-size:12px;">
        <span>Auto-rotates in: <strong id="qr-modal-timer" style="color:var(--brand-gold, #c89d5c); font-family:var(--font-mono, monospace); font-size:13px;">45s</strong></span>
        <span id="qr-modal-status" class="z-badge z-badge-mint" style="font-size:10.5px;">● ACTIVE</span>
      </div>
    </div>
  `;

  document.body.appendChild(modal);

  modal.querySelector("#qr-modal-close-btn")?.addEventListener("click", close);
  modal.querySelector("#qr-modal-fullscreen-btn")?.addEventListener("click", () => {
    const card = modal.querySelector("#attendance-qr-card");
    if (!document.fullscreenElement) {
      card?.requestFullscreen?.().catch(() => {});
    } else {
      document.exitFullscreen?.().catch(() => {});
    }
  });

  const svgWrap = modal.querySelector("#qr-modal-svg-wrap");
  const timerEl = modal.querySelector("#qr-modal-timer");
  const statusEl = modal.querySelector("#qr-modal-status");

  async function fetchChallenge() {
    if (statusEl) {
      statusEl.className = "z-badge z-badge-gold";
      statusEl.textContent = "● ROTATING";
    }

    try {
      const res = await apiGet(`/attendance/qr/active?cafeId=${encodeURIComponent(activeCafeId)}`);
      if (res?.data?.qrToken) {
        countdownSeconds = Math.max(1, res.data.secondsRemaining || 45);
        if (svgWrap) {
          const svg = generateQrSvg(res.data.qrToken, { size: 240, margin: 2 });
          svgWrap.innerHTML = svg;
        }
        if (statusEl) {
          statusEl.className = "z-badge z-badge-mint";
          statusEl.textContent = "● ACTIVE";
        }
      }
    } catch (err) {
      if (statusEl) {
        statusEl.className = "z-badge z-badge-coral";
        statusEl.textContent = "● ERROR";
      }
      if (svgWrap) {
        svgWrap.innerHTML = `<div style="color:#ef4444; font-size:12px; font-weight:700;">Challenge Error</div>`;
      }
    }
  }

  fetchChallenge();

  countdownTimer = setInterval(() => {
    countdownSeconds -= 1;
    if (timerEl) timerEl.textContent = `${Math.max(0, countdownSeconds)}s`;
    if (countdownSeconds <= 0) {
      fetchChallenge();
    }
  }, 1000);
}




