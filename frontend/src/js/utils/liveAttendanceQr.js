// =============================================================================
// ZAMORIN CAFÉ ERP — LIVE ATTENDANCE QR
// One refresh loop for every screen that shows the rotating attendance code.
// =============================================================================

'use strict';

import { apiGet } from '../apiClient.js';

// The server hands out a new code once the old one has 8 seconds or less left.
// Changing it here at 7 means staff never scan a code that is about to expire.
const CHANGE_AT_SECONDS = 7;
const MAX_RETRY_SECONDS = 60;

/** A café id that can be used for one café's QR: not empty and not "all cafés". */
export function singleCafeId(...candidates) {
  return candidates.find((id) => typeof id === 'string' && /^[A-Z0-9]+-[A-Z0-9-]+$/i.test(id)) || '';
}

/** Active cafés the signed-in person may open, as [{ cafeId, name }]. */
export async function loadCafeChoices() {
  const res = await apiGet('/cafes');
  const cafes = Array.isArray(res?.data) ? res.data : res?.data?.cafes || [];
  return cafes
    .filter((cafe) => !cafe.status || cafe.status === 'ACTIVE')
    .map((cafe) => ({ cafeId: cafe.cafeId, name: cafe.name || cafe.displayName || cafe.cafeId }));
}

/**
 * Keeps one café's QR fresh until stop() is called or `anchor` leaves the page.
 * @param {Object} options
 * @param {Element} options.anchor - element that must stay on the page
 * @param {() => string} options.getCafeId
 * @param {(challenge: Object) => void} options.onQr
 * @param {(seconds: number) => void} [options.onTick] - seconds until the next code or retry
 * @param {(error: Error) => void} [options.onError]
 */
export function startLiveAttendanceQr({ anchor, getCafeId, onQr, onTick, onError }) {
  let nextLoadAt = 0;
  let failures = 0;
  let requestNumber = 0;
  let timer = null;

  const stop = () => {
    clearInterval(timer);
    timer = null;
    requestNumber += 1;
  };

  const load = async () => {
    const thisRequest = ++requestNumber;
    nextLoadAt = Infinity;
    const cafeId = getCafeId();
    if (!cafeId) return;
    try {
      const res = await apiGet(`/attendance/qr/active?cafeId=${encodeURIComponent(cafeId)}`);
      if (thisRequest !== requestNumber) return;
      const challenge = res?.data;
      const token = challenge?.opaqueToken || challenge?.qrToken;
      if (!token) throw new Error('The server did not send a code.');
      failures = 0;
      const seconds = Math.max(1, (challenge.remainingSeconds ?? 45) - CHANGE_AT_SECONDS);
      nextLoadAt = Date.now() + seconds * 1000;
      onQr({ ...challenge, token });
      onTick?.(seconds);
    } catch (error) {
      if (thisRequest !== requestNumber) return;
      failures += 1;
      nextLoadAt = Date.now() + Math.min(MAX_RETRY_SECONDS, 5 * 2 ** (failures - 1)) * 1000;
      onError?.(error);
    }
  };

  timer = setInterval(() => {
    if (!anchor.isConnected) {
      stop();
      return;
    }
    if (nextLoadAt === Infinity) return;
    onTick?.(Math.max(0, Math.ceil((nextLoadAt - Date.now()) / 1000)));
    if (Date.now() >= nextLoadAt) load();
  }, 1000);

  load();
  return { refresh: load, stop };
}
