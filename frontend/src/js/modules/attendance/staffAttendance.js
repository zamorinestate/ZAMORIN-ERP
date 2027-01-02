// =============================================================================
// ZAMORIN CAFE ERP — STAFF MY ATTENDANCE (EMP-SCR-003)
//
// Complete production-grade Employee Attendance & Shifts Self-Service module.
// Conforms 100% to Zamorin Design System tokens and canonical attendance ZIP.
// Strictly SELF-SERVICE ONLY. Zero coworker leakage.
// Includes all P1 Core and P2 Premium options (Trends, Explainer, Attachment,
// Export formats, Overtime Timeline, Audit History, Readiness Check).
// =============================================================================

import { exportGrid } from "../../utils/exportFile.js";
import { state } from "../../state.js";
import { showToast } from "../../components.js";
import { icon } from "../../icons.js";
import { apiGet, apiPost } from "../../apiClient.js";
import {
  openCamera,
  stopCamera,
  captureFrameAsBlob,
  scanQrFromVideo,
  getCurrentPosition,
} from "../../utils/cameraGeo.js";
import { openAttendanceEvidenceViewer } from "./attendanceEvidenceViewer.js";
import { CANONICAL_ZAMORIN_COMPANY_LOGO_SVG } from "../../utils/qrCodeGen.js";
import { esc as escapeHtml } from "../../pages/frontdesk/channelOrderKit.js";
import { setupModalA11y } from "../../utils/modalA11y.js";

let activeTab = "TODAY"; // 'TODAY' | 'ROSTER' | 'CALENDAR' | 'TIMECARD' | 'CORRECTIONS' | 'ATTESTATION'
let clockTimer = null;
const indiaToday = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
let currentMonth = indiaToday().slice(0, 7);
let serverTimeOffset = 0;
let cachedToday = null;
let cachedStatus = null; // what the server says can be done now, and a day left without a check-out
let loadedFor = null; // the person the cached lists belong to
let cachedShift = null;
let cachedSchedule = [];
let cachedHistory = [];
let cachedSummary = null;
let cachedCorrections = [];
let historyFilter = "ALL";
let historyFilterStatus = "ALL";

export function renderStaffAttendance() {
  const person = state.user?.userId || "";
  if (currentMonth !== indiaToday().slice(0, 7)) {
    currentMonth = indiaToday().slice(0, 7);
    cachedHistory = [];
    cachedSummary = null;
  }
  if (loadedFor !== person) {
    loadedFor = person;
    cachedToday = cachedStatus = cachedShift = cachedSummary = null;
    cachedSchedule = [];
    cachedHistory = [];
    cachedCorrections = [];
  }
  return `
    <div class="page-enter staff-attendance-root" id="staff-attendance-page-container" style="padding-bottom:60px;">
      <!-- Header Mount -->
      <div id="attendance-header-mount">
        ${renderHeader()}
      </div>

      <!-- Navigation Tabs -->
      <div class="z-card" style="padding:8px 12px; margin-bottom:20px; background:var(--bg-surface-1); border-radius:var(--radius-lg); box-shadow:var(--shadow-sm);">
        <div class="flex items-center gap-xs flex-wrap" id="attendance-nav-tabs">
          ${renderNavTab("TODAY", "Today's Shift & Punch ⏱️")}
          ${renderNavTab("ROSTER", "Weekly Roster 🗓️")}
          ${renderNavTab("CALENDAR", "Monthly Calendar 📅")}
          ${renderNavTab("TIMECARD", "Timecard & History 📋")}
          ${renderNavTab("CORRECTIONS", "Corrections & Issues ⚡")}
          ${renderNavTab("ATTESTATION", "Attestation & Statement 📄")}
        </div>
      </div>

      <!-- Tab Content Mount -->
      <div id="attendance-tab-content">
        ${renderActiveTabContent()}
      </div>
    </div>
  `;
}

function renderHeader() {
  const now = new Date(Date.now() + serverTimeOffset);
  const istTime = now.toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: true });
  const istDate = now.toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", weekday: "short", day: "numeric", month: "short", year: "numeric" });

  return `
    <div class="page-header" style="display:flex; justify-content:space-between; align-items:flex-start; flex-wrap:wrap; gap:16px; margin-bottom:20px;">
      <div>
        <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
          <h1 style="font-size:24px; font-weight:700; margin:0; color:var(--ink);">My Attendance &amp; Shifts</h1>
        </div>
        <p style="font-size:13px; color:var(--muted); margin:4px 0 0;"><span id="my-cafe-name">${escapeHtml(cachedShift?.assignedCafeName || state.user?.primaryCafeName || state.user?.primaryCafeId || "")}</span></p>
      </div>

      <!-- Live Server Clock Badge -->
      <div class="z-card" style="padding:8px 14px; background:var(--surface); border-radius:10px; border:1px solid var(--line); box-shadow:var(--shadow-xs); display:flex; align-items:center; gap:12px; flex-shrink:0;">
        <div>
          <div style="font-size:10px; font-weight:700; color:#059669; text-transform:uppercase; letter-spacing:0.04em; display:flex; align-items:center; gap:4px;">
            <span>●</span>
            <span>TIME IN INDIA</span>
          </div>
          <div id="live-server-clock" style="font-size:16px; font-weight:800; color:var(--ink); font-family:var(--font-mono, monospace); line-height:1.2; margin-top:2px;">
            ${istTime}
          </div>
          <div style="font-size:11px; color:var(--muted);">${istDate}</div>
        </div>
        <button class="z-btn z-btn-xs z-btn-ghost" id="btn-sync-time" title="Resync server clock" style="padding:4px 8px;" type="button">
          ${icon("refresh", 13)}
        </button>
      </div>
    </div>
  `;
}

function renderNavTab(tabId, label) {
  const isActive = activeTab === tabId;
  return `
    <button class="z-btn z-btn-sm ${isActive ? "z-btn-primary" : "z-btn-ghost"}" data-tab-id="${tabId}" type="button" style="border-radius:var(--radius-md); font-weight:${isActive ? "700" : "500"}; font-size:12.5px; padding:6px 14px;">
      ${label}
    </button>
  `;
}

function renderActiveTabContent() {
  switch (activeTab) {
    case "TODAY":
      return renderTodayTab();
    case "ROSTER":
      return renderWeeklyRosterTab();
    case "CALENDAR":
      return renderCalendarTab();
    case "TIMECARD":
      return renderTimecardTab();
    case "CORRECTIONS":
      return renderCorrectionsTab();
    case "ATTESTATION":
      return renderAttestationTab();
    default:
      return renderTodayTab();
  }
}

// ── 1. TODAY TAB ─────────────────────────────────────────────────────────────
function renderTodayTab() {
  const today = cachedToday;
  const shift = cachedShift || {};
  const planned = Boolean(shift.scheduledStartAt && shift.scheduledEndAt);

  const status = today ? today.status : "NOT_STARTED";
  const isOnBreak = status === "ON_BREAK";
  const isCheckedIn = status === "CHECKED_IN";
  const isCheckedOut = Boolean(today?.checkInAt) && !isCheckedIn && !isOnBreak;
  const forgottenDate = cachedStatus?.forgottenDate;

  let statusBadge = `<span class="z-badge z-badge-subtle" style="font-size:11px;">NOT STARTED</span>`;
  let statusText = "You have not checked in for today's shift yet.";
  if (isCheckedIn) {
    statusBadge = `<span class="z-badge z-badge-mint" style="font-size:11px; font-weight:700;">CHECKED IN</span>`;
    statusText = `Checked in at ${formatTimeStr(today.checkInAt)}. Shift in progress.`;
  } else if (isOnBreak) {
    statusBadge = `<span class="z-badge" style="font-size:11px; font-weight:700; background:rgba(245,158,11,0.15); color:#d97706; padding:3px 8px; border-radius:10px;">ON BREAK</span>`;
    statusText = "You are on a break.";
  } else if (isCheckedOut) {
    statusBadge = `<span class="z-badge z-badge-gold" style="font-size:11px; font-weight:700;">ATTENDANCE COMPLETED</span>`;
    statusText = today.checkOutAt ? `Checked out at ${formatTimeStr(today.checkOutAt)}. You worked ${hoursText(today.totalWorkedMinutes)}.` : "Today is recorded.";
  }

  return `
    ${forgottenDate ? `
    <div class="z-card flex items-center justify-between flex-wrap gap-sm" role="status" style="padding:16px 20px; margin-bottom:16px; border-color:var(--color-accent-coral);">
      <div><strong>You did not check out on ${formatDateStr(forgottenDate)}</strong>
        <div style="font-size:13px;">You can start today as usual. Tell your manager when you left that day.</div></div>
      <button class="z-btn z-btn-sm z-btn-primary btn-fix-missing-punch" data-date="${escapeHtml(forgottenDate)}" type="button">Add check-out time</button>
    </div>` : ""}
    <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(min(320px, 100%), 1fr)); gap:20px; margin-bottom:24px;">
      <!-- Shift & Status Card -->
      <div class="z-card" style="padding:22px; background:var(--bg-surface-1); border-radius:var(--radius-lg); box-shadow:var(--shadow-sm); border:1px solid var(--border-subtle);">
        <div class="flex items-center justify-between" style="margin-bottom:14px;">
          <div style="font-size:12px; font-weight:700; color:var(--text-secondary); text-transform:uppercase; letter-spacing:0.04em;">
            Today's Assigned Shift
          </div>
          ${statusBadge}
        </div>

        <div style="font-size:18px; font-weight:800; color:var(--text-primary); margin-bottom:4px;">
          ${escapeHtml(planned ? shift.shiftName || "Your shift" : "No shift planned today")}
        </div>
        <div style="font-size:13px; color:var(--text-muted); margin-bottom:16px;">
          ${escapeHtml(shift.assignedCafeName || state.user?.primaryCafeName || state.user?.primaryCafeId || "")}
        </div>
        <p style="font-size:13px; margin:0 0 14px;">${statusText}</p>

        <!-- Shift details grid -->
        <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px; padding:12px; background:var(--bg-surface-2); border-radius:var(--radius-md); margin-bottom:18px;">
          <div>
            <div style="font-size:11px; color:var(--text-muted);">Scheduled Hours</div>
            <div style="font-size:13px; font-weight:700; color:var(--text-primary);">
              ${planned ? `${formatTimeStr(shift.scheduledStartAt)} – ${formatTimeStr(shift.scheduledEndAt)}` : "Not planned"}
            </div>
          </div>
          <div>
            <div style="font-size:11px; color:var(--text-muted);">Break taken today</div>
            <div style="font-size:13px; font-weight:700; color:var(--text-primary);">
              ${today?.breakMinutes || 0} min
            </div>
          </div>
        </div>

        <!-- Punch CTA -->
        <div style="margin-top:10px; display:flex; flex-direction:column; gap:10px;">
          ${!isCheckedIn && !isOnBreak && !isCheckedOut
            ? `<button class="z-btn z-btn-primary z-btn-block" id="btn-trigger-checkin" style="padding:12px; font-size:15px; font-weight:800;">
                ${icon("check", 16)} Check In
               </button>`
            : isCheckedIn
            ? `<div style="display:grid; grid-template-columns:1fr 1fr; gap:10px;">
                <button class="z-btn z-btn-secondary z-btn-block" id="btn-trigger-break-start" style="padding:12px; font-size:14px; font-weight:700;">
                  ☕ Start Break
                </button>
                <button class="z-btn z-btn-coral z-btn-block" id="btn-trigger-checkout" style="padding:12px; font-size:14px; font-weight:800; background:var(--color-accent-coral);">
                  ${icon("check", 16)} Check Out
                </button>
              </div>`
            : isOnBreak
            ? `<div style="display:grid; grid-template-columns:1fr 1fr; gap:10px;">
                <button class="z-btn z-btn-primary z-btn-block" id="btn-trigger-break-end" style="padding:12px; font-size:14px; font-weight:700;">
                  ▶ End Break
                </button>
                <button class="z-btn z-btn-coral z-btn-block" id="btn-trigger-checkout" style="padding:12px; font-size:14px; font-weight:800; background:var(--color-accent-coral);">
                  ${icon("check", 16)} Check Out
                </button>
              </div>`
            : `<div class="z-pill z-pill-mint flex items-center justify-center gap-xs" style="padding:10px; font-size:13px; font-weight:700;">
                ✓ Today's attendance is recorded
               </div>`
          }
        </div>

        <div style="font-size:11.5px; color:var(--text-muted); text-align:center; margin-top:12px;">
          🔒 You need the café's QR code, your location and a photo.
        </div>
      </div>

      <div class="z-card" style="padding:22px;">
        <div>
          <h3 style="font-size:15px; margin:0 0 10px;">Before you check in or out</h3>
          <ul style="margin:0 0 16px; padding-left:18px; font-size:13px; line-height:1.7;">
            <li>Be at the café with your location switched on.</li>
            <li>Allow the camera, and scan the attendance code shown on the café screen.</li>
            <li>Take a clear photo of your face.</li>
          </ul>
        </div>

        <!-- Discrepancy trigger -->
        <div style="padding-top:12px; border-top:1px solid var(--border-subtle); display:flex; align-items:center; justify-content:space-between;">
          <span style="font-size:11.5px; color:var(--text-muted);">Discrepancy or missed punch?</span>
          <button class="z-btn z-btn-xs z-btn-ghost" id="btn-request-correction-today" style="color:var(--brand-gold); font-weight:600;">
            Request Correction →
          </button>
        </div>
      </div>
    </div>

    <!-- Attendance Policy Explainer Card (P2 Premium Option) -->
    <div class="z-card" style="padding:18px 22px; background:var(--bg-surface-1); border-radius:var(--radius-lg); box-shadow:var(--shadow-sm); border:1px solid var(--border-subtle); margin-bottom:24px;">
      <div class="flex items-center justify-between cursor-pointer" id="explainer-toggle-btn">
        <div style="font-size:14px; font-weight:700; color:var(--text-primary); display:flex; align-items:center; gap:8px;">
          <span>📖</span>
          <span>Attendance Rules &amp; Privacy Policy Explainer</span>
        </div>
        <span style="font-size:12px; color:var(--brand-gold); font-weight:600;">View Rules ▾</span>
      </div>

      <div id="explainer-content" style="margin-top:14px; padding-top:14px; border-top:1px solid var(--border-subtle); display:grid; grid-template-columns:repeat(auto-fit, minmax(240px, 1fr)); gap:14px; font-size:12px; color:var(--text-secondary);">
        <div style="padding:10px; background:var(--bg-surface-2); border-radius:var(--radius-sm);">
          <div style="font-weight:700; color:var(--text-primary); margin-bottom:2px;">⏱️ Grace Period</div>
          <div>Your shift sets how many minutes after its start still count as on time.</div>
        </div>
        <div style="padding:10px; background:var(--bg-surface-2); border-radius:var(--radius-sm);">
          <div style="font-weight:700; color:var(--text-primary); margin-bottom:2px;">☕ Unpaid Break</div>
          <div>Breaks are not paid. Tap Start Break and End Break, and only that time is taken off.</div>
        </div>
        <div style="padding:10px; background:var(--bg-surface-2); border-radius:var(--radius-sm);">
          <div style="font-weight:700; color:var(--text-primary); margin-bottom:2px;">📍 Geofence Privacy</div>
          <div>Your location is checked only when you check in or out. You are not followed in between.</div>
        </div>
        <div style="padding:10px; background:var(--bg-surface-2); border-radius:var(--radius-sm);">
          <div style="font-weight:700; color:var(--text-primary); margin-bottom:2px;">🔒 Evidence Retention</div>
          <div>Only you and your managers can open your photo. Photos older than 90 days can be deleted.</div>
        </div>
      </div>
    </div>

    <!-- Recent Punches Strip -->
    <div class="z-card" style="padding:20px; background:var(--bg-surface-1); border-radius:var(--radius-lg); box-shadow:var(--shadow-sm); border:1px solid var(--border-subtle);">
      <div class="flex items-center justify-between" style="margin-bottom:14px;">
        <div style="font-size:14px; font-weight:700; color:var(--text-primary);">
          Recent Attendance History
        </div>
        <button class="z-btn z-btn-xs z-btn-ghost" id="btn-view-full-history" style="color:var(--brand-gold);">
          View Full History →
        </button>
      </div>

      <div style="display:flex; flex-direction:column; gap:8px;">
        ${renderRecentHistoryRows()}
      </div>
    </div>
  `;
}

function renderRecentHistoryRows() {
  if (cachedHistory.length === 0) {
    return '<div style="padding:16px; text-align:center; color:var(--text-muted); font-size:13px;">No recent attendance history available.</div>';
  }

  const list = cachedHistory.filter((r) => r.businessDate <= indiaToday()).slice(0, 4);
  return list.map((r) => `
    <div class="flex items-center justify-between flex-wrap gap-sm" style="padding:10px 14px; background:var(--bg-surface-2); border-radius:var(--radius-sm); border:1px solid var(--border-subtle);">
      <div>
        <div style="font-size:13px; font-weight:700; color:var(--text-primary);">${formatDateStr(r.businessDate)}</div>
        <div style="font-size:11.5px; color:var(--text-muted);">
          ${r.checkInAt ? `${formatTimeStr(r.checkInAt)} – ${formatTimeStr(r.checkOutAt)} · ${hoursText(r.totalWorkedMinutes)}` : "No times recorded"}
        </div>
      </div>
      <div class="flex items-center gap-xs">
        ${r.isLate ? `<span class="z-badge z-badge-coral" style="font-size:10.5px;">Late</span>` : ""}
        <span class="z-badge ${r.status === "CHECKED_OUT" ? "z-badge-mint" : r.status === "HOLIDAY" ? "z-badge-gold" : "z-badge-subtle"}" style="font-size:10.5px;">
          ${statusName(r.status)}
        </span>
      </div>
    </div>
  `).join("");
}


// ── 1B. WEEKLY ROSTER TAB ───────────────────────────────────────────────────
function renderWeeklyRosterTab() {
  const schedule = cachedSchedule || [];
  const cafeName = escapeHtml(cachedShift?.assignedCafeName || state.user?.primaryCafeName || state.user?.primaryCafeId || "your café");

  // Calculate stats
  const totalAssigned = schedule.filter(s => !s.isWeeklyOff).length;
  const weeklyOffs = schedule.filter(s => s.isWeeklyOff).length;

  let scheduleCardsHtml = "";
  if (schedule.length === 0) {
    scheduleCardsHtml = `
      <div class="z-card" style="padding:40px 24px; text-align:center; background:var(--bg-surface-1); border-radius:var(--radius-lg); border:1px dashed var(--border-subtle); grid-column:1/-1;">
        <div style="font-size:36px; margin-bottom:12px;">🗓️</div>
        <div style="font-size:16px; font-weight:700; color:var(--text-primary); margin-bottom:6px;">
          No Published Roster for Current Period
        </div>
        <div style="font-size:13px; color:var(--text-muted); max-width:480px; margin:0 auto 20px; line-height:1.5;">
          Management has not yet published the weekly shift roster for your assigned outlet. As soon as the roster is published, your duty times will appear here.
        </div>
        <button class="z-btn z-btn-sm z-btn-primary" id="btn-open-shift-change" type="button" style="font-weight:600;">
          + Submit Shift Request / Availability
        </button>
      </div>
    `;
  } else {
    scheduleCardsHtml = schedule.map((item) => {
      const isOff = Boolean(item.isWeeklyOff);
      const isOvernight = Boolean(item.isOvernight);
      let dateObj;
      try {
        dateObj = new Date(item.date);
        if (isNaN(dateObj.getTime())) dateObj = new Date();
      } catch {
        dateObj = new Date();
      }
      const weekdayStr = dateObj.toLocaleDateString("en-IN", { weekday: "long" });
      const formattedDate = dateObj.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
      const timeDisplay = isOff
        ? "Weekly Off"
        : (item.startTime && item.endTime ? `${item.startTime} – ${item.endTime}` : (item.shiftName || "Standard Shift"));

      return `
        <div class="z-card" style="padding:18px 20px; background:var(--bg-surface-1); border-radius:var(--radius-lg); border:1px solid var(--border-subtle); box-shadow:var(--shadow-xs); display:flex; flex-direction:column; justify-content:space-between; gap:12px;">
          <div>
            <div class="flex items-center justify-between" style="margin-bottom:8px;">
              <span style="font-size:12px; font-weight:700; color:var(--text-secondary); text-transform:uppercase; letter-spacing:0.04em;">
                ${weekdayStr}
              </span>
              ${isOff
                ? `<span class="z-badge" style="background:rgba(107,114,128,0.12); color:#6b7280; font-size:11px; font-weight:700; padding:2px 8px; border-radius:10px;">WEEKLY OFF</span>`
                : `<span class="z-badge z-badge-mint" style="font-size:11px; font-weight:700; padding:2px 8px; border-radius:10px;">SCHEDULED</span>`
              }
            </div>

            <div style="font-size:14px; font-weight:800; color:var(--text-primary); margin-bottom:4px;">
              ${formattedDate}
            </div>

            <div style="font-size:15px; font-weight:700; color:${isOff ? 'var(--text-muted)' : 'var(--brand-gold, #b45309)'}; margin-bottom:6px;">
              ${timeDisplay}
            </div>

            <div class="flex items-center gap-xs flex-wrap" style="font-size:12px; color:var(--text-muted);">
              <span>📍 ${item.cafeId && item.cafeId !== state.user?.primaryCafeId ? escapeHtml(item.cafeId) : cafeName}</span>
              ${isOvernight ? `<span class="z-badge" style="background:rgba(99,102,241,0.12); color:#6366f1; font-size:10.5px; font-weight:600; padding:2px 6px; border-radius:6px;">🌙 Overnight</span>` : ''}
              ${item.shiftName && !isOff ? `<span style="color:var(--text-secondary);">(${escapeHtml(item.shiftName)})</span>` : ''}
            </div>
          </div>

          <div style="border-top:1px solid var(--border-subtle); padding-top:10px; display:flex; justify-content:flex-end;">
            <button class="z-btn z-btn-xs z-btn-ghost btn-trigger-shift-change" type="button" data-shift-date="${item.date}" data-shift-name="${escapeHtml(item.shiftName)}" style="font-size:11.5px; font-weight:600; color:var(--brand-gold);">
              Request Shift Change →
            </button>
          </div>
        </div>
      `;
    }).join("");
  }

  return `
    <div style="margin-bottom:24px;">
      <!-- Roster Header Banner -->
      <div class="z-card" style="padding:20px 24px; background:var(--bg-surface-1); border-radius:var(--radius-lg); box-shadow:var(--shadow-sm); border:1px solid var(--border-subtle); margin-bottom:20px; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:16px;">
        <div>
          <div style="font-size:18px; font-weight:800; color:var(--text-primary); margin-bottom:4px;">
            Weekly Shift Schedule &amp; Assigned Roster
          </div>
          <div style="font-size:13px; color:var(--text-muted);">
            Your published shifts at ${cafeName} · View your upcoming duty shifts and submit change requests.
          </div>
        </div>
        <div class="flex items-center gap-sm">
          <button class="z-btn z-btn-sm z-btn-secondary" id="btn-refresh-roster" type="button" style="font-size:12px; font-weight:600;">
            ${icon("refresh", 13)} Refresh Roster
          </button>
          <button class="z-btn z-btn-sm z-btn-primary" id="btn-open-shift-change" type="button" style="font-weight:700; font-size:12px;">
            + Request Shift Change
          </button>
        </div>
      </div>

      <!-- Stat Badges Strip -->
      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(200px, 1fr)); gap:14px; margin-bottom:20px;">
        <div class="z-card" style="padding:14px 18px; background:var(--bg-surface-1); border-radius:var(--radius-md); border:1px solid var(--border-subtle);">
          <div style="font-size:11px; font-weight:700; color:var(--text-muted); text-transform:uppercase;">Scheduled Shifts</div>
          <div style="font-size:22px; font-weight:800; color:var(--text-primary); margin-top:2px;">${totalAssigned} Days</div>
        </div>
        <div class="z-card" style="padding:14px 18px; background:var(--bg-surface-1); border-radius:var(--radius-md); border:1px solid var(--border-subtle);">
          <div style="font-size:11px; font-weight:700; color:var(--text-muted); text-transform:uppercase;">Scheduled Rest / Off</div>
          <div style="font-size:22px; font-weight:800; color:#6b7280; margin-top:2px;">${weeklyOffs} Days</div>
        </div>
        <div class="z-card" style="padding:14px 18px; background:var(--bg-surface-1); border-radius:var(--radius-md); border:1px solid var(--border-subtle);">
          <div style="font-size:11px; font-weight:700; color:var(--text-muted); text-transform:uppercase;">Operating Outlet</div>
          <div style="font-size:15px; font-weight:700; color:var(--text-primary); margin-top:4px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${cafeName}</div>
        </div>
      </div>

      <!-- Schedule Cards Grid -->
      <div style="display:grid; grid-template-columns:repeat(auto-fill, minmax(260px, 1fr)); gap:16px;" id="roster-cards-container">
        ${scheduleCardsHtml}
      </div>
    </div>
  `;
}

// ── 2. CALENDAR TAB ──────────────────────────────────────────────────────────
function renderCalendarTab() {
  const [y, m] = currentMonth.split("-").map(Number);
  const curDate = new Date(y, m - 1, 1);
  const monthNameFull = curDate.toLocaleString("en-IN", { month: "long", year: "numeric" });

  return `
    <div class="z-card" style="padding:22px; background:var(--bg-surface-1); border-radius:var(--radius-lg); box-shadow:var(--shadow-sm); border:1px solid var(--border-subtle); margin-bottom:24px;">
      <!-- Month navigation & Filter -->
      <div class="flex items-center justify-between flex-wrap gap-sm" style="margin-bottom:18px;">
        <div>
          <div style="font-size:16px; font-weight:800; color:var(--text-primary);">
            ${monthNameFull} Attendance Calendar
          </div>
          <div style="font-size:12px; color:var(--text-muted);">
            Tap a marked day to see its details.
          </div>
        </div>
        ${monthSwitcher()}
      </div>

      <!-- Calendar Legend -->
      <div class="flex items-center gap-sm flex-wrap" style="margin-bottom:16px; padding-bottom:12px; border-bottom:1px solid var(--border-subtle); font-size:11px;">
        <span class="flex items-center gap-xs"><span style="width:8px; height:8px; border-radius:50%; background:var(--color-accent-mint);"></span> Present</span>
        <span class="flex items-center gap-xs"><span style="width:8px; height:8px; border-radius:50%; background:var(--color-accent-coral);"></span> Late, absent or missed punch</span>
        <span class="flex items-center gap-xs"><span style="width:8px; height:8px; border-radius:50%; background:var(--brand-gold);"></span> Holiday / Leave</span>
        <span class="flex items-center gap-xs"><span style="width:8px; height:8px; border-radius:50%; background:var(--text-muted);"></span> Weekly Off</span>
      </div>

      <!-- Calendar Grid -->
      <div style="display:grid; grid-template-columns:repeat(7, 1fr); gap:8px; text-align:center;">
        ${["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => `<div style="font-size:11px; font-weight:700; color:var(--text-muted); padding:6px 0;">${d}</div>`).join("")}
        ${renderCalendarDays()}
      </div>
    </div>
  `;
}

function monthSwitcher() {
  const label = new Date(`${currentMonth}-01T00:00:00`).toLocaleString("en-IN", { month: "short", year: "numeric" });
  return `<div class="flex items-center gap-xs">
    <button class="z-btn z-btn-xs z-btn-ghost" id="btn-cal-prev" type="button" aria-label="Previous month">◀</button>
    <span style="font-size:12.5px; font-weight:700; color:var(--brand-gold);">${label}</span>
    <button class="z-btn z-btn-xs z-btn-ghost" id="btn-cal-next" type="button" aria-label="Next month" ${currentMonth >= indiaToday().slice(0, 7) ? "disabled" : ""}>▶</button>
  </div>`;
}

function renderCalendarDays() {
  const [y, month] = currentMonth.split("-").map(Number);
  const m = month - 1;
  const days = new Date(y, m + 1, 0).getDate();
  const lead = (new Date(y, m, 1).getDay() + 6) % 7; // Monday first
  const byDate = {};
  (cachedHistory || []).forEach((r) => {
    const k = String(r.businessDate || "").slice(0, 10);
    if (k) byDate[k] = r;
  });
  let html = "";
  for (let i = 0; i < lead; i++) {
    html += `<div style="opacity:0.2; padding:12px 6px; background:var(--bg-surface-2); border-radius:var(--radius-sm);"></div>`;
  }
  for (let d = 1; d <= days; d++) {
    const dateKey = `${y}-${String(m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    const isToday = dateKey === indiaToday();
    const rec = byDate[dateKey];
    let badgeColor = "transparent";
    if (rec) {
      const st = String(rec.status || "").toUpperCase();
      if (rec.isLate || ["ABSENT", "MISSED_PUNCH"].includes(st)) badgeColor = "var(--color-accent-coral)";
      else if (st.includes("HOLIDAY") || st.includes("LEAVE")) badgeColor = "var(--brand-gold)";
      else if (st.includes("OFF")) badgeColor = "var(--text-muted)";
      else badgeColor = "var(--color-accent-mint)";
    }
    html += `
      <div class="calendar-day-cell" data-date="${dateKey}" style="padding:10px 4px; background:${isToday ? "var(--brand-soft, rgba(200,157,92,0.12))" : "var(--bg-surface-2)"}; border-radius:var(--radius-sm); cursor:${rec ? "pointer" : "default"}; display:flex; flex-direction:column; align-items:center;">
        <span style="font-size:12px; font-weight:${isToday ? "800" : "600"}; color:${isToday ? "var(--brand-gold)" : "var(--text-primary)"};">${d}</span>
        <span style="width:6px; height:6px; border-radius:50%; background:${badgeColor}; margin-top:4px;"></span>
      </div>`;
  }
  return html;
}

// ── 3. TIMECARD TAB ──────────────────────────────────────────────────────────
function renderTimecardTab() {
  return `
    <div style="margin-bottom:24px;">
      ${renderTimecardKpis()}

      <!-- Timecard Table Card -->
      <div class="z-card" style="padding:20px; background:var(--bg-surface-1); border-radius:var(--radius-lg); box-shadow:var(--shadow-sm); border:1px solid var(--border-subtle);">
        <div class="flex items-center justify-between flex-wrap gap-sm" style="margin-bottom:16px;">
          <div style="font-size:15px; font-weight:800; color:var(--text-primary);">
            ${new Date(`${currentMonth}-01T00:00:00`).toLocaleString("en-IN", { month: "long", year: "numeric" })} timecard
          </div>
          <!-- Export & Filter Controls (P2 Option) -->
          <div class="flex items-center gap-xs flex-wrap">
            ${monthSwitcher()}
            <select class="z-input" id="sel-history-filter" style="padding:4px 8px; font-size:12px;">
              <option value="ALL">All Records</option>
              <option value="PRESENT">Present Only</option>
              <option value="LATE">Late Arrivals</option>
              <option value="EXCEPTIONS">Exceptions Only</option>
            </select>
            <button class="z-btn z-btn-xs z-btn-secondary" id="btn-export-csv">
              Download Excel
            </button>
            <button class="z-btn z-btn-xs z-btn-secondary" onclick="window.print()">
              ${icon("printer", 13)} Print Statement
            </button>
          </div>
        </div>

        <div style="overflow-x:auto;">
          <table class="z-data-table" style="width:100%; font-size:12.5px; border-collapse:collapse;">
            <thead>
              <tr style="border-bottom:1px solid var(--border-subtle); color:var(--text-secondary); text-align:left;">
                <th style="padding:8px;">Date</th>
                <th style="padding:8px;">Shift Scheduled</th>
                <th style="padding:8px;">Check-In</th>
                <th style="padding:8px;">Check-Out</th>
                <th style="padding:8px;">Worked</th>
                <th style="padding:8px;">Overtime</th>
                <th style="padding:8px;">Status</th>
                <th style="padding:8px; text-align:right;">Action</th>
              </tr>
            </thead>
            <tbody>
              ${renderTimecardRows()}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  `;
}

function renderTimecardKpis() {
  const recs = cachedHistory || [];
  const mins = recs.reduce((t, r) => t + (Number(r.totalWorkedMinutes) || 0), 0);
  const ot = recs.reduce((t, r) => t + (Number(r.approvedOvertimeMinutes) || 0), 0);
  const lates = recs.filter((r) => r.isLate).length;
  const days = recs.filter((r) => r.checkInAt).length;
  const onTime = days ? (((days - lates) / days) * 100).toFixed(1) + "%" : "—";
  const card = (label, value, sub) => `
    <div class="z-kpi-card" style="background:var(--surface); border:1px solid var(--line); border-radius:12px; padding:16px;">
      <div style="font-size:11.5px; color:var(--muted); text-transform:uppercase; font-weight:700; letter-spacing:0.4px;">${label}</div>
      <div style="font-size:26px; font-weight:800; color:var(--ink); margin-top:4px;">${value}</div>
      <div style="font-size:11.5px; color:var(--muted); margin-top:2px;">${sub}</div>
    </div>`;
  return `<div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(220px, 1fr)); gap:14px; margin-bottom:20px;">
    ${card("Total worked hours", days ? (mins / 60).toFixed(1) + "h" : "—", days ? days + (days === 1 ? " day worked" : " days worked") : "No records this month")}
    ${card("Approved overtime", ot ? (ot / 60).toFixed(1) + "h" : "—", "Overtime counts once it is approved")}
    ${card("On-time arrivals", onTime, lates + " late this month")}
  </div>`;
}

function renderTimecardRows() {
  if (cachedHistory.length === 0) {
    return `<tr><td colspan="8" style="padding:24px; text-align:center; color:var(--text-muted); font-size:13px;">Nothing is recorded for this month.</td></tr>`;
  }

  const rows = cachedHistory.filter((r) => ({
    PRESENT: Boolean(r.checkInAt),
    LATE: r.isLate,
    EXCEPTIONS: r.isLate || (r.checkInAt && !r.checkOutAt) || r.isManualEntry,
  })[historyFilter] ?? true);
  if (!rows.length) return `<tr><td colspan="8" style="padding:24px; text-align:center;">No days match this filter.</td></tr>`;

  return rows.map((r) => {
    const dateLabel = r.businessDate
      ? new Date(r.businessDate).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" })
      : "—";
    const shiftLabel = escapeHtml(r.shiftName || "—");
    const checkIn = r.checkInAt ? formatTimeStr(r.checkInAt) : "—";
    const checkOut = r.checkOutAt ? formatTimeStr(r.checkOutAt) : "—";
    const worked = r.totalWorkedMinutes > 0 ? hoursText(r.totalWorkedMinutes) : "—";
    const ot = r.approvedOvertimeMinutes > 0 ? hoursText(r.approvedOvertimeMinutes) : "—";
    const statusLabel = statusName(r.status) + (r.isLate ? ", late" : "");
    const isLate = r.isLate || false;
    const attId = r.attendanceId || "";

    return `
    <tr style="border-bottom:1px solid var(--border-subtle);">
      <td style="padding:10px 8px; font-weight:700; color:var(--text-primary);">${dateLabel}</td>
      <td style="padding:10px 8px; color:var(--text-secondary);">${shiftLabel}</td>
      <td style="padding:10px 8px; color:var(--color-accent-mint); font-weight:600;">${checkIn}</td>
      <td style="padding:10px 8px; color:var(--brand-gold); font-weight:600;">${checkOut}</td>
      <td style="padding:10px 8px; font-weight:700; color:var(--text-primary);">${worked}</td>
      <td style="padding:10px 8px; color:var(--text-secondary);">${ot}</td>
      <td style="padding:10px 8px;"><span class="z-badge ${isLate ? "z-badge-coral" : "z-badge-subtle"}" style="font-size:10.5px;">${statusLabel}</span></td>
      <td style="padding:10px 8px; text-align:right;">
        <button class="z-btn z-btn-xs z-btn-ghost btn-view-day-drilldown" data-att-id="${attId}" data-date="${escapeHtml(r.businessDate)}">
          Details →
        </button>
      </td>
    </tr>`;
  }).join("");
}


// ── 4. CORRECTIONS & ISSUES TAB ──────────────────────────────────────────────
/** Days that were started but never closed. Today is left out: that shift may still be running. */
function openDays() {
  const today = indiaToday();
  const asked = new Set(cachedCorrections.filter((c) => c.status === "PENDING").map((c) => c.businessDate));
  return cachedHistory.filter((r) => r.checkInAt && !r.checkOutAt && r.businessDate < today && !asked.has(r.businessDate));
}

const CORRECTION_STATUS = {
  PENDING: ["Waiting for a decision", "z-badge-gold"],
  APPROVED: ["Approved", "z-badge-mint"],
  REJECTED: ["Refused", "z-badge-coral"],
  CANCELLED: ["Cancelled", "z-badge-subtle"],
};

function renderCorrectionsTab() {
  const missing = openDays();
  const row = (c) => {
    const [label, badge] = CORRECTION_STATUS[c.status] || [escapeHtml(c.status), "z-badge-subtle"];
    const times = [
      c.requestedCheckInAt && `check-in ${formatTimeStr(c.requestedCheckInAt)}`,
      c.requestedCheckOutAt && `check-out ${formatTimeStr(c.requestedCheckOutAt)}`,
    ].filter(Boolean).join(", ");
    return `<li style="padding:12px 0; border-top:1px solid var(--border-subtle);">
      <div class="flex items-center justify-between flex-wrap gap-sm"><strong>${formatDateStr(c.businessDate)}</strong><span class="z-badge ${badge}">${label}</span></div>
      <div style="font-size:13px; margin-top:3px;">${times ? `You asked for ${times}. ` : ""}${escapeHtml(c.reason)}</div>
      <div style="font-size:12px; color:var(--text-muted); margin-top:3px;">Sent ${formatDateStr(c.createdAt)}${c.reviewedAt ? `, decided ${formatDateStr(c.reviewedAt)}` : ""}${c.reviewRemarks ? `. ${escapeHtml(c.reviewRemarks)}` : ""}</div>
    </li>`;
  };
  return `
    <div style="margin-bottom:24px;">
      ${missing.map((r) => `
        <div class="z-card flex items-center justify-between flex-wrap gap-sm" style="padding:16px 20px; margin-bottom:12px; border-color:var(--color-accent-coral);">
          <div><strong>No check-out on ${formatDateStr(r.businessDate)}</strong>
            <div style="font-size:13px;">You checked in at ${formatTimeStr(r.checkInAt)}. Tell your manager when you left.</div></div>
          <button class="z-btn z-btn-sm z-btn-primary btn-fix-missing-punch" data-date="${escapeHtml(r.businessDate)}" type="button">Add check-out time</button>
        </div>`).join("")}
      <div class="z-card" style="padding:22px;">
        <div class="flex items-center justify-between flex-wrap gap-sm" style="margin-bottom:12px;">
          <h3 style="font-size:16px; margin:0;">My correction requests</h3>
          <button class="z-btn z-btn-sm z-btn-secondary" id="btn-new-correction" type="button">New request</button>
        </div>
        ${cachedCorrections.length
          ? `<ul style="list-style:none; margin:0; padding:0;">${cachedCorrections.map(row).join("")}</ul>`
          : `<p style="color:var(--text-muted); margin:0;">You have not asked for any corrections.</p>`}
      </div>
    </div>`;
}

// ── 5. ATTESTATION & STATEMENT TAB ───────────────────────────────────────────
function renderAttestationTab() {
  const [y, m] = currentMonth.split("-").map(Number);
  const curDate = new Date(y, m - 1, 1);
  const monthFull = curDate.toLocaleString("en-IN", { month: "long", year: "numeric" });
  const monthShort = curDate.toLocaleString("en-IN", { month: "short", year: "numeric" });

  const attested = cachedHistory.length > 0 && cachedHistory.every((r) => r.isEmployeeAttested);
  const totalHours = cachedSummary?.totalHoursWorked || "0.0";
  const daysPresent = cachedSummary?.daysPresent ?? cachedHistory.filter((r) => r.checkInAt).length;
  const otHours = cachedSummary?.totalOvertimeHours || "0.0";
  const daysLate = cachedSummary?.daysLate ?? cachedHistory.filter(r => r.isLate).length;

  return `
    <div style="margin-bottom:24px;">
      <!-- Attestation Box -->
      <div class="z-card" style="padding:22px; background:rgba(200,157,92,0.08); border:1px solid rgba(200,157,92,0.25); border-radius:var(--radius-lg); margin-bottom:20px;">
        <div style="font-size:15px; font-weight:800; color:var(--text-primary); margin-bottom:6px;">
          📋 Monthly Timecard Review &amp; Attestation
        </div>
        <div style="font-size:13px; color:var(--text-secondary); margin-bottom:16px; line-height:1.5;">
          Please review your logged hours, approved overtime, and absences for <strong>${monthFull}</strong> before payroll processing.
        </div>

        <div class="flex items-center gap-sm flex-wrap">
          ${monthSwitcher()}
          <button class="z-btn z-btn-sm z-btn-primary" id="btn-confirm-attestation" style="font-weight:700;" ${attested || !cachedHistory.length ? "disabled" : ""}>
            ${attested ? "✓ You confirmed this month" : "✓ Confirm Attendance Reviewed"}
          </button>
          <button class="z-btn z-btn-sm z-btn-secondary" id="btn-report-discrepancy">
            ⚠️ Report Discrepancy
          </button>
        </div>
      </div>

      <!-- Printable Statement Card -->
      <div class="z-card" style="padding:24px; background:var(--bg-surface-1); border-radius:var(--radius-lg); border:1px solid var(--border-subtle);" id="printable-attendance-statement" data-print-area>
        <div class="flex items-center justify-between" style="margin-bottom:20px; padding-bottom:14px; border-bottom:1px solid var(--border-subtle);">
          <div>
            <div style="font-size:18px; font-weight:800; color:var(--text-primary);">Zamorin Estate Pvt. Ltd.</div>
            <div style="font-size:12px; color:var(--text-muted);">Attendance statement for ${escapeHtml(state.user?.name || state.user?.userId || "")} (${escapeHtml(state.user?.userId || "")})</div>
          </div>
          <div style="text-align:right;">
            <div style="font-size:13px; font-weight:700; color:var(--brand-gold);">Period: ${monthShort}</div>
            <div style="font-size:11px; color:var(--text-muted);">Ref: EMP-AT-${currentMonth.replace(/-/g, "")}</div>
          </div>
        </div>

        <!-- Summary Grid -->
        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(110px, 1fr)); gap:12px; margin-bottom:20px; text-align:center;">
          <div style="padding:10px; background:var(--bg-surface-2); border-radius:var(--radius-sm);">
            <div style="font-size:11px; color:var(--text-muted);">Total Hours</div>
            <div style="font-size:16px; font-weight:700; color:var(--text-primary);">${totalHours}h</div>
          </div>
          <div style="padding:10px; background:var(--bg-surface-2); border-radius:var(--radius-sm);">
            <div style="font-size:11px; color:var(--text-muted);">Days Present</div>
            <div style="font-size:16px; font-weight:700; color:var(--color-accent-mint);">${daysPresent}</div>
          </div>
          <div style="padding:10px; background:var(--bg-surface-2); border-radius:var(--radius-sm);">
            <div style="font-size:11px; color:var(--text-muted);">Overtime</div>
            <div style="font-size:16px; font-weight:700; color:var(--brand-gold);">${otHours}h</div>
          </div>
          <div style="padding:10px; background:var(--bg-surface-2); border-radius:var(--radius-sm);">
            <div style="font-size:11px; color:var(--text-muted);">Lateness</div>
            <div style="font-size:16px; font-weight:700; color:var(--color-accent-coral);">${daysLate} Days</div>
          </div>
        </div>

        <div style="overflow-x:auto; margin-bottom:16px;">
          <table class="z-table" style="width:100%; font-size:12.5px;">
            <thead><tr><th>Date</th><th>Check-in</th><th>Check-out</th><th>Worked</th><th>Status</th></tr></thead>
            <tbody>${[...cachedHistory].reverse().map((r) => `<tr>
              <td>${formatDateStr(r.businessDate)}</td><td>${formatTimeStr(r.checkInAt)}</td><td>${formatTimeStr(r.checkOutAt)}</td>
              <td>${r.totalWorkedMinutes > 0 ? hoursText(r.totalWorkedMinutes) : "—"}</td><td>${statusName(r.status)}${r.isLate ? ", late" : ""}</td>
            </tr>`).join("") || '<tr><td colspan="5">Nothing is recorded for this month.</td></tr>'}</tbody>
          </table>
        </div>

        <button class="z-btn z-btn-sm z-btn-secondary z-btn-block" onclick="window.print()">
          ${icon("printer", 14)} Print or save as PDF
        </button>
      </div>
    </div>
  `;
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("The photo could not be read. Please take it again."));
    reader.readAsDataURL(blob);
  });
}

const hoursText = (minutes) => `${Math.floor((minutes || 0) / 60)}h ${Math.round((minutes || 0) % 60)}m`;

const STATUS_NAMES = {
  CHECKED_IN: "Checked in", ON_BREAK: "On break", CHECKED_OUT: "Worked", MANUALLY_CORRECTED: "Corrected",
  HALF_DAY: "Half day", ON_LEAVE: "On leave", ABSENT: "Absent", MISSED_PUNCH: "Missed punch",
  HOLIDAY: "Holiday", WEEKLY_OFF: "Weekly off",
};
const statusName = (status) => STATUS_NAMES[status] || escapeHtml(String(status || "").replace(/_/g, " ").toLowerCase());

// ── UTILITIES & WIRE INTERACTIONS ────────────────────────────────────────────
function formatTimeStr(iso) {
  if (!iso) return "—";
  try {
    const d = new Date(iso);
    return d.toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: true });
  } catch {
    return "—";
  }
}

function formatDateStr(iso) {
  if (!iso) return "—";
  try {
    const d = new Date(iso);
    return d.toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" });
  } catch {
    return "—";
  }
}

export function wireStaffAttendance(root) {
  // 1. Start live clock timer
  clearInterval(clockTimer);
  clockTimer = setInterval(() => {
    const clockEl = root.querySelector("#live-server-clock");
    if (!clockEl) clearInterval(clockTimer);
    else {
      const now = new Date(Date.now() + serverTimeOffset);
      clockEl.textContent = now.toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: true });
    }
  }, 1000);

  // 2. Fetch server time, today's status & weekly roster
  async function loadInitialData() {
    try {
      const [timeRes, todayRes, historyRes, scheduleRes, correctionsRes] = await Promise.all([
        apiGet("/attendance/server-time").catch(() => null),
        apiGet("/attendance/today", { bypassCache: true }).catch((err) => { showToast(err?.message || "Your attendance could not be loaded.", "error"); return null; }),
        apiGet(`/attendance/history?month=${currentMonth}`, { bypassCache: true }).catch(() => null),
        apiGet("/shifts/me/schedule").catch(() => null),
        apiGet("/attendance/corrections/mine", { bypassCache: true }).catch(() => null),
      ]);

      if (timeRes?.data?.utc) {
        serverTimeOffset = new Date(timeRes.data.utc).getTime() - Date.now();
      }
      if (todayRes?.data) {
        cachedToday = todayRes.data.attendance;
        cachedShift = todayRes.data.shift;
        cachedStatus = todayRes.data;
        const cafeNameEl = root.querySelector("#my-cafe-name");
        if (cafeNameEl && cachedShift?.assignedCafeName) cafeNameEl.textContent = cachedShift.assignedCafeName;
      }
      if (historyRes?.data) {
        cachedHistory = historyRes.data.records || [];
        cachedSummary = historyRes.data.summary;
      }
      if (scheduleRes?.data?.schedule) {
        cachedSchedule = scheduleRes.data.schedule || [];
      }

      if (correctionsRes?.data) cachedCorrections = correctionsRes.data.requests || [];

      refreshTabContent();
    } catch {}
  }

  function refreshTabContent() {
    const contentMount = root.querySelector("#attendance-tab-content");
    if (contentMount) {
      contentMount.innerHTML = renderActiveTabContent();
      bindTabSpecificInteractions(contentMount);
    }
  }

  function bindTabSpecificInteractions(container) {
    // Explainer toggle
    container.querySelector("#explainer-toggle-btn")?.addEventListener("click", () => {
      const el = container.querySelector("#explainer-content");
      if (el) el.style.display = el.style.display === "none" ? "grid" : "none";
    });

    // Check In trigger -> Verification flow modal
    container.querySelector("#btn-trigger-checkin")?.addEventListener("click", () => {
      try {
        openVerificationModal("CHECK_IN", () => {
          refreshTabContent();
          loadInitialData();
        });
      } catch (err) {
        showToast("Check-in failed: " + (err?.message || "unknown error"), "coral");
      }
    });

    // Break Start trigger
    container.querySelector("#btn-trigger-break-start")?.addEventListener("click", async () => {
      try {
        const res = await apiPost("/attendance/break/start", {});
        if (res?.data?.attendance) {
          cachedToday = res.data.attendance;
        }
        showToast("Break started. Enjoy your break! ☕", "mint");
        refreshTabContent();
        loadInitialData();
      } catch (err) {
        showToast(err?.message || "Failed to start break", "coral");
      }
    });

    // Break End trigger
    container.querySelector("#btn-trigger-break-end")?.addEventListener("click", async () => {
      try {
        const res = await apiPost("/attendance/break/end", {});
        if (res?.data?.attendance) {
          cachedToday = res.data.attendance;
        }
        showToast("Break ended. Shift resumed! ✓", "mint");
        refreshTabContent();
        loadInitialData();
      } catch (err) {
        showToast(err?.message || "Failed to end break", "coral");
      }
    });

    // Check Out trigger -> Verification flow modal
    container.querySelector("#btn-trigger-checkout")?.addEventListener("click", () => {
      openVerificationModal("CHECK_OUT", () => {
        refreshTabContent();
        loadInitialData();
      });
    });

    // Request correction triggers
    container.querySelectorAll("#btn-request-correction-today, #btn-new-correction, .btn-fix-missing-punch").forEach((btn) => {
      btn.addEventListener("click", () => {
        openCorrectionModal(() => {
          refreshTabContent();
          loadInitialData();
        }, cachedHistory.find((r) => r.businessDate === btn.dataset.date) || (btn.dataset.date && { businessDate: btn.dataset.date }) || (btn.id === "btn-request-correction-today" ? cachedToday || {} : {}));
      });
    });

    // Report discrepancy trigger
    container.querySelector("#btn-report-discrepancy")?.addEventListener("click", () => {
      openDiscrepancyModal(() => {
        refreshTabContent();
        loadInitialData();
      });
    });

    // View full history jump
    container.querySelector("#btn-view-full-history")?.addEventListener("click", () => {
      activeTab = "TIMECARD";
      updateNavTabs();
      refreshTabContent();
    });

    // Attestation confirm
    container.querySelector("#btn-confirm-attestation")?.addEventListener("click", async () => {
      try {
        await apiPost("/attendance/attestation", { month: currentMonth, decision: "CONFIRM_REVIEWED" });
        showToast("Thank you. Your attendance for the month is confirmed.", "mint");
        loadInitialData();
      } catch (err) {
        showToast(err?.message || "Failed to confirm attendance review", "coral");
      }
    });

    // Day drilldown clicks
    container.querySelectorAll(".btn-view-day-drilldown, .calendar-day-cell").forEach((el) => {
      el.addEventListener("click", () => {
        const date = el.dataset.date;
        const attId = el.dataset.attId;
        const matched = cachedHistory.find((r) =>
          (attId && (r.id === attId || r.attendanceId === attId || r._id === attId)) ||
          (r.businessDate && r.businessDate === date)
        );
        if (matched) openDayDrilldownModal(formatDateStr(matched.businessDate), matched, loadInitialData);
      });
    });

    // Export CSV trigger
    container.querySelector("#btn-export-csv")?.addEventListener("click", () => {
      exportAttendanceCsv();
    });

    // Month buttons on the calendar, timecard and statement
    const showMonth = async (step) => {
      const date = new Date(`${currentMonth}-01T00:00:00Z`);
      date.setUTCMonth(date.getUTCMonth() + step);
      const month = date.toISOString().slice(0, 7);
      try {
        const res = await apiGet(`/attendance/history?month=${month}`, { bypassCache: true });
        currentMonth = month;
        cachedHistory = res?.data?.records || [];
        cachedSummary = res?.data?.summary || null;
        refreshTabContent();
      } catch (err) {
        showToast(err?.message || "That month could not be loaded.", "error");
      }
    };
    container.querySelector("#btn-cal-prev")?.addEventListener("click", () => showMonth(-1));
    container.querySelector("#btn-cal-next")?.addEventListener("click", () => showMonth(1));

    // History filter
    const filterSelect = container.querySelector("#sel-history-filter");
    if (filterSelect) filterSelect.value = historyFilter;
    container.querySelector("#sel-history-filter")?.addEventListener("change", (e) => {
      historyFilter = e.target.value;
      refreshTabContent();
    });

    // Roster tab interactions
    container.querySelector("#btn-refresh-roster")?.addEventListener("click", async () => {
      await loadInitialData();
      showToast("Weekly roster refreshed ✓", "mint");
    });

    container.querySelectorAll("#btn-open-shift-change, .btn-trigger-shift-change").forEach((btn) => {
      btn.addEventListener("click", () => {
        const date = btn.dataset.shiftDate;
        const shiftName = btn.dataset.shiftName;
        openShiftChangeModal(() => {
          loadInitialData();
        }, { requestedDate: date, currentShift: shiftName });
      });
    });
  }

  function updateNavTabs() {
    root.querySelectorAll("[data-tab-id]").forEach((b) => {
      const isAct = b.dataset.tabId === activeTab;
      b.className = `z-btn z-btn-sm ${isAct ? "z-btn-primary" : "z-btn-ghost"}`;
    });
  }

  // 3. Tab switching listeners
  root.querySelectorAll("[data-tab-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeTab = btn.dataset.tabId;
      updateNavTabs();
      refreshTabContent();
    });
  });

  // 4. Resync time button
  root.querySelector("#btn-sync-time")?.addEventListener("click", async () => {
    try {
      const res = await apiGet("/attendance/server-time");
      if (res?.data?.utc) {
        serverTimeOffset = new Date(res.data.utc).getTime() - Date.now();
        showToast("The clock is correct.", "mint");
      }
    } catch {
      showToast("The clock could not be checked. Please try again.", "error");
    }
  });

  // 5. Query param / Hash deep-link check
  const address = typeof window !== "undefined" ? `${window.location.search || ""}${window.location.hash || ""}` : "";
  const linkedTab = address.includes("tab=weekly-roster") || address.includes("tab=roster") ? "ROSTER" : address.includes("tab=history") ? "TIMECARD" : null;
  if (linkedTab) {
    activeTab = linkedTab;
    updateNavTabs();
  }

  loadInitialData();
}

// ── VERIFICATION FLOW MODAL (ROTATING QR + GPS + LIVE SELFIE) ────────────────
export function openVerificationModal(flowType, onDoneCallback) {
  try {
    let existing = document.getElementById("attendance-verification-modal");
  if (existing) {
    if (typeof existing._cleanup === "function") existing._cleanup();
    existing.remove();
  }

  let activeStream = null;
  let qrScannerCancel = null;
  let scannedQrToken = null;
  let verifiedCafe = null;
  let geoCoords = null;
  let selfieBlob = null;
  let isRetakeMode = false;
  let isClosed = false;
  let uploadedPhotoId = null;
  let previewUrl = null;

  const isCheckIn = flowType === "CHECK_IN";
  const modal = document.createElement("div");
  modal.id = "attendance-verification-modal";
  modal.className = "modal-backdrop flex items-center justify-center open";
  modal.style.cssText = "position:fixed; inset:0; background:rgba(0,0,0,0.82); z-index:1050; padding:16px; backdrop-filter:blur(4px); display:flex; align-items:center; justify-content:center; overflow-y:auto;";

  let cleanupA11y = () => {};
  const cleanup = () => {
    isClosed = true;
    stopEverything();
    if (previewUrl) URL.revokeObjectURL(previewUrl);
  };
  const stopEverything = () => {
    if (qrScannerCancel) {
      try { qrScannerCancel(); } catch (_) {}
      qrScannerCancel = null;
    }
    if (activeStream) {
      stopCamera(activeStream);
      activeStream = null;
    }
  };
  modal._cleanup = cleanup;

  const close = () => {
    cleanup();
    cleanupA11y();
    modal.remove();
  };

  try {
    modal.innerHTML = `
    <div class="z-card" style="width:100%; max-width:500px; max-height:92vh; display:flex; flex-direction:column; background:var(--surface, #ffffff); border-radius:var(--radius-lg, 12px); box-shadow:var(--shadow-pop, var(--shadow-lg)); border:1px solid var(--line, #d6e0f0); color:var(--ink, #0f1e3d); overflow:hidden;">
      <!-- Header (fixed top) -->
      <div style="flex:0 0 auto; padding:14px 18px; background:var(--surface, #ffffff); border-bottom:1px solid var(--line, #d6e0f0); z-index:5;">
        <div class="flex items-center justify-between">
          <div id="verif-modal-title" style="font-size:16px; font-weight:800; color:var(--ink, #0f1e3d); display:flex; align-items:center; gap:8px;">
            <span>${isCheckIn ? "⏱️ Check in" : "⏱️ Check out"}</span>
          </div>
          <button class="z-btn z-btn-xs z-btn-ghost" id="vmodal-close-btn" style="font-size:16px; cursor:pointer; color:var(--ink, #0f1e3d);" type="button" aria-label="Close verification dialog">✕</button>
        </div>
      </div>

      <!-- Scrollable content -->
      <div style="flex:1 1 auto; overflow-y:auto; padding:14px 18px;">
        <!-- Verification Steps Track -->
        <div style="display:flex; flex-direction:column; gap:8px; margin-bottom:16px;">
          <div class="flex items-center justify-between" style="padding:8px 12px; background:var(--surface-2, #f1f5fb); border:1px solid var(--line, #d6e0f0); border-radius:var(--radius-sm, 6px); color:var(--ink, #0f1e3d);" id="vstep-1-indicator">
            <span style="font-size:12px; font-weight:600;">1. Scan the café's QR code</span>
            <span class="z-badge z-badge-gold" id="vstep-1-badge" style="font-size:10px;">TO DO</span>
          </div>
          <div class="flex items-center justify-between" style="padding:8px 12px; background:var(--surface-2, #f1f5fb); border:1px solid var(--line, #d6e0f0); border-radius:var(--radius-sm, 6px); color:var(--ink, #0f1e3d); opacity:0.65;" id="vstep-2-indicator">
            <span style="font-size:12px; font-weight:600;">2. Check that you are at the café</span>
            <span class="z-badge z-badge-subtle" id="vstep-2-badge" style="font-size:10px;">PENDING</span>
          </div>
          <div class="flex items-center justify-between" style="padding:8px 12px; background:var(--surface-2, #f1f5fb); border:1px solid var(--line, #d6e0f0); border-radius:var(--radius-sm, 6px); color:var(--ink, #0f1e3d); opacity:0.65;" id="vstep-3-indicator">
            <span style="font-size:12px; font-weight:600;">3. Take your photo</span>
            <span class="z-badge z-badge-subtle" id="vstep-3-badge" style="font-size:10px;">PENDING</span>
          </div>
        </div>

        <!-- Live Video / Capture Preview Viewport -->
        <div id="vmodal-camera-viewport" style="position:relative; width:100%; height:260px; background:#000000; border-radius:var(--radius-md, 8px); overflow:hidden; margin-bottom:14px; display:flex; align-items:center; justify-content:center; border:1px solid var(--line-strong, #cbd5e6);">
          <video id="vmodal-video" playsinline muted autoplay style="width:100%; height:100%; object-fit:cover; display:block;"></video>
          <img id="vmodal-preview" style="width:100%; height:100%; object-fit:cover; display:none;" alt="Captured Selfie" />

          <!-- Scanner Reticle (Step 1) -->
          <div id="vmodal-scanner-reticle" style="position:absolute; inset:20px; border:2px dashed rgba(200,157,92,0.85); border-radius:12px; pointer-events:none; display:flex; flex-direction:column; justify-content:space-between; align-items:center; padding:12px;">
            <div style="background:rgba(0,0,0,0.7); color:#ffffff; font-size:11px; padding:3px 10px; border-radius:20px; font-weight:600;">
              Point the camera at the café's QR code
            </div>
            <div style="width:75%; height:2px; background:var(--brand-gold, #c89d5c); box-shadow:0 0 10px var(--brand-gold, #c89d5c);"></div>
            <div style="font-size:10.5px; color:rgba(255,255,255,0.75);">It is read by itself</div>
          </div>

          <!-- Face Guide Oval (Step 3) -->
          <div id="vmodal-face-guide" style="position:absolute; width:150px; height:190px; border:2px dashed rgba(52,211,153,0.85); border-radius:50%; pointer-events:none; display:none; box-shadow:0 0 12px rgba(52,211,153,0.3);"></div>

          <!-- Spinner / Notice Overlay -->
          <div id="vmodal-loading-overlay" style="position:absolute; inset:0; background:rgba(0,0,0,0.75); display:none; flex-direction:column; align-items:center; justify-content:center; gap:8px;">
            <div class="za-spinner" style="width:30px; height:30px; border:3px solid rgba(255,255,255,0.2); border-top-color:var(--brand-gold, #c89d5c); border-radius:50%; animation:spin 0.8s linear infinite;"></div>
            <span id="vmodal-loading-text" style="font-size:12.5px; color:#ffffff; font-weight:600;">Please wait...</span>
          </div>
        </div>

        <!-- Verified Café Banner with Company Logo (Step 1 Success) -->
        <div id="vmodal-verified-cafe-banner" style="display:none; align-items:center; gap:12px; padding:10px 14px; background:var(--surface-2, #f1f5fb); border:1px solid var(--line, #d6e0f0); border-radius:var(--radius-sm, 6px); margin-bottom:14px;"></div>

        <!-- Error / Notice Banner -->
        <div id="vmodal-status-banner" style="display:none; padding:10px 14px; border-radius:var(--radius-sm, 6px); font-size:12px; margin-bottom:14px;"></div>

        <!-- Step 1 Camera Controls (Start / Restart Scanning) -->
        <div id="vmodal-camera-controls" style="margin-bottom:14px; display:flex; flex-direction:column; gap:8px;">
          <button class="z-btn z-btn-primary z-btn-block" id="btn-start-scanner" type="button" style="padding:12px; font-weight:800; font-size:14px; display:flex; align-items:center; justify-content:center; gap:8px;">
            ${icon("camera", 16)} Start Camera &amp; Scan QR
          </button>
          <div id="vmodal-scanner-hint" style="font-size:11px; color:var(--mute, #54637f); text-align:center; display:none;">
            Point the back camera at the QR code on the café's screen.
          </div>
        </div>

        <!-- Step 1 Fallback: Manual QR Token Input -->
        <div id="vmodal-manual-qr-wrap" style="margin-bottom:14px; border:1px dashed var(--line-strong, #cbd5e6); border-radius:var(--radius-sm, 6px); padding:12px; background:var(--surface-2, #f1f5fb);">
          <div style="font-size:11.5px; font-weight:700; color:var(--ink, #0f1e3d); margin-bottom:8px; display:flex; align-items:center; gap:6px;">
            <span>⌨️</span> Scanned the code with another app? Paste it here
          </div>
          <div style="display:flex; gap:8px;">
            <input type="text" id="vmodal-manual-token-input" class="z-input" placeholder="Code text, starts with ZAM_ATT" style="flex:1; font-size:12px; padding:6px 10px;" />
            <button class="z-btn z-btn-sm z-btn-secondary" id="btn-submit-manual-qr" type="button" style="font-size:11px;">Use code</button>
          </div>
        </div>
      </div>

      <!-- Footer (fixed bottom) -->
      <div style="flex:0 0 auto; padding:14px 18px; background:var(--surface, #ffffff); border-top:1px solid var(--line, #d6e0f0); z-index:5;">
        <div id="vmodal-actions" style="display:flex; gap:10px;">
          <button class="z-btn z-btn-secondary" id="btn-vmodal-cancel" type="button" style="flex:1; padding:10px; font-weight:600;">
            Cancel
          </button>
          <button class="z-btn z-btn-primary" id="btn-vmodal-action" type="button" style="flex:2; padding:10px; font-weight:800; font-size:13.5px;" disabled>
            Scanning QR...
          </button>
        </div>
      </div>
    </div>
  `;

  document.body.appendChild(modal);
  cleanupA11y = setupModalA11y(modal, { onClose: close, titleId: "verif-modal-title" });

  const videoEl = modal.querySelector("#vmodal-video");
  const previewEl = modal.querySelector("#vmodal-preview");
  const cameraViewportEl = modal.querySelector("#vmodal-camera-viewport");
  const scannerReticle = modal.querySelector("#vmodal-scanner-reticle");
  const faceGuide = modal.querySelector("#vmodal-face-guide");
  const loadingOverlay = modal.querySelector("#vmodal-loading-overlay");
  const loadingText = modal.querySelector("#vmodal-loading-text");
  const statusBanner = modal.querySelector("#vmodal-status-banner");
  const manualWrap = modal.querySelector("#vmodal-manual-qr-wrap");
  const manualInput = modal.querySelector("#vmodal-manual-token-input");
  const btnManualVerify = modal.querySelector("#btn-submit-manual-qr");
  const btnCancel = modal.querySelector("#btn-vmodal-cancel");
  const btnAction = modal.querySelector("#btn-vmodal-action");
  const btnStartScanner = modal.querySelector("#btn-start-scanner");
  const scannerHint = modal.querySelector("#vmodal-scanner-hint");

  const step1Ind = modal.querySelector("#vstep-1-indicator");
  const step1Badge = modal.querySelector("#vstep-1-badge");
  const step2Ind = modal.querySelector("#vstep-2-indicator");
  const step2Badge = modal.querySelector("#vstep-2-badge");
  const step3Ind = modal.querySelector("#vstep-3-indicator");
  const step3Badge = modal.querySelector("#vstep-3-badge");

  modal.querySelector("#vmodal-close-btn")?.addEventListener("click", close);
  btnCancel.addEventListener("click", () => {
    if (isRetakeMode) {
      isRetakeMode = false;
      btnCancel.textContent = "Cancel";
      startSelfieCapture();
      return;
    }
    close();
  });

  // Start / restart QR scanner
  btnStartScanner.addEventListener("click", () => {
    startQrScanner();
  });

  const showLoading = (text) => {
    loadingText.textContent = text;
    loadingOverlay.style.display = "flex";
  };

  const hideLoading = () => {
    loadingOverlay.style.display = "none";
  };

  const showError = (msg) => {
    statusBanner.style.display = "block";
    statusBanner.style.background = "rgba(239, 122, 133, 0.12)";
    statusBanner.style.border = "1px solid rgba(239, 122, 133, 0.35)";
    statusBanner.style.color = "var(--color-accent-coral, #ef7a85)";
    statusBanner.textContent = msg;
  };

  const clearError = () => {
    statusBanner.style.display = "none";
    statusBanner.textContent = "";
  };

  // ── STEP 1: SCAN ATTENDANCE QR ─────────────────────────────────────────────
  async function startQrScanner() {
    clearError();
    stopEverything();
    cameraViewportEl.style.display = "flex";
    scannerReticle.style.display = "flex";
    faceGuide.style.display = "none";
    videoEl.style.display = "block";
    previewEl.style.display = "none";
    btnStartScanner.style.display = "none";
    scannerHint.style.display = "block";
    btnAction.disabled = true;
    btnAction.textContent = "Scanning QR...";

    try {
      const stream = await openCamera(videoEl, "environment");
      if (isClosed || scannedQrToken) {
        stopCamera(stream);
        return;
      }
      activeStream = stream;
    } catch (err) {
      stopCamera(err?.stream);
      // On mobile, play() can be blocked. Show the start button again so the
      // user can retry after granting/interacting.
      btnStartScanner.style.display = "flex";
      scannerHint.style.display = "none";
      if (err.code === 'CAMERA_PLAY_BLOCKED') {
        showError(err.message);
      } else {
        showError(err?.message || "The camera could not be opened.");
      }
      btnAction.textContent = "Camera Unavailable";
      return;
    }

    const { promise, cancel } = scanQrFromVideo(videoEl, { intervalMs: 200 });
    qrScannerCancel = cancel;

    try {
      const code = await promise;
      await handleQrScanned(code);
    } catch (scanErr) {
      if (scanErr && scanErr.code !== "QR_LIB_MISSING") {
        showError(scanErr.message || "The code could not be scanned. Please try again.");
      }
      // Allow restart
      btnStartScanner.style.display = "flex";
      scannerHint.style.display = "none";
    }
  }

  btnManualVerify?.addEventListener("click", () => {
    const val = manualInput.value.trim();
    if (!val) {
      showError("Paste the text of the QR code first.");
      return;
    }
    handleQrScanned(val);
  });

  async function handleQrScanned(token) {
    stopEverything();
    clearError();
    showLoading("Checking the code...");

    try {
      const res = await apiPost("/attendance/qr/verify", { qrToken: token });
      if (isClosed) return;
      hideLoading();

      if (!res?.data?.valid) {
        throw new Error(res?.data?.message || "This is not the café's attendance code.");
      }

      // The QR changes every few seconds. The pass stays good while the location and photo are taken.
      scannedQrToken = res.data.punchToken || token;
      verifiedCafe = res.data;

      // Mark Step 1 complete with verified café identity & Company Logo
      step1Badge.className = "z-badge z-badge-mint";
      step1Badge.textContent = `✓ ${res.data.cafeName || res.data.cafeId}`;

      const verifiedBanner = modal.querySelector("#vmodal-verified-cafe-banner");
      if (verifiedBanner) {
        verifiedBanner.style.display = "flex";
        verifiedBanner.innerHTML = `
          <div style="width:34px; height:34px; flex-shrink:0; display:flex; align-items:center; justify-content:center;">
            ${CANONICAL_ZAMORIN_COMPANY_LOGO_SVG}
          </div>
          <div>
            <div style="font-size:11px; font-weight:800; color:var(--color-accent-mint, #2E7D32); text-transform:uppercase; letter-spacing:0.5px;">✓ Café Verified</div>
            <div style="font-size:13.5px; font-weight:700; color:var(--ink, #0f1e3d);">${escapeHtml(res.data.cafeName || res.data.cafeId)}</div>
          </div>
        `;
      }

      // Hide camera viewport after QR is verified — no longer needed until selfie step
      cameraViewportEl.style.display = "none";
      scannerReticle.style.display = "none";
      btnStartScanner.style.display = "none";
      scannerHint.style.display = "none";
      if (manualWrap) manualWrap.style.display = "none";

      // Transition to Step 2
      await runGeofenceVerification();
    } catch (err) {
      hideLoading();
      showError(err?.message || "The code could not be checked. Please scan it again.");
      step1Badge.className = "z-badge z-badge-coral";
      step1Badge.textContent = "TRY AGAIN";
      cameraViewportEl.style.display = "none";
      scannerHint.style.display = "none";
      btnStartScanner.style.display = "flex";
      btnAction.textContent = "Scan the QR code first";
    }
  }

  // ── STEP 2: REAL GPS & GEOFENCE VERIFICATION ─────────────────────────────────
  async function runGeofenceVerification() {
    clearError();
    step2Ind.style.opacity = "1";
    step2Badge.className = "z-badge z-badge-gold";
    step2Badge.textContent = "LOCATING...";
    btnAction.disabled = true;
    btnAction.textContent = "Checking your location...";
    showLoading("Finding your location...");

    try {
      const pos = await getCurrentPosition({ highAccuracy: true, timeoutMs: 15000 });
      if (isClosed) return;
      showLoading("Checking the distance to the café...");

      const geoRes = await apiPost("/attendance/geofence/verify", {
        cafeId: verifiedCafe.cafeId,
        latitude: pos.latitude,
        longitude: pos.longitude,
        accuracyMeters: pos.accuracyMeters,
      });
      if (isClosed) return;
      hideLoading();

      if (!geoRes?.data?.verified) {
        throw new Error(geoRes?.data?.message || "You are too far from the café.");
      }

      geoCoords = pos;
      step2Badge.className = "z-badge z-badge-mint";
      const dist = Math.round(geoRes.data.distanceMeters || 0);
      step2Badge.textContent = `✓ ${dist} m from the café`;

      // Transition to Step 3
      await startSelfieCapture();
    } catch (err) {
      hideLoading();
      step2Badge.className = "z-badge z-badge-coral";
      step2Badge.textContent = "TRY AGAIN";
      showError(err?.message || "Your location could not be checked. Switch on location and try again.");
      btnAction.disabled = false;
      btnAction.textContent = "Check my location again";
      btnAction.onclick = () => runGeofenceVerification();
    }
  }

  // ── STEP 3: LIVE FRONT-CAMERA SELFIE ─────────────────────────────────────────
  async function startSelfieCapture() {
    clearError();
    step3Ind.style.opacity = "1";
    step3Badge.className = "z-badge z-badge-gold";
    step3Badge.textContent = "READY";

    // Switch camera to front 'user' camera
    stopEverything();

    cameraViewportEl.style.display = "flex";
    scannerReticle.style.display = "none";
    if (manualWrap) manualWrap.style.display = "none";
    faceGuide.style.display = "block";
    videoEl.style.display = "block";
    previewEl.style.display = "none";

    try {
      const stream = await openCamera(videoEl, "user");
      if (isClosed) {
        stopCamera(stream);
        return;
      }
      activeStream = stream;
    } catch (err) {
      if (isClosed) return;
      stopCamera(err?.stream);
      showError(err?.message || "The front camera could not be opened.");
      btnAction.disabled = false;
      btnAction.textContent = "Open the camera again";
      btnAction.onclick = () => startSelfieCapture();
      return;
    }

    btnAction.disabled = false;
    btnAction.textContent = "📸 Take photo";
    btnAction.onclick = async () => {
      try {
        selfieBlob = await captureFrameAsBlob(videoEl, { quality: 0.85, maxWidth: 960 });
        uploadedPhotoId = null;
        if (previewUrl) URL.revokeObjectURL(previewUrl);
        previewUrl = URL.createObjectURL(selfieBlob);
        previewEl.src = previewUrl;
        stopEverything();
        videoEl.style.display = "none";
        faceGuide.style.display = "none";
        previewEl.style.display = "block";

        step3Badge.className = "z-badge z-badge-mint";
        step3Badge.textContent = "✓ PHOTO TAKEN";

        isRetakeMode = true;
        btnCancel.textContent = "↺ Retake Photo";
        btnAction.disabled = false;
        btnAction.textContent = `✓ Complete ${isCheckIn ? "Check-In" : "Check-Out"}`;
        btnAction.onclick = () => submitAuthoritativePunch();
      } catch (capErr) {
        showError(capErr?.message || "The photo could not be taken. Please try again.");
      }
    };
  }

  // ── STEP 4: UPLOAD EVIDENCE & COMMIT AUTHORITATIVE PUNCH ─────────────────────
  async function submitAuthoritativePunch() {
    clearError();
    if (typeof navigator !== "undefined" && !navigator.onLine) {
      showError("Network connection required. Connect to the internet and try again. Your photo is still here.");
      showToast("Network connection required for attendance punches.", "coral");
      return;
    }
    btnAction.disabled = true;
    btnCancel.disabled = true;
    showLoading("Sending your photo...");

    try {
      if (!uploadedPhotoId) {
        const uploadRes = await apiPost("/attendance/evidence/upload", {
          selfieDataUrl: await blobToDataUrl(selfieBlob),
          punchType: flowType,
        });
        uploadedPhotoId = uploadRes?.data?.fileId;
        if (!uploadedPhotoId) throw new Error("The photo could not be sent. Please try again.");
      }

      showLoading("Recording your attendance...");
      const endpoint = isCheckIn ? "/attendance/check-in" : "/attendance/check-out";
      const punchRes = await apiPost(endpoint, {
        cafeId: verifiedCafe.cafeId,
        qrToken: scannedQrToken,
        latitude: geoCoords.latitude,
        longitude: geoCoords.longitude,
        accuracyMeters: geoCoords.accuracyMeters,
        selfieFileId: uploadedPhotoId,
        deviceFingerprint: "BROWSER-STAFF-DEVICE",
      });

      const attendance = punchRes?.data?.attendance;
      if (attendance) {
        cachedToday = attendance;
      }

      close();
      openPunchReceiptModal(flowType, attendance);
      if (typeof onDoneCallback === "function") {
        onDoneCallback(punchRes?.data);
      }
      showToast(isCheckIn ? "You are checked in." : "You are checked out.", "mint");
    } catch (err) {
      hideLoading();
      btnAction.disabled = false;
      btnCancel.disabled = false;
      // After five minutes the scan no longer counts, so start again from the QR code.
      const scanAgain = /QR|CHALLENGE|SCAN/.test(err?.code || "");
      btnAction.textContent = scanAgain ? "Scan the QR code again" : `Try ${isCheckIn ? "check-in" : "check-out"} again`;
      if (scanAgain) btnAction.onclick = () => openVerificationModal(flowType, onDoneCallback);
      showError(err?.message || "Your attendance could not be recorded. Please try again.");
    }
  }

  // Start sequence at Step 1 — wait for user to tap "Start Camera & Scan QR"
  // (mobile browsers require a user gesture before camera access).
  btnStartScanner.style.display = "flex";
  scannerHint.style.display = "none";
  btnAction.disabled = true;
  btnAction.textContent = "Scan QR to begin";
} catch (setupErr) {
  // Surface any modal setup failure as a toast so mobile users aren't left
  // staring at a blank screen after camera permission.
  console.error("[Attendance] Verification modal setup failed:", setupErr);
  showToast("Check-in failed to load: " + (setupErr?.message || "unknown error"), "coral");
  try { modal.remove(); } catch {}
}
} catch (err) {
  console.error("[Attendance] openVerificationModal failed:", err);
  showToast("Check-in failed to start: " + (err?.message || "unknown error"), "coral");
}

}

export { openVerificationModal as openPunchVerificationModal };

// ── PUNCH SUCCESS RECEIPT MODAL ──────────────────────────────────────────────
function openPunchReceiptModal(flowType, attendance) {
  let existing = document.getElementById("punch-receipt-modal");
  if (existing) existing.remove();

  const punchDate = flowType === "CHECK_IN"
    ? (attendance?.checkInAt ? new Date(attendance.checkInAt) : new Date())
    : (attendance?.checkOutAt ? new Date(attendance.checkOutAt) : new Date());
  const timeStr = punchDate.toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: true });
  const attRef = attendance?.attendanceId || `AT-${punchDate.toISOString().slice(0, 10).replace(/-/g, "")}`;

  const modal = document.createElement("div");
  modal.id = "punch-receipt-modal";
  modal.className = "modal-backdrop open flex items-center justify-center";
  modal.style.cssText = "position:fixed; inset:0; background:rgba(0,0,0,0.75); z-index:1060; padding:16px;";

  modal.innerHTML = `
    <div class="z-card" style="width:100%; max-width:440px; padding:26px; background:var(--bg-surface-1); border-radius:var(--radius-lg); box-shadow:var(--shadow-lg); text-align:center;">
      <div style="display:flex; justify-content:center; align-items:center; margin-bottom:14px;">
        <div style="width:48px; height:48px; display:inline-block;">
          ${CANONICAL_ZAMORIN_COMPANY_LOGO_SVG}
        </div>
      </div>
      <div id="receipt-modal-title" style="font-size:18px; font-weight:800; color:var(--text-primary); margin-bottom:4px;">
        ${flowType === "CHECK_IN" ? "Check-In recorded" : "Check-Out recorded"}
      </div>
      <div style="font-size:13px; color:var(--text-muted); margin-bottom:18px;">
        ${flowType === "CHECK_IN" ? "Have a good shift." : `You worked ${hoursText(attendance?.totalWorkedMinutes)} today.`}
      </div>

      <div style="padding:14px; background:var(--bg-surface-2); border-radius:var(--radius-md); text-align:left; font-size:12.5px; display:flex; flex-direction:column; gap:8px; margin-bottom:20px;">
        <div class="flex justify-between"><span>Punch Time:</span><strong style="color:var(--color-accent-mint);">${timeStr} IST</strong></div>
        <div class="flex justify-between"><span>Café:</span><strong>${escapeHtml(cachedShift?.assignedCafeName) || state.user?.primaryCafeName || state.user?.primaryCafeId || "Primary Outlet"}</strong></div>
        <div class="flex justify-between"><span>Attendance Ref:</span><strong style="font-family:monospace;">${attRef}</strong></div>
        <div class="flex justify-between"><span>Verification:</span><strong style="color:var(--color-accent-mint);">QR, location and photo</strong></div>
      </div>

      <button class="z-btn z-btn-primary z-btn-block" id="receipt-done-btn" style="padding:10px; font-weight:700;">
        Done &amp; Return
      </button>
    </div>
  `;

  document.body.appendChild(modal);
  const closeReceipt = () => {
    cleanupA11y();
    modal.remove();
  };
  const cleanupA11y = setupModalA11y(modal, { onClose: closeReceipt, titleId: "receipt-modal-title" });
  modal.querySelector("#receipt-done-btn")?.addEventListener("click", closeReceipt);
}

// ── CORRECTION REQUEST MODAL (WITH SUPPORTING ATTACHMENT) ─────────────────────
export function openCorrectionModal(onDoneCallback, prefill = {}) {
  let existing = document.getElementById("attendance-correction-modal");
  if (existing) existing.remove();

  const todayStr = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  const clock = (iso) => (iso ? new Date(iso).toLocaleTimeString("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" }) : "");
  const defaultDate = prefill?.businessDate || (prefill?.checkInAt ? String(prefill.checkInAt).slice(0, 10) : todayStr);

  const modal = document.createElement("div");
  modal.id = "attendance-correction-modal";
  modal.className = "modal-backdrop open flex items-center justify-center";
  modal.style.cssText = "position:fixed; inset:0; background:rgba(0,0,0,0.75); z-index:1050; padding:16px;";

  modal.innerHTML = `
    <div class="z-card" style="width:100%; max-width:500px; padding:24px; background:var(--bg-surface-1); border-radius:var(--radius-lg); box-shadow:var(--shadow-lg);">
      <div class="flex items-center justify-between" style="margin-bottom:16px;">
        <div id="corr-modal-title" style="font-size:16px; font-weight:800; color:var(--text-primary);">
          Request Attendance Correction
        </div>
        <button class="z-btn z-btn-xs z-btn-ghost" id="cmodal-close-btn" style="font-size:16px;" aria-label="Close correction modal">✕</button>
      </div>

      <div style="font-size:12.5px; color:var(--text-secondary); margin-bottom:16px;">
        Use this if you forgot to check in or out, or a time is wrong. Your manager must approve it.
      </div>

      <div style="display:flex; flex-direction:column; gap:12px; margin-bottom:18px;">
        <div>
          <label style="font-size:12px; font-weight:600; color:var(--text-secondary); margin-bottom:4px; display:block;">
            Date *
          </label>
          <input type="date" id="corr-date-input" class="z-input" style="width:100%;" value="${defaultDate}" max="${todayStr}" />
        </div>

        <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px;">
          <div>
            <label style="font-size:12px; font-weight:600; color:var(--text-secondary); margin-bottom:4px; display:block;">
              When you started
            </label>
            <input type="time" id="corr-in-input" class="z-input" style="width:100%;" value="${clock(prefill?.checkInAt)}" />
          </div>
          <div>
            <label style="font-size:12px; font-weight:600; color:var(--text-secondary); margin-bottom:4px; display:block;">
              When you left
            </label>
            <input type="time" id="corr-out-input" class="z-input" style="width:100%;" value="${clock(prefill?.checkOutAt)}" />
          </div>
        </div>

        <div>
          <label style="font-size:12px; font-weight:600; color:var(--text-secondary); margin-bottom:4px; display:block;">
            Reason *
          </label>
          <textarea id="corr-reason-input" class="z-input" rows="3" placeholder="For example: I forgot to check out after closing" style="width:100%; resize:none;"></textarea>
        </div>
      </div>

      <div class="flex justify-end gap-sm">
        <button class="z-btn z-btn-secondary" id="cmodal-cancel-btn">Cancel</button>
        <button class="z-btn z-btn-primary" id="cmodal-submit-btn" style="font-weight:700;">
          Submit Request
        </button>
      </div>
    </div>
  `;

  document.body.appendChild(modal);

  const close = () => {
    cleanupA11y();
    modal.remove();
  };
  const cleanupA11y = setupModalA11y(modal, { onClose: close, titleId: "corr-modal-title" });

  modal.querySelector("#cmodal-close-btn")?.addEventListener("click", close);
  modal.querySelector("#cmodal-cancel-btn")?.addEventListener("click", close);

  modal.querySelector("#cmodal-submit-btn")?.addEventListener("click", async () => {
    const reason = modal.querySelector("#corr-reason-input").value.trim();
    if (!reason) {
      showToast("Write the reason first.", "coral");
      return;
    }

    const reqDate = modal.querySelector("#corr-date-input").value;
    const reqIn = modal.querySelector("#corr-in-input").value;
    const reqOut = modal.querySelector("#corr-out-input").value;
    if (!reqDate || (!reqIn && !reqOut)) {
      showToast("Enter the date and at least one of the two times.", "coral");
      return;
    }
    // Times are typed in India time; leaving before the start time means the next morning
    const at = (time, days = 0) => new Date(new Date(`${reqDate}T${time}:00+05:30`).getTime() + days * 86400000).toISOString();

    const submitBtn = modal.querySelector("#cmodal-submit-btn");
    submitBtn.disabled = true;
    submitBtn.innerText = "Submitting...";

    try {
      const payload = {
        businessDate: reqDate,
        requestedCheckIn: reqIn ? at(reqIn) : null,
        requestedCheckOut: reqOut ? at(reqOut, reqIn && reqOut <= reqIn ? 1 : 0) : null,
        issueType: prefill?.checkInAt && !prefill?.checkOutAt ? "MISSED_CHECK_OUT" : "OTHER",
        reason,
      };
      if (prefill?.attendanceId) {
        payload.attendanceId = prefill.attendanceId;
      }

      await apiPost("/attendance/corrections", payload);

      close();
      showToast("Your request was sent to your manager.", "mint");
      if (onDoneCallback) onDoneCallback();
    } catch (err) {
      submitBtn.disabled = false;
      submitBtn.innerText = "Submit Request";
      showToast(err?.message || "Failed to submit correction request.", "coral");
    }
  });
}

// ── SHIFT CHANGE REQUEST MODAL ────────────────────────────────────────────────
function openShiftChangeModal(onDoneCallback, prefill = {}) {
  let existing = document.getElementById("staff-shift-change-modal");
  if (existing) existing.remove();

  const todayStr = new Date().toISOString().slice(0, 10);
  const defaultDate = prefill?.requestedDate || todayStr;
  const defaultCurrentShift = prefill?.currentShift || "Morning Shift (09:00 – 17:00)";

  const modal = document.createElement("div");
  modal.id = "staff-shift-change-modal";
  modal.className = "modal-backdrop open flex items-center justify-center";
  modal.style.cssText = "position:fixed; inset:0; background:rgba(0,0,0,0.75); z-index:1050; padding:16px;";

  modal.innerHTML = `
    <div class="z-card" style="width:100%; max-width:500px; padding:24px; background:var(--bg-surface-1); border-radius:var(--radius-lg); box-shadow:var(--shadow-lg);">
      <div class="flex items-center justify-between" style="margin-bottom:16px;">
        <div id="shift-change-modal-title" style="font-size:16px; font-weight:800; color:var(--text-primary);">
          Request Shift Change / Swap
        </div>
        <button class="z-btn z-btn-xs z-btn-ghost" id="scmodal-close-btn" style="font-size:16px;" aria-label="Close dialog">✕</button>
      </div>

      <div style="font-size:12.5px; color:var(--text-secondary); margin-bottom:16px;">
        Submit a shift adjustment, timing change, or swap request to café management.
      </div>

      <div style="display:flex; flex-direction:column; gap:12px; margin-bottom:18px;">
        <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px;">
          <div>
            <label style="font-size:12px; font-weight:600; color:var(--text-secondary); margin-bottom:4px; display:block;">
              Requested Date *
            </label>
            <input type="date" id="sc-date-input" class="z-input" style="width:100%;" value="${defaultDate}" />
          </div>
          <div>
            <label style="font-size:12px; font-weight:600; color:var(--text-secondary); margin-bottom:4px; display:block;">
              End Date (Optional)
            </label>
            <input type="date" id="sc-enddate-input" class="z-input" style="width:100%;" />
          </div>
        </div>

        <div>
          <label style="font-size:12px; font-weight:600; color:var(--text-secondary); margin-bottom:4px; display:block;">
            Currently Assigned Shift
          </label>
          <input type="text" id="sc-curr-input" class="z-input" style="width:100%;" value="${defaultCurrentShift}" />
        </div>

        <div>
          <label style="font-size:12px; font-weight:600; color:var(--text-secondary); margin-bottom:4px; display:block;">
            Requested Shift / Timing *
          </label>
          <select id="sc-target-input" class="z-input" style="width:100%;">
            <option value="MORNING">Morning Duty Shift (07:00 – 15:30)</option>
            <option value="AFTERNOON">Standard Afternoon Shift (11:00 – 19:30)</option>
            <option value="EVENING">Evening Rush Shift (14:30 – 23:00)</option>
            <option value="NIGHT">Closing / Night Shift (16:00 – 00:30)</option>
            <option value="WEEKLY_OFF_SWAP">Swap Weekly Off Day</option>
          </select>
        </div>

        <div>
          <label style="font-size:12px; font-weight:600; color:var(--text-secondary); margin-bottom:4px; display:block;">
            Reason for Request *
          </label>
          <textarea id="sc-reason-input" class="z-input" rows="3" placeholder="Provide reason for shift change (e.g. personal exam, transit scheduling)..." style="width:100%; resize:none;"></textarea>
        </div>

        <div>
          <label style="font-size:12px; font-weight:600; color:var(--text-secondary); margin-bottom:4px; display:block;">
            Additional Notes (Optional)
          </label>
          <input type="text" id="sc-notes-input" class="z-input" placeholder="Any additional coordination details..." style="width:100%;" />
        </div>
      </div>

      <div class="flex justify-end gap-sm">
        <button class="z-btn z-btn-secondary" id="scmodal-cancel-btn">Cancel</button>
        <button class="z-btn z-btn-primary" id="scmodal-submit-btn" style="font-weight:700;">
          Submit Request
        </button>
      </div>
    </div>
  `;

  document.body.appendChild(modal);

  const close = () => {
    cleanupA11y();
    modal.remove();
  };

  const cleanupA11y = setupModalA11y(modal, {
    onClose: close,
    titleId: "shift-change-modal-title",
  });

  modal.querySelector("#scmodal-close-btn")?.addEventListener("click", close);
  modal.querySelector("#scmodal-cancel-btn")?.addEventListener("click", close);

  modal.querySelector("#scmodal-submit-btn")?.addEventListener("click", async () => {
    const reason = modal.querySelector("#sc-reason-input").value.trim();
    if (!reason) {
      showToast("Please provide a reason for the shift change request.", "coral");
      return;
    }

    const requestedDate = modal.querySelector("#sc-date-input").value;
    if (!requestedDate) {
      showToast("Please specify the requested date.", "coral");
      return;
    }

    const endDate = modal.querySelector("#sc-enddate-input").value || null;
    const currentShift = modal.querySelector("#sc-curr-input").value.trim();
    const requestedShift = modal.querySelector("#sc-target-input").value;
    const notes = modal.querySelector("#sc-notes-input").value.trim();

    const submitBtn = modal.querySelector("#scmodal-submit-btn");
    submitBtn.disabled = true;
    submitBtn.innerText = "Submitting...";

    try {
      await apiPost("/shifts/me/requests", {
        requestedDate,
        endDate,
        currentShift,
        requestedShift,
        reason,
        notes,
      });

      close();
      showToast("Shift change request submitted successfully ✓", "mint");
      if (onDoneCallback) onDoneCallback();
    } catch (err) {
      submitBtn.disabled = false;
      submitBtn.innerText = "Submit Request";
      showToast(err?.message || "Failed to submit shift change request.", "coral");
    }
  });
}

// ── DISCREPANCY REPORTING MODAL ──────────────────────────────────────────────
function openDiscrepancyModal(onDoneCallback) {
  let existing = document.getElementById("discrepancy-modal");
  if (existing) existing.remove();

  const modal = document.createElement("div");
  modal.id = "discrepancy-modal";
  modal.className = "modal-backdrop open flex items-center justify-center";
  modal.style.cssText = "position:fixed; inset:0; background:rgba(0,0,0,0.75); z-index:1050; padding:16px;";

  modal.innerHTML = `
    <div class="z-card" style="width:100%; max-width:480px; padding:24px; background:var(--bg-surface-1); border-radius:var(--radius-lg); box-shadow:var(--shadow-lg);">
      <div class="flex items-center justify-between" style="margin-bottom:16px;">
        <div id="discrepancy-modal-title" style="font-size:16px; font-weight:800; color:var(--text-primary);">
          Report Attendance Discrepancy
        </div>
        <button class="z-btn z-btn-xs z-btn-ghost" id="dmodal-close-btn" style="font-size:16px;" aria-label="Close discrepancy modal">✕</button>
      </div>

      <div style="font-size:12.5px; color:var(--text-secondary); margin-bottom:16px;">
        Flag an error in your monthly timecard (e.g. missing shift hours, uncredited overtime, incorrect absence).
      </div>

      <div style="display:flex; flex-direction:column; gap:12px; margin-bottom:18px;">
        <div>
          <label style="font-size:12px; font-weight:600; color:var(--text-secondary); margin-bottom:4px; display:block;">
            Discrepancy Category *
          </label>
          <select id="dmodal-category" class="z-input" style="width:100%;">
            <option value="HOURS">Incorrect Worked Hours</option>
            <option value="OVERTIME">Missing / Unapproved Overtime</option>
            <option value="ABSENCE">Wrongly Marked Absent</option>
            <option value="LEAVE">Leave Balance Not Applied</option>
          </select>
        </div>

        <div>
          <label style="font-size:12px; font-weight:600; color:var(--text-secondary); margin-bottom:4px; display:block;">
            Details &amp; Affected Dates *
          </label>
          <textarea id="dmodal-memo" class="z-input" rows="3" placeholder="Describe the discrepancy clearly..." style="width:100%; resize:none;"></textarea>
        </div>
      </div>

      <div class="flex justify-end gap-sm">
        <button class="z-btn z-btn-secondary" id="dmodal-cancel-btn">Cancel</button>
        <button class="z-btn z-btn-coral" id="dmodal-submit-btn" style="font-weight:700;">
          Submit Discrepancy
        </button>
      </div>
    </div>
  `;

  document.body.appendChild(modal);

  const close = () => {
    cleanupA11y();
    modal.remove();
  };
  const cleanupA11y = setupModalA11y(modal, { onClose: close, titleId: "discrepancy-modal-title" });
  modal.querySelector("#dmodal-close-btn")?.addEventListener("click", close);
  modal.querySelector("#dmodal-cancel-btn")?.addEventListener("click", close);

  modal.querySelector("#dmodal-submit-btn")?.addEventListener("click", async () => {
    const memo = modal.querySelector("#dmodal-memo").value.trim();
    if (!memo) {
      showToast("Please provide details for the discrepancy.", "error");
      return;
    }

    try {
      await apiPost("/attendance/attestation", {
        month: currentMonth,
        decision: "REPORT_DISCREPANCY",
        remarks: memo,
      });
    } catch (err) {
      showToast(err?.message || "The discrepancy could not be reported. Please try again.", "error");
      return;
    }
    close();
    showToast("Discrepancy reported for administrative review.", "success");
    if (onDoneCallback) onDoneCallback();
  });
}

// ── DAY DRILLDOWN MODAL ──────────────────────────────────────────────────────
function openDayDrilldownModal(dateStr, record, onChanged) {
  let existing = document.getElementById("attendance-drilldown-modal");
  if (existing) existing.remove();

  const modal = document.createElement("div");
  modal.id = "attendance-drilldown-modal";
  modal.className = "modal-backdrop open flex items-center justify-center";
  modal.style.cssText = "position:fixed; inset:0; background:rgba(0,0,0,0.75); z-index:1050; padding:16px;";

  const punchIn = record?.checkInAt ? formatTimeStr(record.checkInAt) : "Not recorded";
  const punchOut = record?.checkOutAt ? formatTimeStr(record.checkOutAt) : "Not recorded";
  const worked = record?.totalWorkedMinutes > 0
    ? `${Math.floor(record.totalWorkedMinutes / 60)}h ${record.totalWorkedMinutes % 60}m`
    : "—";
  const attId = record?.id || record?.attendanceId || record?._id;

  modal.innerHTML = `
    <div class="z-card" style="width:100%; max-width:480px; padding:24px; background:var(--bg-surface-1); border-radius:var(--radius-lg); box-shadow:var(--shadow-lg);">
      <div class="flex items-center justify-between" style="margin-bottom:14px;">
        <div id="drilldown-modal-title" style="font-size:16px; font-weight:800; color:var(--text-primary);">
          Attendance Day Breakdown
        </div>
        <button class="z-btn z-btn-xs z-btn-ghost" id="ddmodal-close-btn" style="font-size:16px;" aria-label="Close breakdown modal">✕</button>
      </div>

      <div style="font-size:14px; font-weight:700; color:var(--brand-gold); margin-bottom:16px;">
        ${dateStr}
      </div>

      <div style="display:flex; flex-direction:column; gap:10px; font-size:13px; margin-bottom:20px;">
        <div class="flex justify-between" style="padding:8px 12px; background:var(--bg-surface-2); border-radius:var(--radius-sm);">
          <span>Scheduled Shift:</span><strong>${escapeHtml(record?.shiftName || "No shift planned")}</strong>
        </div>
        <div class="flex justify-between" style="padding:8px 12px; background:var(--bg-surface-2); border-radius:var(--radius-sm);">
          <span>Actual Punch In:</span><strong style="color:var(--color-accent-mint);">${punchIn}</strong>
        </div>
        <div class="flex justify-between" style="padding:8px 12px; background:var(--bg-surface-2); border-radius:var(--radius-sm);">
          <span>Actual Punch Out:</span><strong style="color:var(--brand-gold);">${punchOut}</strong>
        </div>
        <div class="flex justify-between" style="padding:8px 12px; background:var(--bg-surface-2); border-radius:var(--radius-sm);">
          <span>Worked Total:</span><strong>${worked}</strong>
        </div>
        <div class="flex justify-between" style="padding:8px 12px; background:var(--bg-surface-2); border-radius:var(--radius-sm);">
          <span>Verification Evidence:</span><strong>${record?.isManualEntry ? "Entered by a manager" : record?.selfieFileId || record?.attendanceEvidence?.checkIn ? "QR, location and selfie" : "None"}</strong>
        </div>
      </div>

      <!-- View Presence Evidence Button -->
      <button class="z-btn z-btn-sm z-btn-primary" id="ddmodal-view-evidence-btn" style="width:100%; margin-bottom:14px; font-weight:700; display:flex; align-items:center; justify-content:center; gap:8px;">
        📷 View Presence Evidence
      </button>

      <div class="flex justify-between items-center" style="padding-top:12px; border-top:1px solid var(--border-subtle);">
        <button class="z-btn z-btn-sm z-btn-ghost" id="ddmodal-corr-btn" style="color:var(--brand-gold);">
          Request Correction
        </button>
        <button class="z-btn z-btn-sm z-btn-secondary" id="ddmodal-done-btn">
          Close
        </button>
      </div>
    </div>
  `;

  document.body.appendChild(modal);

  const close = () => {
    cleanupA11y();
    modal.remove();
  };
  const cleanupA11y = setupModalA11y(modal, { onClose: close, titleId: "drilldown-modal-title" });
  modal.querySelector("#ddmodal-close-btn")?.addEventListener("click", close);
  modal.querySelector("#ddmodal-done-btn")?.addEventListener("click", close);
  modal.querySelector("#ddmodal-corr-btn")?.addEventListener("click", () => {
    close();
    openCorrectionModal(onChanged, record);
  });
  modal.querySelector("#ddmodal-view-evidence-btn")?.addEventListener("click", () => {
    if (attId) {
      openAttendanceEvidenceViewer({ attendanceId: attId });
    } else {
      showToast("No attendance ID associated with this record.", "coral");
    }
  });
}

// ── CSV EXPORT UTILITY ───────────────────────────────────────────────────────
function exportAttendanceCsv() {
  if (!cachedHistory.length) { showToast("No attendance records found for the selected period", "info"); return; }
  const headers = ["Date", "Shift", "Check In", "Check Out", "Worked Hours", "Approved Overtime Hours", "Status"];
  const rows = cachedHistory.map((r) => [
    r.businessDate || "", r.shiftName || "",
    r.checkInAt ? formatTimeStr(r.checkInAt) : "—", r.checkOutAt ? formatTimeStr(r.checkOutAt) : "—",
    r.totalWorkedMinutes > 0 ? (r.totalWorkedMinutes / 60).toFixed(2) : "0.00",
    ((r.approvedOvertimeMinutes || 0) / 60).toFixed(2), statusName(r.status) + (r.isLate ? ", late" : ""),
  ]);
  exportGrid({ headers, rows, title: "My Attendance", filename: `Zamorin_My_Attendance_${currentMonth}` });
  showToast("Attendance downloaded (XLSX) ✓", "mint");
}
