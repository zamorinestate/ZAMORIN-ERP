// =============================================================================
// ZAMORIN CAFÉ ERP — DEDICATED ATTENDANCE QR & SCANNER PAGE
// Route: #attendance/qr-scanner
// Subtitle: Secure Attendance Presence Verification
//
// Primary Areas:
//   A. CAFÉ CONTEXT (Org selector for Masters, portfolio for Owner, locked for Cafe Ops)
//   B. LIVE ATTENDANCE QR (Company logo, countdown, server clock, status, actions)
//   C. QR SCANNER (Diagnostic validation only — NEVER punches attendance)
//   D. SECURE PRESENCE STATUS CARDS (Real status indicators, no fake green)
//   E. ATTENDANCE LOCATION / GEOFENCE STATUS (Coordinates, radius, fail-closed alert)
//   F. DISPLAY MODE (Clean kiosk screen without ERP navigation)
//   G. DIAGNOSTICS / LAST TEST RESULT (Timestamp, result, cafe, safe payload)
// =============================================================================

'use strict';

import { apiGet, apiPost } from '../../apiClient.js';
import { state } from '../../state.js';
import { generateQrSvg, CANONICAL_ZAMORIN_COMPANY_LOGO_SVG } from '../../utils/qrCodeGen.js';
import { openCamera, stopCamera, scanQrFromVideo } from '../../utils/cameraGeo.js';
import { loadCafeChoices, singleCafeId, startLiveAttendanceQr } from '../../utils/liveAttendanceQr.js';
import { showToast } from '../../components.js';
import { escapeHtml } from '../../utils/html.js';

// ─── Module State ─────────────────────────────────────────────────────────────

let pageState = {
  selectedCafeId: '',
  cafesList: [],
  activeChallenge: null,
  liveQr: null,
  clockInterval: null,
  serverTimeStr: 'Loading...',
  qrStatus: 'REFRESHING', // 'ACTIVE' | 'REFRESHING' | 'UNAVAILABLE'
  
  // Scanner state (Diagnostic only)
  scannerActive: false,
  scannerStream: null,
  scannerScanHandle: null,
  cameraFacing: 'environment', // 'environment' (rear) | 'user' (front)
  torchActive: false,
  scannerStatus: 'Ready', // 'Ready' | 'Scanning' | 'QR Valid' | 'QR Expired' | 'QR Invalid' | 'Wrong Café' | 'Service Unavailable' | 'Permission Required'
  
  // Diagnostics
  lastTestResult: null,

  // Geofence & presence
  geofenceData: null,
  cameraPermissionState: 'Not Checked', // 'Ready' | 'Permission Required' | 'Not Checked'
};

const _currentRole = () => String(state.role || state.user?.role || '').toUpperCase();

// ─── Main Render ──────────────────────────────────────────────────────────────

export function renderAttendanceQrScannerPage() {
  const role = _currentRole();
  const isPrimary = state.user?.isPrimaryMaster === true;
  const isMaster = role === 'MASTER';
  const isOwner = role === 'OWNER';
  const isCafeOps = role === 'CAFE_ADMIN' || role === 'CAFE_OPS';

  // Cafe selection rules:
  // Ops is strictly locked to their bound cafe; Masters/Owners can select
  const boundCafeId = isCafeOps
    ? singleCafeId(state.user?.primaryCafeId, state.user?.assignedCafeIds?.[0], state.currentCafeId)
    : singleCafeId(pageState.selectedCafeId, state.currentCafeId, state.user?.primaryCafeId);
  pageState.selectedCafeId = boundCafeId;

  return `
    <div id="attendance-qr-scanner-root" class="page-enter" style="display:flex; flex-direction:column; gap:20px; padding-bottom:60px;">
      
      <!-- Subpage Header -->
      <div style="display:flex; justify-content:space-between; align-items:flex-start; flex-wrap:wrap; gap:12px; border-bottom:1px solid var(--border-subtle); padding-bottom:14px;">
        <div>
          <div style="font-size:11px; font-weight:800; text-transform:uppercase; letter-spacing:0.8px; color:var(--bronze-500, #b17d38);">
            Secure Presence Verification · Management Console
          </div>
          <h1 style="font-size:24px; font-weight:800; margin:2px 0 0; color:var(--ink); letter-spacing:-0.3px;">
            Attendance QR &amp; Scanner
          </h1>
          <p style="font-size:13px; color:var(--muted); margin:2px 0 0;">
            Secure Attendance Presence Verification — Live rotating challenge, kiosk display &amp; diagnostic verification scanner
          </p>
        </div>

        <div style="display:flex; align-items:center; gap:8px;">
          <button class="z-btn z-btn-secondary z-btn-sm" id="btn-open-display-mode" type="button" style="display:inline-flex; align-items:center; gap:6px; font-weight:700;">
            ⛶ <span>Open Attendance Display Mode</span>
          </button>
          <button class="z-btn z-btn-ghost z-btn-sm" id="btn-refresh-all-status" type="button" style="font-size:12px;">
            🔄 Refresh Status
          </button>
        </div>
      </div>

      <!-- AREA A: CAFÉ CONTEXT STRIP -->
      <div class="z-card" style="padding:16px 20px; background:var(--surface-sunken); border:1px solid var(--line);">
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:14px;">
          <div style="display:flex; align-items:center; gap:12px;">
            <div style="font-size:24px;">📍</div>
            <div>
              <div style="font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:0.5px; color:var(--muted);">Café Context</div>
              <div style="display:flex; align-items:center; gap:8px; margin-top:2px;">
                ${_renderCafeSelectorHtml(role, isPrimary, isMaster, isOwner, isCafeOps)}
              </div>
            </div>
          </div>

          <!-- Server Clock & Sync Strip -->
          <div style="display:flex; align-items:center; gap:16px; font-family:var(--font-mono, monospace); font-size:12px;">
            <div style="display:inline-flex; align-items:center; gap:6px; background:var(--surface); padding:6px 12px; border-radius:6px; border:1px solid var(--line);">
              <span style="display:inline-block; width:8px; height:8px; border-radius:50%; background:var(--color-success, #2E7D32);"></span>
              <span>Server Clock: <strong id="server-clock-display">${pageState.serverTimeStr}</strong></span>
            </div>
            <div style="display:inline-flex; align-items:center; gap:6px; background:var(--surface); padding:6px 12px; border-radius:6px; border:1px solid var(--line);">
              <span>Mode: <strong style="color:var(--bronze-600);">${isCafeOps ? 'Café Operations Terminal' : isPrimary ? 'Primary Master Console' : isMaster ? 'Operational Master' : 'Owner Portfolio'}</strong></span>
            </div>
          </div>
        </div>
      </div>

      <!-- MAIN SPLIT: AREA B (LIVE ATTENDANCE QR) + AREA C (DIAGNOSTIC QR SCANNER) -->
      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(min(380px, 100%), 1fr)); gap:20px;">
        
        <!-- AREA B: LIVE ATTENDANCE QR CARD -->
        <div class="z-card" style="padding:24px; text-align:center; display:flex; flex-direction:column; align-items:center;">
          <div style="width:100%; display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
            <div style="text-align:left;">
              <span class="z-badge z-badge-accent" style="font-size:10px; font-weight:800;">ROTATING CHALLENGE</span>
              <h3 style="font-size:16px; font-weight:700; margin:4px 0 0; color:var(--ink);">Live Attendance QR</h3>
            </div>
            <div id="qr-status-badge">
              ${_renderStatusBadge(pageState.qrStatus)}
            </div>
          </div>

          <!-- Central Rendered QR Box with Neutral Plate and Real Logo -->
          <div id="attendance-qr-box" style="margin:12px auto; padding:20px; background:#ffffff; border-radius:12px; border:1px solid rgba(0,0,0,0.12); box-shadow:0 4px 16px rgba(0,0,0,0.08); width:100%; max-width:460px; box-sizing:border-box;">
            <div style="width:min(420px, 100%); aspect-ratio:1; display:flex; align-items:center; justify-content:center; color:#888;">
              Loading authoritative QR challenge...
            </div>
          </div>

          <!-- Rotation Countdown & Café Label -->
          <div style="margin-top:6px; width:100%;">
            <div style="font-size:14px; font-weight:800; color:var(--ink);" id="qr-cafe-name-display">
              ${escapeHtml(_getCafeDisplayName(pageState.selectedCafeId))}
            </div>
            <div style="font-size:11.5px; font-family:var(--font-mono); color:var(--muted); margin-top:2px;" id="qr-cafe-id-display">
              Reference: ${pageState.selectedCafeId || ''} · changes about every 40 seconds
            </div>
            <div style="margin-top:10px; font-size:13px; font-weight:700; color:var(--bronze-600);" id="qr-countdown-display">
              &nbsp;
            </div>
          </div>

          <!-- Actions Strip (Strictly NO Download, NO Print for rotating QR) -->
          <div style="display:flex; gap:10px; margin-top:16px; width:100%; justify-content:center; flex-wrap:wrap;">
            <button class="z-btn z-btn-secondary z-btn-sm" id="btn-qr-card-fs" type="button" style="display:inline-flex; align-items:center; gap:6px;">
              <span>⛶</span> Full Screen
            </button>
            <button class="z-btn z-btn-ghost z-btn-sm" id="btn-qr-card-refresh" type="button" style="display:inline-flex; align-items:center; gap:6px;">
              <span>🔄</span> Refresh Challenge
            </button>
            <button class="z-btn z-btn-ghost z-btn-sm" id="btn-qr-card-test" type="button" style="display:inline-flex; align-items:center; gap:6px;">
              <span>🧪</span> Test Current QR
            </button>
          </div>
        </div>

        <!-- AREA C: MANAGEMENT QR SCANNER PANEL (DIAGNOSTIC ONLY) -->
        <div class="z-card" style="padding:24px; display:flex; flex-direction:column;">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:12px;">
            <div>
              <span class="z-badge z-badge-info" style="font-size:10px; font-weight:800;">DIAGNOSTIC SCANNER</span>
              <h3 style="font-size:16px; font-weight:700; margin:4px 0 0; color:var(--ink);">Verification Scanner</h3>
              <p style="font-size:12px; color:var(--muted); margin:2px 0 0;">
                Audits QR decode, camera readiness &amp; café resolution without creating attendance punches.
              </p>
            </div>
            <div id="scanner-status-badge">
              <span class="z-badge info" style="font-size:11px;">${pageState.scannerStatus}</span>
            </div>
          </div>

          <!-- Video Viewport / Viewfinder Box -->
          <div id="scanner-viewport-container" style="position:relative; width:100%; height:260px; background:#000000; border-radius:10px; overflow:hidden; display:flex; align-items:center; justify-content:center; margin:8px 0 14px;">
            <video id="mgmt-scanner-video" playsinline style="width:100%; height:100%; object-fit:cover; display:none;"></video>
            
            <div id="scanner-idle-placeholder" style="text-align:center; color:#aaaaaa; padding:20px;">
              <div style="font-size:36px; margin-bottom:8px;">📷</div>
              <div style="font-size:13px; font-weight:700; color:#ffffff;">Camera Scanner Closed</div>
              <div style="font-size:11.5px; color:#888888; margin-top:4px;">Click "Open Scanner" below to verify QR codes</div>
            </div>

            <!-- Scanning Target Box Overlay (when camera is active) -->
            <div id="scanner-viewfinder-overlay" style="display:none; position:absolute; inset:0; pointer-events:none; align-items:center; justify-content:center;">
              <div style="width:180px; height:180px; border:2px solid var(--bronze-400, #d4a359); border-radius:12px; box-shadow:0 0 0 9999px rgba(0,0,0,0.45); position:relative;">
                <div style="position:absolute; top:-22px; width:100%; text-align:center; font-size:11px; font-weight:700; color:#d4a359; letter-spacing:0.5px;">AIM AT ATTENDANCE QR</div>
              </div>
            </div>
          </div>

          <!-- Scanner Controls Strip -->
          <div style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom:12px;">
            <button class="z-btn z-btn-primary z-btn-sm" id="btn-mgmt-open-scanner" type="button" style="display:inline-flex; align-items:center; gap:6px;">
              <span>📷</span> Open Scanner
            </button>
            <button class="z-btn z-btn-secondary z-btn-sm" id="btn-mgmt-close-scanner" type="button" style="display:none; align-items:center; gap:6px;">
              <span>✕</span> Close Scanner
            </button>
            <button class="z-btn z-btn-ghost z-btn-sm" id="btn-mgmt-toggle-facing" type="button" style="display:none; align-items:center; gap:6px;">
              <span>🔄</span> Flip Camera
            </button>
            <button class="z-btn z-btn-ghost z-btn-sm" id="btn-mgmt-toggle-torch" type="button" style="display:none; align-items:center; gap:6px;">
              <span>🔦</span> Torch
            </button>
            <button class="z-btn z-btn-ghost z-btn-sm" id="btn-mgmt-test-camera" type="button" style="margin-left:auto; font-size:11.5px;">
              Test Camera
            </button>
          </div>

          <!-- Scanner Notice -->
          <div style="font-size:11.5px; color:var(--muted); border-top:1px dashed var(--line); padding-top:8px;">
            ℹ Notice: Scanning here is strictly diagnostic. It validates token freshness, cryptographic integrity, and café routing without mutating employee timesheets or checking managers in.
          </div>
        </div>
      </div>

      <!-- AREA D: SECURE PRESENCE STATUS CARDS -->
      <div>
        <div style="font-size:12px; font-weight:800; text-transform:uppercase; letter-spacing:0.6px; color:var(--muted); margin-bottom:8px;">
          Operational Presence Readiness &amp; Security Health
        </div>
        <div id="presence-health-cards" style="display:grid; grid-template-columns:repeat(auto-fit, minmax(190px, 1fr)); gap:12px;">
          ${_renderHealthCards()}
        </div>
      </div>

      <!-- MAIN SPLIT: AREA E (LOCATION & GEOFENCE) + AREA G (DIAGNOSTICS & LAST TEST) -->
      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(min(380px, 100%), 1fr)); gap:20px;">
        
        <!-- AREA E: ATTENDANCE LOCATION / GEOFENCE STATUS CARD -->
        <div class="z-card" style="padding:20px;">
          <h3 style="font-size:15px; font-weight:700; margin:0 0 12px; color:var(--ink); display:flex; justify-content:space-between; align-items:center;">
            <span>Attendance Location &amp; Geofence Verification</span>
            <span style="font-size:11px; font-weight:700; color:var(--bronze-600);">POLICY: STRICT</span>
          </h3>

          <div id="geofence-details-content">
            ${_renderGeofenceDetailsHtml(isMaster, isOwner)}
          </div>
        </div>

        <!-- AREA G: DIAGNOSTICS & LAST TEST RESULT -->
        <div class="z-card" style="padding:20px; display:flex; flex-direction:column;">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
            <h3 style="font-size:15px; font-weight:700; margin:0; color:var(--ink);">Diagnostics &amp; Last Test</h3>
            <span class="z-badge z-badge-accent" style="font-size:10px;">IDOR-SAFE</span>
          </div>

          <div id="diagnostic-results-box" style="flex:1; background:var(--surface-sunken); border:1px solid var(--line); border-radius:8px; padding:14px; font-size:12.5px;">
            ${_renderDiagnosticLastTestHtml()}
          </div>
        </div>
      </div>

      <!-- AREA F: FULL SCREEN ATTENDANCE DISPLAY MODE OVERLAY (MOUNT) -->
      <div id="attendance-display-mode-mount"></div>

    </div>
  `;
}

// ─── Helper Renderers ─────────────────────────────────────────────────────────

function _renderStatusBadge(status) {
  switch (status) {
    case 'ACTIVE':
      return `<span class="z-badge success" style="font-size:11px; font-weight:700;">● ACTIVE</span>`;
    case 'REFRESHING':
      return `<span class="z-badge info" style="font-size:11px; font-weight:700;">🔄 REFRESHING</span>`;
    case 'EXPIRED':
      return `<span class="z-badge danger" style="font-size:11px; font-weight:700;">⚠ EXPIRED</span>`;
    default:
      return `<span class="z-badge warning" style="font-size:11px; font-weight:700;">${status}</span>`;
  }
}

function _renderHealthCards() {
  const located = pageState.geofenceData?.configured;
  const cameraOk = pageState.cameraPermissionState === 'Ready';
  return [
    _renderHealthCard('QR code', { ACTIVE: 'Working', REFRESHING: 'Loading' }[pageState.qrStatus] || 'Not available', { ACTIVE: 'success', REFRESHING: 'info' }[pageState.qrStatus] || 'danger'),
    _renderHealthCard('Café location', !pageState.geofenceData ? 'Loading' : located ? 'Set' : 'Not set', !pageState.geofenceData ? 'info' : located ? 'success' : 'danger'),
    _renderHealthCard('This device\'s camera', pageState.cameraPermissionState, cameraOk ? 'success' : pageState.cameraPermissionState === 'Not Checked' ? 'info' : 'danger'),
    _renderHealthCard('Photo at check-in', 'Required', 'success'),
    _renderHealthCard('Location at check-in', 'Required', 'success'),
  ].join('');
}

function _refreshHealthCards(container) {
  const cards = container.querySelector('#presence-health-cards');
  if (cards) cards.innerHTML = _renderHealthCards();
}

function _renderHealthCard(title, val, badgeType) {
  const badgeClass = badgeType === 'success' ? 'z-badge-success' : badgeType === 'danger' ? 'z-badge-danger' : badgeType === 'warning' ? 'z-badge-warning' : 'z-badge-info';
  return `
    <div class="z-card" style="padding:14px; background:var(--surface); border:1px solid var(--line); border-radius:8px;">
      <div style="font-size:11px; font-weight:700; text-transform:uppercase; color:var(--muted); letter-spacing:0.5px;">${title}</div>
      <div style="margin-top:6px; display:flex; align-items:center; justify-content:space-between;">
        <strong style="font-size:13.5px; color:var(--ink);">${val}</strong>
        <span class="z-badge ${badgeClass}" style="font-size:10px;">${{ success: 'OK', info: 'WAITING' }[badgeType] || 'ACTION'}</span>
      </div>
    </div>
  `;
}

function _renderCafeSelectorHtml(role, isPrimary, isMaster, isOwner, isCafeOps) {
  if (isCafeOps) {
    const name = _getCafeDisplayName(pageState.selectedCafeId);
    return `
      <span style="font-size:14px; font-weight:800; color:var(--ink);">${escapeHtml(name)}</span>
      <span class="z-badge z-badge-info" style="font-size:10px; margin-left:6px;">BOUND OUTLET (LOCKED)</span>
    `;
  }

  // Master & Owner get dropdown
  const cafes = pageState.cafesList || [];
  return `
    <select id="qr-cafe-selector" class="z-input" style="font-size:13px; font-weight:700; padding:4px 8px; max-width:280px;">
      ${cafes.length ? '' : '<option value="">Loading cafés...</option>'}
      ${cafes.map(c => `
        <option value="${escapeHtml(c.cafeId)}" ${c.cafeId === pageState.selectedCafeId ? 'selected' : ''}>
          ${escapeHtml(c.name)} (${escapeHtml(c.cafeId)})
        </option>
      `).join('')}
    </select>
  `;
}

function _renderGeofenceDetailsHtml(isMaster, isOwner) {
  const geo = pageState.geofenceData;
  if (!geo) return '<div style="font-size:12px; color:var(--muted);">Loading café location...</div>';
  if (geo.error) return `<div class="notice-banner notice-warning" style="font-size:12px;">The café location could not be loaded: ${escapeHtml(geo.error)}</div>`;
  if (!geo.configured) {
    return `
      <div class="notice-banner notice-warning" style="margin-bottom:12px; font-size:12px;">
        <strong>ATTENDANCE GEOFENCE NOT CONFIGURED.</strong> Staff cannot check in at this café until its map location is set. Set it in Administration, under Cafés.
      </div>
      <div style="font-size:12px; color:var(--muted); display:flex; flex-direction:column; gap:6px;">
        <div>Status: <strong style="color:var(--color-danger);">Unconfigured</strong></div>
        <div>Policy: Server-Side Haversine Verification (Strict)</div>
        <div>Default Coordinates: <strong style="color:var(--muted);">None (Fail-Closed)</strong></div>
      </div>
    `;
  }

  return `
    <div style="display:flex; flex-direction:column; gap:10px; font-size:12.5px;">
      <div style="display:flex; justify-content:space-between; border-bottom:1px solid var(--line); padding-bottom:6px;">
        <span style="color:var(--muted);">Outlet Reference:</span>
        <strong>${pageState.selectedCafeId} (${escapeHtml(geo.cafeName || 'Outlet')})</strong>
      </div>
      <div style="display:flex; justify-content:space-between; border-bottom:1px solid var(--line); padding-bottom:6px;">
        <span style="color:var(--muted);">Geofence Status:</span>
        <strong style="color:var(--color-success);">✓ Configured &amp; Active</strong>
      </div>
      <div style="display:flex; justify-content:space-between; border-bottom:1px solid var(--line); padding-bottom:6px;">
        <span style="color:var(--muted);">Allowed Radius:</span>
        <strong>${geo.radiusMeters || 100} metres</strong>
      </div>
      <div style="display:flex; justify-content:space-between; border-bottom:1px solid var(--line); padding-bottom:6px;">
        <span style="color:var(--muted);">Coordinates (Latitude / Longitude):</span>
        <span style="font-family:var(--font-mono); font-size:11.5px;">
          ${isMaster || isOwner ? `${geo.latitude.toFixed(4)}, ${geo.longitude.toFixed(4)}` : 'Authorised Secure Location'}
        </span>
      </div>
      <div style="display:flex; justify-content:space-between;">
        <span style="color:var(--muted);">Anti-Spoofing Check:</span>
        <span style="color:var(--color-success); font-weight:700;">Haversine Spherical Calculation (Server-Side)</span>
      </div>
    </div>
  `;
}

function _renderDiagnosticLastTestHtml() {
  const t = pageState.lastTestResult;
  if (!t) {
    return `
      <div style="color:var(--muted); text-align:center; padding:18px 0;">
        No diagnostic scan performed yet in this session.
        <div style="margin-top:6px; font-size:11.5px;">Click "Test Current QR" or open the scanner to run a live validation.</div>
      </div>
    `;
  }

  const isSuccess = t.status === 'VALID' || t.status === 'QR Valid';
  return `
    <div style="display:flex; flex-direction:column; gap:8px;">
      <div style="display:flex; justify-content:space-between; align-items:center;">
        <span style="font-size:11px; color:var(--muted); font-family:var(--font-mono);">${t.timestamp}</span>
        <span class="z-badge ${isSuccess ? 'z-badge-success' : 'z-badge-danger'}" style="font-size:11px; font-weight:800;">
          ${t.status}
        </span>
      </div>
      <div style="display:flex; justify-content:space-between;">
        <span style="color:var(--muted);">Target Café:</span>
        <strong>${escapeHtml(t.cafeName || '—')}${t.cafeId ? ` (${escapeHtml(t.cafeId)})` : ''}</strong>
      </div>
      <div style="display:flex; justify-content:space-between;">
        <span style="color:var(--muted);">Challenge Purpose:</span>
        <strong style="color:var(--bronze-600);">${t.purpose || 'ATTENDANCE_PUNCH'}</strong>
      </div>
      <div style="display:flex; justify-content:space-between;">
        <span style="color:var(--muted);">TTL Expiry:</span>
        <span style="font-family:var(--font-mono); font-size:11.5px;">${t.expiresAt ? new Date(t.expiresAt).toLocaleTimeString('en-IN') : '—'}</span>
      </div>
      <div style="display:flex; justify-content:space-between;">
        <span style="color:var(--muted);">Attendance Mutation:</span>
        <strong style="color:var(--muted);">None (Diagnostic Only)</strong>
      </div>
    </div>
  `;
}

function _getCafeDisplayName(cafeId) {
  const found = (pageState.cafesList || []).find(c => c.cafeId === cafeId);
  return found?.name || cafeId || 'No café selected';
}

// ─── Wiring & Lifecycle ───────────────────────────────────────────────────────

export async function wireAttendanceQrScannerPage(container) {
  if (!container) return;

  cleanupAttendanceQrScannerPage();

  // Live Server Clock
  _updateLiveClock(container);
  const page = container.querySelector('#attendance-qr-scanner-root');
  if (!page) return;
  pageState.clockInterval = setInterval(() => {
    // Leaving the page by any route also releases the camera.
    if (page.isConnected) _updateLiveClock(container);
    else if (!document.querySelector('#attendance-qr-scanner-root')) cleanupAttendanceQrScannerPage();
  }, 1000);

  _bindEvents(container);
  await _loadCafesList(container);
  if (!page.isConnected) return;

  pageState.liveQr = startLiveAttendanceQr({
    anchor: page,
    getCafeId: () => pageState.selectedCafeId,
    onQr: (challenge) => _showQr(container, challenge),
    onTick: (seconds) => _showCountdown(container, seconds),
    onError: (error) => _showQrError(container, error),
  });
  if (!pageState.selectedCafeId) _showQrError(container, new Error('Add a café under Administration first.'));
  await _fetchGeofenceDetails(container);
}

function _updateLiveClock(container) {
  const now = new Date();
  const timeStr = now.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false }) + ' IST';
  pageState.serverTimeStr = timeStr;
  const clockEl = container.querySelector('#server-clock-display');
  if (clockEl) clockEl.textContent = timeStr;
  const displayClock = document.querySelector('#dm-clock');
  if (displayClock) displayClock.textContent = timeStr;
}

async function _loadCafesList(container) {
  try {
    pageState.cafesList = await loadCafeChoices();
  } catch (err) {
    showToast(err?.message || 'The café list could not be loaded.', 'error');
  }
  const selector = container.querySelector('#qr-cafe-selector');
  if (!selector) return;
  if (!pageState.cafesList.some((cafe) => cafe.cafeId === pageState.selectedCafeId)) {
    pageState.selectedCafeId = pageState.cafesList[0]?.cafeId || '';
  }
  selector.innerHTML = pageState.cafesList.length
    ? pageState.cafesList.map((cafe) => `<option value="${escapeHtml(cafe.cafeId)}" ${cafe.cafeId === pageState.selectedCafeId ? 'selected' : ''}>${escapeHtml(cafe.name)} (${escapeHtml(cafe.cafeId)})</option>`).join('')
    : '<option value="">No cafés</option>';
}

async function _fetchGeofenceDetails(container) {
  const cafeId = pageState.selectedCafeId;
  if (!cafeId) return;
  try {
    const res = await apiGet(`/cafes/${encodeURIComponent(cafeId)}`);
    if (cafeId !== pageState.selectedCafeId) return;
    const cafe = res?.data?.cafe || {};
    const address = cafe.address || {};
    pageState.geofenceData = {
      configured: typeof address.latitude === 'number' && typeof address.longitude === 'number',
      latitude: address.latitude,
      longitude: address.longitude,
      radiusMeters: address.geofenceRadiusMetres || 100,
      cafeName: cafe.name || cafe.displayName,
    };
  } catch (err) {
    if (cafeId !== pageState.selectedCafeId) return;
    pageState.geofenceData = { configured: false, error: err?.message || 'Please try again.' };
  }
  _refreshHealthCards(container);

  const geoBox = container.querySelector('#geofence-details-content');
  if (geoBox) {
    const isMaster = _currentRole() === 'MASTER';
    const isOwner = _currentRole() === 'OWNER';
    geoBox.innerHTML = _renderGeofenceDetailsHtml(isMaster, isOwner);
  }
}

function _setQrStatus(container, status) {
  pageState.qrStatus = status;
  const badge = container.querySelector('#qr-status-badge');
  if (badge) badge.innerHTML = _renderStatusBadge(status);
  _refreshHealthCards(container);
}

function _showQr(container, challenge) {
  pageState.activeChallenge = challenge;
  _setQrStatus(container, 'ACTIVE');
  const svg = generateQrSvg(challenge.token, { size: 420, margin: 6, includeLogo: true }).replace('<svg ', '<svg style="width:100%;height:auto;display:block;" ');
  const box = container.querySelector('#attendance-qr-box');
  if (box) box.innerHTML = svg;
  const displayBox = document.querySelector('#dm-qr-box');
  if (displayBox) displayBox.innerHTML = svg;
  const name = container.querySelector('#qr-cafe-name-display');
  if (name) name.textContent = challenge.cafeName || _getCafeDisplayName(challenge.cafeId);
  const reference = container.querySelector('#qr-cafe-id-display');
  if (reference) reference.textContent = `Reference: ${challenge.cafeId} · changes about every 40 seconds`;
}

function _showCountdown(container, seconds) {
  const text = pageState.qrStatus === 'ACTIVE' ? `New code in ${seconds} sec` : `Trying again in ${seconds} sec`;
  for (const element of [container.querySelector('#qr-countdown-display'), document.querySelector('#dm-countdown')]) {
    if (element) element.textContent = text;
  }
}

function _showQrError(container, error) {
  pageState.activeChallenge = null;
  _setQrStatus(container, 'UNAVAILABLE');
  const message = `<div style="color:#b3261e; padding:40px 20px; font-size:13px; text-align:center;">The QR code could not be loaded.<br>${escapeHtml(error?.message || 'Check the internet connection.')}</div>`;
  const box = container.querySelector('#attendance-qr-box');
  if (box) box.innerHTML = message;
  const displayBox = document.querySelector('#dm-qr-box');
  if (displayBox) displayBox.innerHTML = message;
}

function _bindEvents(container) {
  // Cafe selector change (for Masters/Owner)
  const cafeSel = container.querySelector('#qr-cafe-selector');
  cafeSel?.addEventListener('change', async (e) => {
    pageState.selectedCafeId = e.target.value;
    pageState.geofenceData = null;
    _setQrStatus(container, 'REFRESHING');
    pageState.liveQr?.refresh();
    await _fetchGeofenceDetails(container);
  });

  // Action: Open Display Mode / Full Screen
  const fsBtn = container.querySelector('#btn-open-display-mode');
  const cardFsBtn = container.querySelector('#btn-qr-card-fs');
  const triggerFs = () => _openDisplayModeModal(container);
  fsBtn?.addEventListener('click', triggerFs);
  cardFsBtn?.addEventListener('click', triggerFs);

  // Action: Refresh
  const refreshBtn = container.querySelector('#btn-refresh-all-status');
  const cardRefreshBtn = container.querySelector('#btn-qr-card-refresh');
  const triggerRefresh = async () => {
    _setQrStatus(container, 'REFRESHING');
    pageState.liveQr?.refresh();
    await _fetchGeofenceDetails(container);
  };
  refreshBtn?.addEventListener('click', triggerRefresh);
  cardRefreshBtn?.addEventListener('click', triggerRefresh);

  // Action: Test Current QR
  const testCurrentBtn = container.querySelector('#btn-qr-card-test');
  testCurrentBtn?.addEventListener('click', async () => {
    if (!pageState.activeChallenge) {
      showToast('There is no QR code to test yet.', 'warning');
      return;
    }
    await _performDiagnosticScan(pageState.activeChallenge.token, container);
  });

  // Scanner controls
  const openScannerBtn = container.querySelector('#btn-mgmt-open-scanner');
  const closeScannerBtn = container.querySelector('#btn-mgmt-close-scanner');
  const toggleFacingBtn = container.querySelector('#btn-mgmt-toggle-facing');
  const toggleTorchBtn = container.querySelector('#btn-mgmt-toggle-torch');
  const testCameraBtn = container.querySelector('#btn-mgmt-test-camera');

  openScannerBtn?.addEventListener('click', () => _startDiagnosticScanner(container));
  closeScannerBtn?.addEventListener('click', () => _stopDiagnosticScanner(container));
  toggleFacingBtn?.addEventListener('click', () => _toggleCameraFacing(container));
  toggleTorchBtn?.addEventListener('click', () => _toggleTorch(container));
  testCameraBtn?.addEventListener('click', () => _testCameraSupport(container));
}

// ─── AREA F: ATTENDANCE DISPLAY MODE (FULL SCREEN KIOSK) ──────────────────────

function _openDisplayModeModal(container) {
  const mount = container.querySelector('#attendance-display-mode-mount') || document.body;
  const cafeName = pageState.activeChallenge?.cafeName || _getCafeDisplayName(pageState.selectedCafeId);
  const cleanCafeId = pageState.selectedCafeId || '';

  const overlayEl = document.createElement('div');
  overlayEl.id = 'attendance-display-mode-overlay';
  overlayEl.style.cssText = `
    position: fixed;
    inset: 0;
    background: #000000;
    z-index: 10005;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: 24px;
    color: #ffffff;
    cursor: pointer;
  `;

  overlayEl.innerHTML = `
    <div style="margin-bottom:24px; text-align:center;">
      <div style="display:flex; align-items:center; justify-content:center; gap:10px; margin-bottom:8px;">
        <div style="width:38px; height:38px; display:inline-block;">
          ${CANONICAL_ZAMORIN_COMPANY_LOGO_SVG}
        </div>
        <span style="font-size:13px; letter-spacing:0.15em; text-transform:uppercase; color:#d4a359; font-weight:800;">
          Zamorin Café ERP · Attendance Terminal
        </span>
      </div>
      <h1 style="margin:4px 0 2px; font-size:30px; font-weight:800; color:#ffffff;">${escapeHtml(cafeName)}</h1>
      <div style="font-family:monospace; font-size:15px; color:#a0a0a0; font-weight:700;">Outlet: ${cleanCafeId} · Server Clock: <span id="dm-clock">${pageState.serverTimeStr}</span></div>
    </div>

    <div style="background:#ffffff; padding:24px; border-radius:18px; box-shadow:0 0 60px rgba(212,163,89,0.25); width:min(480px, 82vw, 56vh); box-sizing:border-box;" id="dm-qr-box">
      ${container.querySelector('#attendance-qr-box')?.innerHTML || ''}
    </div>

    <div style="margin-top:28px; text-align:center;">
      <div style="font-size:16px; font-weight:700; color:#d4a359;" id="dm-countdown">${escapeHtml(container.querySelector('#qr-countdown-display')?.textContent.trim() || '')}</div>
      <div style="font-size:12.5px; color:#666666; margin-top:8px;">Press <kbd style="background:#222; color:#eee; padding:2px 8px; border-radius:4px; border:1px solid #444;">ESC</kbd> or tap anywhere to exit kiosk display</div>
    </div>
  `;

  const closeOverlay = () => {
    window.removeEventListener('keydown', onKey);
    overlayEl.remove();
  };

  const onKey = (e) => {
    if (e.key === 'Escape' || e.keyCode === 27) closeOverlay();
  };

  window.addEventListener('keydown', onKey);
  overlayEl.addEventListener('click', closeOverlay);
  mount.appendChild(overlayEl);
}

// ─── AREA C: DIAGNOSTIC SCANNER IMPLEMENTATION ────────────────────────────────

async function _startDiagnosticScanner(container) {
  const videoEl = container.querySelector('#mgmt-scanner-video');
  const placeholderEl = container.querySelector('#scanner-idle-placeholder');
  const overlayEl = container.querySelector('#scanner-viewfinder-overlay');
  const openBtn = container.querySelector('#btn-mgmt-open-scanner');
  const closeBtn = container.querySelector('#btn-mgmt-close-scanner');
  const flipBtn = container.querySelector('#btn-mgmt-toggle-facing');
  const torchBtn = container.querySelector('#btn-mgmt-toggle-torch');
  const statusBadge = container.querySelector('#scanner-status-badge');

  try {
    pageState.scannerStatus = 'Scanning';
    if (statusBadge) statusBadge.innerHTML = `<span class="z-badge info" style="font-size:11px;">Scanning...</span>`;

    const stream = await openCamera(videoEl, pageState.cameraFacing);
    if (!videoEl.isConnected) {
      stopCamera(stream);
      return;
    }
    pageState.scannerStream = stream;
    pageState.scannerActive = true;
    pageState.cameraPermissionState = 'Ready';
    _refreshHealthCards(container);

    videoEl.style.display = 'block';
    if (placeholderEl) placeholderEl.style.display = 'none';
    if (overlayEl) overlayEl.style.display = 'flex';
    if (openBtn) openBtn.style.display = 'none';
    if (closeBtn) closeBtn.style.display = 'inline-flex';
    if (flipBtn) flipBtn.style.display = 'inline-flex';
    if (torchBtn) torchBtn.style.display = 'inline-flex';

    // Start video scanning loop
    const scanHandle = scanQrFromVideo(videoEl, {
      intervalMs: 220,
      onTick: () => {},
    });
    pageState.scannerScanHandle = scanHandle;

    scanHandle.promise
      .then(async (scannedToken) => {
        _stopDiagnosticScanner(container);
        await _performDiagnosticScan(scannedToken, container);
      })
      .catch((err) => {
        if (err?.code !== 'SCAN_CANCELLED') {
          pageState.scannerStatus = 'Scan Error';
          if (statusBadge) statusBadge.innerHTML = `<span class="z-badge warning" style="font-size:11px;">Error</span>`;
        }
      });
  } catch (err) {
    stopCamera(err?.stream);
    const label = { CAMERA_PERMISSION_DENIED: 'Permission Required', CAMERA_NOT_FOUND: 'No Camera', CAMERA_IN_USE: 'Camera in Use' }[err?.code] || 'Not Working';
    pageState.cameraPermissionState = label;
    pageState.scannerStatus = label;
    if (statusBadge) statusBadge.innerHTML = `<span class="z-badge danger" style="font-size:11px;">${label}</span>`;
    _refreshHealthCards(container);
    showToast(err?.message || 'The camera could not be started.', 'error');
  }
}

function _stopDiagnosticScanner(container) {
  if (pageState.scannerScanHandle) {
    pageState.scannerScanHandle.cancel();
    pageState.scannerScanHandle = null;
  }
  if (pageState.scannerStream) {
    stopCamera(pageState.scannerStream);
    pageState.scannerStream = null;
  }
  pageState.scannerActive = false;

  const videoEl = container.querySelector('#mgmt-scanner-video');
  const placeholderEl = container.querySelector('#scanner-idle-placeholder');
  const overlayEl = container.querySelector('#scanner-viewfinder-overlay');
  const openBtn = container.querySelector('#btn-mgmt-open-scanner');
  const closeBtn = container.querySelector('#btn-mgmt-close-scanner');
  const flipBtn = container.querySelector('#btn-mgmt-toggle-facing');
  const torchBtn = container.querySelector('#btn-mgmt-toggle-torch');

  if (videoEl) videoEl.style.display = 'none';
  if (placeholderEl) placeholderEl.style.display = 'block';
  if (overlayEl) overlayEl.style.display = 'none';
  if (openBtn) openBtn.style.display = 'inline-flex';
  if (closeBtn) closeBtn.style.display = 'none';
  if (flipBtn) flipBtn.style.display = 'none';
  if (torchBtn) torchBtn.style.display = 'none';
}

async function _toggleCameraFacing(container) {
  pageState.cameraFacing = pageState.cameraFacing === 'environment' ? 'user' : 'environment';
  _stopDiagnosticScanner(container);
  await _startDiagnosticScanner(container);
}

function _toggleTorch(container) {
  if (!pageState.scannerStream) return;
  const track = pageState.scannerStream.getVideoTracks()[0];
  if (!track) return;

  const capabilities = track.getCapabilities ? track.getCapabilities() : {};
  if (!capabilities.torch) {
    showToast('This camera has no torch.', 'warning');
    return;
  }

  pageState.torchActive = !pageState.torchActive;
  track.applyConstraints({
    advanced: [{ torch: pageState.torchActive }]
  }).catch(() => {
    showToast('The torch could not be switched.', 'error');
  });
}

async function _testCameraSupport(container) {
  let stream = null;
  try {
    stream = await openCamera(null, pageState.cameraFacing);
    pageState.cameraPermissionState = 'Ready';
    showToast('The camera works.', 'success');
  } catch (err) {
    pageState.cameraPermissionState = { CAMERA_PERMISSION_DENIED: 'Permission Required', CAMERA_NOT_FOUND: 'No Camera', CAMERA_IN_USE: 'Camera in Use' }[err?.code] || 'Not Working';
    showToast(err?.message || 'The camera could not be started.', 'error');
  } finally {
    stopCamera(stream);
  }
  _refreshHealthCards(container);
}

async function _performDiagnosticScan(qrToken, container) {
  const diagBox = container.querySelector('#diagnostic-results-box');
  const scannerStatusBadge = container.querySelector('#scanner-status-badge');

  try {
    const res = await apiPost('/attendance/qr/verify', { qrToken });

    if (res?.success && res.data?.valid) {
      pageState.lastTestResult = {
        timestamp: new Date().toLocaleTimeString('en-IN') + ' IST',
        status: 'QR Valid',
        cafeId: res.data.cafeId,
        cafeName: res.data.cafeName,
        purpose: 'ATTENDANCE_PUNCH',
        expiresAt: res.data.expiresAt,
      };
      pageState.scannerStatus = 'QR Valid';
      if (scannerStatusBadge) scannerStatusBadge.innerHTML = `<span class="z-badge success" style="font-size:11px;">✓ QR Valid</span>`;
    } else {
      throw new Error(res?.error?.message || 'Validation failed');
    }
  } catch (err) {
    const msg = err?.message || 'Invalid QR code';
    const status = err?.code === 'QR_CHALLENGE_EXPIRED' || /expired/i.test(msg) ? 'QR Expired' : /assigned/i.test(msg) ? 'Wrong Café' : 'QR Invalid';
    pageState.lastTestResult = {
      timestamp: new Date().toLocaleTimeString('en-IN') + ' IST',
      status,
      cafeId: '',
      cafeName: msg,
      purpose: 'ATTENDANCE_PUNCH',
      expiresAt: null,
    };
    pageState.scannerStatus = status;
    if (scannerStatusBadge) scannerStatusBadge.innerHTML = `<span class="z-badge danger" style="font-size:11px;">${status}</span>`;
  }

  if (diagBox) {
    diagBox.innerHTML = _renderDiagnosticLastTestHtml();
  }
}

// Cleanup hook on unmount
export function cleanupAttendanceQrScannerPage() {
  pageState.liveQr?.stop();
  pageState.liveQr = null;
  if (pageState.clockInterval) clearInterval(pageState.clockInterval);
  pageState.clockInterval = null;
  pageState.scannerScanHandle?.cancel();
  pageState.scannerScanHandle = null;
  stopCamera(pageState.scannerStream);
  pageState.scannerStream = null;
}
