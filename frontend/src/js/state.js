// =============================================================================
// ZAMORIN CAFE ERP — APP STATE
// A deliberately tiny store: current role, current route, session, settings.
// =============================================================================

import { ROLES } from "./navigation.js";

const listeners = new Set();

export const state = {
  auth: {
    authenticated: false,
    loading: true,
    user: null,
    error: null,
  },
  session: {
    state: "AUTHENTICATED", // INITIALISING | AUTHENTICATED | REFRESHING | EXPIRED | SIGNED_OUT | DEV_PREVIEW
    deviceId: null,
    isOnline: typeof navigator !== "undefined" ? navigator.onLine : true,
    lastSync: Date.now(),
  },
  role: null, // Derived from backend authenticated identity (/auth/me)
  originalRole: null,
  activeWorkspace: null,
  supervisedEmployeeId: null,
  currentCafeId: null,
  selectedCafeId: null,
  isTrainingMode: false,
  route: "dashboard",
  attendance: {
    status: "not_checked_in", // not_checked_in | checked_in | checked_out
    checkInAt: null,
    checkOutAt: null,
  },
  settings: {
    theme: (typeof localStorage !== "undefined" && (localStorage.getItem("zamorin-theme") || localStorage.getItem("zm-theme"))) || "azure",
    fontSize: (typeof localStorage !== "undefined" && localStorage.getItem("zamorin-font-size")) || "standard",
    language: "en",
    notifications: {
      roster: true,
      leave: true,
      payslip: false,
    },
  },
};

// Many screens read these names. They always follow the signed-in person and the
// cafés the server says they may see.
Object.defineProperties(state, {
  currentUser: {
    enumerable: false,
    get() {
      const user = state.auth?.user || state.user;
      if (!user) return null;
      const listed = (state.cafes || []).map((c) => c.cafeId).filter(Boolean);
      return {
        ...user,
        role: String(user.role || "").toLowerCase(),
        fullName: user.fullName || user.name || "",
        assignedCafeIds: listed.length ? listed : user.assignedCafeIds || [],
      };
    },
  },
  assignedCafes: {
    enumerable: false,
    get: () => state.cafes || [],
    set: (cafes) => {
      // Performance cards carry extra figures; keep the full café list as the base.
      if (Array.isArray(cafes) && cafes.length && !state.cafes?.length) state.cafes = cafes;
    },
  },
});

export function setState(patch) {
  Object.assign(state, patch);
  listeners.forEach((fn) => fn(state));
}

export function setSettings(patch) {
  Object.assign(state.settings, patch);
  listeners.forEach((fn) => fn(state));
}

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
