// =============================================================================
// ZAMORIN CAFÉ ERP — ATTENDANCE SECURE EVIDENCE VIEWER MODAL
// =============================================================================

'use strict';

import { apiGet, getAccessToken, getOrCreateDeviceId, API_BASE_URL } from '../../apiClient.js';
import { showToast } from '../../components.js';
import { CANONICAL_ZAMORIN_COMPANY_LOGO_SVG } from '../../utils/qrCodeGen.js';

function escHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function fetchEvidencePhotoBlob(mediaId) {
  const token = getAccessToken();
  const headers = {
    'x-device-id': getOrCreateDeviceId(),
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  const res = await fetch(`${API_BASE_URL}/attendance/evidence/media/${encodeURIComponent(mediaId)}`, {
    method: 'GET',
    credentials: 'include',
    headers,
  });
  if (!res.ok) {
    throw new Error(res.status === 404 ? 'The photo is no longer stored.' : 'The photo could not be loaded. Please try again.');
  }
  return await res.blob();
}

/**
 * Opens the canonical Attendance Evidence Viewer Modal.
 * Supports viewing Check-In and Check-Out selfies, QR & GPS verification indicators.
 *
 * @param {Object} options
 * @param {string} options.attendanceId
 * @param {'CHECK_IN'|'CHECK_OUT'} [options.initialType='CHECK_IN']
 */
export async function openAttendanceEvidenceViewer({ attendanceId, initialType = 'CHECK_IN' } = {}) {
  let modalMount = document.getElementById('zamorin-evidence-viewer-mount');
  if (!modalMount) {
    modalMount = document.createElement('div');
    modalMount.id = 'zamorin-evidence-viewer-mount';
    document.body.appendChild(modalMount);
  }

  modalMount.innerHTML = `
    <div class="modal-backdrop open" id="evidence-viewer-backdrop" style="position:fixed;inset:0;background:rgba(12,11,10,0.85);z-index:10000;display:flex;align-items:center;justify-content:center;padding:16px;backdrop-filter:blur(4px);">
      <div class="modal-card z-card" style="width:680px;max-width:96vw;max-height:92vh;overflow-y:auto;background:var(--surface-raised, #242220);border:1px solid var(--border-subtle, #3d3935);box-shadow:var(--shadow-2xl);border-radius:12px;padding:24px;color:var(--ink, #ede8e1);">
        <div style="display:flex;align-items:center;justify-content:center;padding:48px 0;">
          <div class="za-spinner" style="width:36px;height:36px;border:3px solid rgba(177,125,56,0.2);border-top-color:var(--primary, #b17d38);border-radius:50%;animation:spin 0.8s linear infinite;"></div>
          <span style="margin-left:14px;font-size:14px;color:var(--muted);">Loading...</span>
        </div>
      </div>
    </div>
  `;

  let currentObjectUrl = null;

  const cleanup = () => {
    if (currentObjectUrl) {
      URL.revokeObjectURL(currentObjectUrl);
      currentObjectUrl = null;
    }
    window.removeEventListener('keydown', onKey);
    modalMount.innerHTML = '';
  };

  const onKey = (e) => {
    if (e.key === 'Escape' || e.keyCode === 27) {
      cleanup();
    }
  };
  window.addEventListener('keydown', onKey);

  try {
    const res = await apiGet(`/attendance/evidence/record/${encodeURIComponent(attendanceId)}`);
    const data = res?.data;

    if (!data) {
      throw new Error('Evidence record unavailable.');
    }

    let currentPunch = initialType === 'CHECK_OUT' && data.checkOut ? 'CHECK_OUT' : 'CHECK_IN';

    const render = () => {
      const isCheckIn = currentPunch === 'CHECK_IN';
      const evidence = isCheckIn ? data.checkIn : data.checkOut;

      modalMount.innerHTML = `
        <div class="modal-backdrop open" id="evidence-viewer-backdrop" style="position:fixed;inset:0;background:rgba(12,11,10,0.85);z-index:10000;display:flex;align-items:center;justify-content:center;padding:16px;backdrop-filter:blur(4px);">
          <div class="modal-card z-card" style="width:680px;max-width:96vw;max-height:92vh;overflow-y:auto;background:var(--surface-raised, #242220);border:1px solid var(--border-subtle, #3d3935);box-shadow:var(--shadow-2xl);border-radius:12px;padding:24px;color:var(--ink, #ede8e1);">
            
            <!-- Header -->
            <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:16px;border-bottom:1px solid var(--border-subtle, #33302c);padding-bottom:12px;">
              <div style="display:flex;align-items:center;gap:12px;">
                <div style="width:34px;height:34px;flex-shrink:0;display:flex;align-items:center;justify-content:center;">
                  ${CANONICAL_ZAMORIN_COMPANY_LOGO_SVG}
                </div>
                <div>
                  <div style="display:inline-flex;align-items:center;gap:6px;font-size:11px;font-weight:800;letter-spacing:0.08em;text-transform:uppercase;color:var(--bronze-400, #d4a359);margin-bottom:2px;">
                    <span>📷</span> PHYSICAL PRESENCE VERIFICATION
                  </div>
                  <h3 style="margin:0 0 2px;font-size:18px;font-weight:800;color:var(--ink);">${escHtml(data.employeeName)}</h3>
                  <div style="font-size:12px;font-family:var(--font-mono, monospace);color:var(--muted);">
                    Emp ID: ${escHtml(data.permanentEmployeeId || data.userId)} · ${escHtml(data.cafeName)} (${escHtml(data.cafeId)})
                  </div>
                </div>
              </div>
              <button class="z-btn z-btn-xs z-btn-ghost" id="evidence-close-x" type="button" style="font-size:16px;line-height:1;cursor:pointer;">✕</button>
            </div>

            <!-- Punch Selector Tabs -->
            <div style="display:flex;gap:8px;margin-bottom:16px;">
              <button class="z-btn z-btn-sm ${isCheckIn ? 'z-btn-primary' : 'z-btn-secondary'}" id="btn-select-checkin" type="button" style="font-weight:700;">
                🟢 Check-In Evidence
              </button>
              <button class="z-btn z-btn-sm ${!isCheckIn ? 'z-btn-primary' : 'z-btn-secondary'}" id="btn-select-checkout" type="button" style="font-weight:700;" ${!data.checkOut ? 'disabled title="Not checked out yet"' : ''}>
                🔴 Check-Out Evidence ${!data.checkOut ? '(Pending)' : ''}
              </button>
            </div>

            <!-- Verification Metadata Cards -->
            <div style="display:grid;grid-template-columns:repeat(auto-fit, minmax(170px, 1fr));gap:10px;margin-bottom:16px;">
              <div style="background:var(--surface-sunken, #121110);border:1px solid var(--border-subtle, #33302c);border-radius:8px;padding:10px 14px;">
                <div style="font-size:10.5px;text-transform:uppercase;color:var(--muted);font-weight:700;">Punch Timestamp</div>
                <div style="font-size:13.5px;font-weight:700;color:var(--ink);margin-top:2px;">
                  ${evidence?.time ? new Date(evidence.time).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true }) : '—'}
                </div>
                <div style="font-size:10.5px;color:var(--muted);">${escHtml(data.businessDate)} · ${escHtml(data.shiftName)}</div>
              </div>

              <div style="background:var(--surface-sunken, #121110);border:1px solid var(--border-subtle, #33302c);border-radius:8px;padding:10px 14px;">
                <div style="font-size:10.5px;text-transform:uppercase;color:var(--muted);font-weight:700;">QR Challenge</div>
                <div style="font-size:13.5px;font-weight:700;color:${evidence?.qrVerified ? 'var(--mint-400, #34d399)' : 'var(--muted)'};margin-top:2px;">
                  ${evidence?.qrVerified ? '✓ Scanned' : 'Not scanned'}
                </div>
                <div style="font-size:10.5px;color:var(--muted);">${evidence?.qrVerified ? 'Code shown at the café' : 'Recorded by a manager, or no QR'}</div>
              </div>

              <div style="background:var(--surface-sunken, #121110);border:1px solid var(--border-subtle, #33302c);border-radius:8px;padding:10px 14px;">
                <div style="font-size:10.5px;text-transform:uppercase;color:var(--muted);font-weight:700;">Geolocation Proof</div>
                <div style="font-size:13.5px;font-weight:700;color:${evidence?.geofenceVerified ? 'var(--mint-400, #34d399)' : typeof evidence?.distanceMeters === 'number' ? 'var(--coral-400, #f87171)' : 'var(--muted)'};margin-top:2px;">
                  ${evidence?.geofenceVerified ? '✓ At the café' : typeof evidence?.distanceMeters === 'number' ? '✕ Away from the café' : 'Not checked'}
                </div>
                <div style="font-size:10.5px;color:var(--muted);">
                  ${typeof evidence?.distanceMeters === 'number' ? `${Math.round(evidence.distanceMeters)} m from the café` : 'No location was recorded'}
                </div>
              </div>
            </div>

            <!-- Management Correction Warning -->
            ${
              data.isCorrection
                ? `
              <div style="background:rgba(217,119,6,0.12);border:1px solid #d97706;border-radius:8px;padding:10px 14px;margin-bottom:16px;font-size:12px;color:#fbbf24;">
                <strong>⚠️ Management Correction Applied:</strong>
                <span>A manager changed the times of this day. The photo and location are from the original check-in.</span>
                ${data.correctionReason ? `<div style="margin-top:4px;color:var(--muted);">Reason: "${escHtml(data.correctionReason)}"</div>` : ''}
              </div>
            `
                : ''
            }

            <!-- Large Authenticated Selfie Display -->
            <div style="background:var(--surface-sunken, #121110);border:1px solid var(--border-subtle, #33302c);border-radius:10px;padding:16px;text-align:center;margin-bottom:18px;">
              <div id="evidence-photo-container" style="min-height:280px;display:flex;align-items:center;justify-content:center;flex-direction:column;">
                <div class="za-spinner" style="width:28px;height:28px;border:3px solid rgba(177,125,56,0.2);border-top-color:var(--primary, #b17d38);border-radius:50%;animation:spin 0.8s linear infinite;"></div>
                <span style="font-size:12px;color:var(--muted);margin-top:8px;">Loading photo...</span>
              </div>
              <div style="font-size:11px;color:var(--muted);margin-top:10px;">
                Opening this photo is written to the audit history.
              </div>
            </div>

            <!-- Action Controls -->
            <div style="display:flex;justify-content:flex-end;gap:10px;">
              <button class="z-btn z-btn-sm z-btn-ghost" id="evidence-close-btn" type="button" style="padding:6px 18px;">Close</button>
            </div>
          </div>
        </div>
      `;

      // Event handlers
      modalMount.querySelector('#evidence-close-x')?.addEventListener('click', cleanup);
      modalMount.querySelector('#evidence-close-btn')?.addEventListener('click', cleanup);

      modalMount.querySelector('#btn-select-checkin')?.addEventListener('click', () => {
        if (currentPunch !== 'CHECK_IN') {
          currentPunch = 'CHECK_IN';
          render();
        }
      });

      modalMount.querySelector('#btn-select-checkout')?.addEventListener('click', () => {
        if (currentPunch !== 'CHECK_OUT' && data.checkOut) {
          currentPunch = 'CHECK_OUT';
          render();
        }
      });

      // Load authenticated selfie image
      const photoContainer = modalMount.querySelector('#evidence-photo-container');
      if (evidence?.selfieMediaId) {
        fetchEvidencePhotoBlob(evidence.selfieMediaId)
          .then((blob) => {
            if (currentObjectUrl) URL.revokeObjectURL(currentObjectUrl);
            currentObjectUrl = URL.createObjectURL(blob);
            if (photoContainer) {
              photoContainer.innerHTML = `
                <img src="${currentObjectUrl}" alt="Contemporaneous Attendance photograph evidence" style="max-width:100%;max-height:360px;border-radius:8px;border:1px solid rgba(255,255,255,0.1);box-shadow:0 8px 24px rgba(0,0,0,0.4);object-fit:cover;" />
              `;
            }
          })
          .catch((err) => {
            if (photoContainer) {
              photoContainer.innerHTML = `
                <div style="color:var(--coral-400, #f87171);font-size:13px;padding:24px;">
                  ⚠️ ${escHtml(err.message || 'Access denied')}
                </div>
              `;
            }
          });
      } else {
        if (photoContainer) {
          photoContainer.innerHTML = `
            <div style="color:var(--muted);font-size:13px;padding:32px;">
              📷 No photo is stored for this ${isCheckIn ? 'check-in' : 'check-out'}.
            </div>
          `;
        }
      }
    };

    render();
  } catch (err) {
    modalMount.innerHTML = `
      <div class="modal-backdrop open" style="position:fixed;inset:0;background:rgba(12,11,10,0.85);z-index:10000;display:flex;align-items:center;justify-content:center;padding:16px;">
        <div class="modal-card z-card" style="width:440px;background:var(--surface-raised, #242220);padding:24px;border-radius:12px;border:1px solid var(--border-subtle);text-align:center;">
          <h3 style="color:var(--coral-400, #f87171);margin-top:0;">Failed to Load Evidence</h3>
          <p style="font-size:13px;color:var(--muted);">${escHtml(err.message || 'Evidence record could not be retrieved.')}</p>
          <button class="z-btn z-btn-sm z-btn-primary" id="evidence-err-close">Close</button>
        </div>
      </div>
    `;
    modalMount.querySelector('#evidence-err-close')?.addEventListener('click', cleanup);
  }
}
