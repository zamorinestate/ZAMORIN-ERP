// =============================================================================
// ZAMORIN CAFE ERP — ENTRY POINT
//
// DIRECT DASHBOARD ENTRY & ZERO-COLLATERAL-CHANGE PROGRAMME
// -----------------------------------------------------------------------------
// In development & local preview mode:
//   1. On boot, loads the canonical MASTER (Primary Master) role context.
//   2. Seamlessly synchronizes with any active session from /api/v1/auth/me.
//   3. Shows a top banner indicating active role with instant view switching.
//   4. Directly mounts and renders the Command Centre Dashboard.
//
// PRODUCTION SECURITY:
//   1. DEV PREVIEW personas are NEVER used on public/production origins.
//   2. Production requires a valid authenticated /api/v1/auth/me session.
//   3. Unauthenticated production users are sent to the real login screen.
//   4. Development step-up auto-approval is restricted to localhost only.
// =============================================================================

import { startServerHeartbeat, whenServerAnswers } from "./utils/serverWake.js";
import { state, setState } from "./state.js";
import { applyAppearance, startAutoPagination } from "./utils/zui.js";
import { startEmojiIcons } from "./utils/emojiIcons.js";
import { startNotConnected } from "./utils/notConnected.js";
import { startRecordPickers } from "./utils/recordPicker.js";
import { loadSavedPreferences } from "./utils/preferences.js";
import { startPosPhase3 } from "./utils/posPhase3.js";
import { installAlertShim } from "./utils/dialogs.js";
import { NAVIGATION, ROLES, isRouteAllowed } from "./navigation.js";
import { renderShell, navigate } from "./router.js";
import { loadCafesForSelector, showToast } from "./components.js";
import {
  apiGet,
  apiPost,
  getOrCreateDeviceId,
  setStepUpAuthenticationHandler,
  setAccessToken,
  clearAllAuthTokens,
  addSessionExpirationListener,
  setSessionState,
  SessionState,
} from "./apiClient.js";
import { openMfaSetup } from "./components/mfaSetupModal.js";
import { registerServiceWorker } from "./updateManager.js";
import { initLanguage } from "./i18n.js";
import {
  renderLoginPage2,
  wireLoginPage2,
  renderPasswordResetRequest2,
  wirePasswordResetRequest2,
  renderPasswordResetVerify2,
  wirePasswordResetVerify2,
  renderPasswordResetFinal2,
  wirePasswordResetFinal2,
  renderForcedPasswordChange2,
  wireForcedPasswordChange2,
  renderMfaChallenge2,
  wireMfaChallenge2,
  renderRegisterPage2,
  wireRegisterPage2,
  renderStepUpModal,
  wireStepUpModal,
  showStepUpModal,
  showGlassAlert,
  abortActivePasskeyRequests,
} from "./pages/login2.js?v=3.5.0";
import { mountGuestQrOrdering } from "./pages/frontdesk/guestQrOrdering.js";
import { mountPublicCafeGateway } from "./pages/terminal/cafeGatewayPage.js";
import "./responsiveAuditor.js";
import { enablePagePrinting } from "./utils/printPage.js";

enablePagePrinting();

// The sign-in screen escapes the café's name with this helper but does not bring it along,
// so opening sign-in from a café link stopped with an error.
globalThis.escHtml ??= (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// =============================================================================
// DEVELOPMENT PREVIEW USERS
// =============================================================================
//
// These fixtures are strictly development/local-preview identities.
//
// IMPORTANT:
// They must NEVER be used as an authentication fallback on public,
// staging, preview-deployment, or production origins.
// =============================================================================

export const DEV_PREVIEW_USERS = Object.freeze({
  master: Object.freeze({
    _id: "MU-0001",
    id: "MU-0001",
    name: "Zamorin Primary Master",
    email: "master@example.com",
    role: "MASTER",
    organisationId: "ZAMORIN",
    status: "ACTIVE",
    isPrimaryMaster: true,
    isDevPreview: true,
  }),

  owner: Object.freeze({
    _id: "OU-0001",
    id: "OU-0001",
    name: "Zamorin Owner",
    email: "owner@example.com",
    role: "OWNER",
    organisationId: "ZAMORIN",
    status: "ACTIVE",
    isDevPreview: true,
  }),

  cafe_admin: Object.freeze({
    _id: "AU-0001",
    id: "AU-0001",
    name: "Cafe Admin (Ops)",
    email: "admin@example.com",
    role: "CAFE_ADMIN",
    primaryCafeId: "",
    primaryCafeName: "",
    assignedCafeIds: [],
    organisationId: "ZAMORIN",
    status: "ACTIVE",
    isDevPreview: true,
  }),

  staff: Object.freeze({
    _id: "SU-0001",
    id: "SU-0001",
    name: "Normal Employee / Staff",
    email: "staff@example.com",
    role: "STAFF",
    primaryCafeId: "",
    assignedCafeIds: [],
    organisationId: "ZAMORIN",
    status: "ACTIVE",
    isDevPreview: true,
  }),

  vendor: Object.freeze({
    _id: "VU-0001",
    id: "VU-0001",
    name: "Demo Supplier Co.",
    email: "vendor@example.com",
    role: "VENDOR",
    vendorId: "VENDOR-DEMO-001",
    organisationId: "ZAMORIN",
    status: "ACTIVE",
    isDevPreview: true,
  }),
});

// =============================================================================
// DEVELOPMENT ROLE RESOLUTION
// =============================================================================

export function getRequestedDevRole() {
  if (typeof window === "undefined") {
    return "master";
  }

  const params = new URLSearchParams(window.location.search);

  const requested = (
    params.get("role") ||
    params.get("devRole") ||
    localStorage.getItem("zamorin-dev-role") ||
    "master"
  ).toLowerCase();

  const authority = (params.get("authority") || "").toLowerCase();

  if (
    requested === "staff" ||
    requested === "employee" ||
    requested === "normal-employee"
  ) {
    return "staff";
  }

  if (requested === "owner") {
    return "owner";
  }

  if (
    requested === "admin" ||
    requested === "cafe_admin" ||
    requested === "cafe-admin"
  ) {
    return "cafe_admin";
  }

  if (
    requested === "master_normal" ||
    (requested === "master" && authority === "normal")
  ) {
    // Normal Master is permanently retired
    return null;
  }

  if (requested === "vendor" || requested === "supplier") {
    return "vendor";
  }

  return "master";
}

// =============================================================================
// ENVIRONMENT SECURITY
// =============================================================================

export function isLocalDevelopmentOrigin() {
  if (typeof window === "undefined") {
    return true;
  }

  const hostname = window.location.hostname;

  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "0.0.0.0" ||
    hostname.endsWith(".sslip.io") ||
    hostname.includes(".sslip.io")
  );
}

export function isDirectDashboardAllowed() {
  if (typeof window === "undefined") {
    return true;
  }

  return isLocalDevelopmentOrigin();
}

export function renderProductionFailClosedScreen() {
  if (typeof document === "undefined") {
    return;
  }

  const appEl = document.getElementById("app");

  if (!appEl) {
    return;
  }

  appEl.innerHTML = `
    <div
      style="
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        min-height: 100vh;
        font-family: sans-serif;
        background: #0b0f19;
        color: #f8fafc;
        text-align: center;
        padding: 24px;
      "
    >
      <h1 style="color: #ef4444; margin-bottom: 12px;">
        Production Security Guard
      </h1>

      <p
        style="
          color: #94a3b8;
          max-width: 480px;
          line-height: 1.5;
        "
      >
        Fail-closed: Direct dashboard bypass is strictly forbidden in
        production environments. Please authenticate with valid credentials.
      </p>
    </div>
  `;
}

// =============================================================================
// AUTHENTICATION HELPERS
// =============================================================================

export async function handleLoginSubmit({
  organisationId,
  email,
  password,
}) {
  const result = await apiPost("/auth/login", {
    organisationId,
    email,
    password,
    identifier: email,
  });

  if (result?.data?.accessToken) {
    setAccessToken(result.data.accessToken);
  }

  return result;
}

export async function handlePasswordResetRequest({
  organisationId,
  email,
}) {
  const result = await apiPost("/auth/password/forgot", {
    organisationId,
    email,
  });

  return result;
}

export async function handlePasswordResetVerify({
  organisationId,
  email,
  code,
}) {
  const result = await apiPost("/auth/password/reset/verify", {
    organisationId,
    email,
    code,
  });

  const challengeId = result?.data?.challengeId;
  const resetToken = result?.data?.resetToken;

  if (!challengeId || !resetToken) {
    throw new Error(
      "Password reset credentials missing in response."
    );
  }

  return {
    challengeId,
    resetToken,
  };
}

export async function handlePasswordResetFinal({
  organisationId,
  challengeId,
  resetToken,
  newPassword,
}) {
  const result = await apiPost("/auth/password/reset", {
    organisationId,
    challengeId,
    resetToken,
    newPassword,
  });

  return result;
}

export async function handlePasswordChange({
  organisationId,
  currentPassword,
  newPassword,
}) {
  const result = await apiPost("/auth/password/change", {
    organisationId,
    currentPassword,
    newPassword,
  });

  return result;
}

export function getSafeInternalRedirect(target) {
  if (!target || typeof target !== "string") return null;
  const trimmed = target.trim();
  // Disallow protocol-relative URLs (//example.com, \example.com)
  if (trimmed.startsWith("//") || trimmed.startsWith("\\\\") || trimmed.startsWith("/\\")) return null;
  // Disallow absolute URI schemes (http:, https:, javascript:, data:, etc.)
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return null;
  // Disallow control characters
  if (/[\r\n\0]/.test(trimmed)) return null;

  // Safe internal hash route: e.g. "#pos", "#settings", "#vendors", "pos", "settings"
  if (trimmed.startsWith("#")) {
    const rawRoute = trimmed.slice(1).replace(/^\/+/, "");
    return rawRoute || null;
  }
  // Safe relative internal pathname: e.g. "/pos", "/vendors", "/settings"
  if (trimmed.startsWith("/")) {
    const rawRoute = trimmed.slice(1);
    return rawRoute || null;
  }
  // Simple internal route key: e.g. "pos", "vendors"
  if (/^[a-zA-Z0-9_\-\/]+$/.test(trimmed)) {
    return trimmed;
  }
  return null;
}

function resolveAuthenticatedRole(user) {
  const rawRole = String(user?.role || "").toUpperCase();

  if (rawRole === "PRIMARY_MASTER" || rawRole === "MASTER") {
    return {
      role: "master",
      isPrimaryMaster: rawRole === "PRIMARY_MASTER" || Boolean(user?.isPrimaryMaster),
    };
  }

  if (rawRole === "OWNER") {
    return {
      role: "owner",
      isPrimaryMaster: false,
    };
  }

  if (rawRole === "CAFE_ADMIN" || rawRole === "ADMIN") {
    return {
      role: "cafe_admin",
      isPrimaryMaster: false,
    };
  }

  if (rawRole === "STAFF" || rawRole === "EMPLOYEE") {
    return {
      role: "staff",
      isPrimaryMaster: false,
    };
  }

  if (rawRole === "VENDOR") {
    return {
      role: "vendor",
      isPrimaryMaster: false,
    };
  }

  // Fail closed to the least-privileged application navigation context.
  return {
    role: "staff",
    isPrimaryMaster: false,
  };
}

// =============================================================================
// AUTHENTICATION SCREEN
// =============================================================================

// =============================================================================
// BACKEND HEALTH WARM-UP (NON-BLOCKING & ASYNCHRONOUS)
// =============================================================================
let warmupTriggered = false;

export function triggerBackendWarmup() {
  if (warmupTriggered) return;
  warmupTriggered = true;

  try {
    const apiBase = window.ZAMORIN_API_BASE_URL || "/api/v1";
    // Non-blocking fetch with ZERO credentials to wake up Render backend during cold starts
    fetch(`${apiBase}/health`, {
      method: "GET",
      cache: "no-store",
      credentials: "omit",
    }).catch(() => {
      // Non-blocking: warm-up failure does not affect the UI or user typing
    });
  } catch {}
}

export function mountAuthScreen(screen = "login", params = {}) {
  if (typeof document === "undefined") return;
  abortActivePasskeyRequests();

  const appEl = document.getElementById("app");
  if (!appEl) return;

  // Authentication screens must never display the development banner.
  document.getElementById("zamorin-dev-preview-banner")?.remove();

  appEl.className = "auth-screen";
  delete appEl.dataset.shellRole;

  if (screen === "login") {
    // Non-blocking wake-up call to backend
    triggerBackendWarmup();

    const activeCafe = params.cafeContext || null;
    appEl.innerHTML = renderLoginPage2({ ...params, cafeContext: activeCafe });
    wireLoginPage2(appEl, {
      onSubmit: async ({ organisationId, email, password, rememberDevice, targetCafeId }) => {
        await handleCompleteLoginFlow({ organisationId, email, password, rememberDevice, targetCafeId });
      },
      onForgotPassword: ({ organisationId, email }) => {
        mountAuthScreen("forgot", { organisationId, email });
      },
      onRegister: () => {
        mountAuthScreen("register");
      },
      onCafeOps: () => {
        window.location.href = "/cafe-operations/cafe-operations.html";
      },
      onPasskeySuccess: (user) => {
        handleAuthenticatedUserSession(user);
      }
    });
  } else if (screen === "mfa" && params.mfaSetupRequired) {
    // First sign-in with two-factor turned on: show the QR code to scan.
    appEl.innerHTML = renderLoginPage2(params);
    const mfaSetupToken = params.mfaChallengeToken || params.tempToken || "";
    openMfaSetup({
      start: async () => (await apiPost("/auth/mfa/setup", { mfaSetupToken }, { timeoutMs: 60000 }))?.data,
      confirm: (code) =>
        apiPost("/auth/mfa/confirm", { mfaSetupToken, code, rememberDevice: Boolean(params.rememberDevice) }, { timeoutMs: 60000 }),
    })
      .then((res) => {
        const accessToken = res?.data?.accessToken;
        if (accessToken) setAccessToken(accessToken);
        const user = res?.data?.user;
        if (user?.mustChangePassword) {
          mountAuthScreen("password_change", {
            organisationId: params.organisationId,
            email: params.email,
            user,
            notice: "You must change your password before you can access the system.",
          });
          return;
        }
        handleAuthenticatedUserSession(user);
      })
      .catch((err) => {
        mountAuthScreen("login", {
          notice: err?.code === "MFA_SETUP_CANCELLED"
            ? "An authenticator app is needed to sign in. Please sign in again to set it up."
            : err?.userMessage || err?.message || "Your setup session has expired. Please sign in again.",
        });
      });
  } else if (screen === "mfa") {
    const handleMfaSubmit = async ({ code }) => {
      try {
        const challengeToken = params.mfaChallengeToken || params.tempToken || "";
        const rememberDevice = Boolean(params.rememberDevice);
        const payload = { mfaChallengeToken: challengeToken, code, rememberDevice };

        const res = await apiPost("/auth/mfa/verify", payload, { timeoutMs: 60000 });

        const accessToken = res?.data?.accessToken || res?.data?.token;
        if (accessToken) {
          setAccessToken(accessToken);
        }
        const user = res?.data?.user;
        if (user) {
          handleAuthenticatedUserSession(user);
          return;
        }
        window.location.hash = "#dashboard";
        await boot();
      } catch (err) {
        if (
          err?.code === "MFA_TOKEN_EXPIRED" ||
          err?.code === "INVALID_OR_EXPIRED_SESSION" ||
          err?.code === "AUTH_TOKEN_EXPIRED" ||
          (err?.message && (err.message.includes("expired") || err.message.includes("Expired")) && (err.message.includes("token") || err.message.includes("challenge")))
        ) {
          mountAuthScreen("login", {
            notice: "Your verification session has expired. Please sign in again.",
          });
          return;
        }
        throw new Error(err.userMessage || err.message || "Invalid or expired MFA verification code.");
      }
    };

    appEl.innerHTML = renderMfaChallenge2(params);
    wireMfaChallenge2(appEl, {
      onSubmit: handleMfaSubmit,
      onBack: () => mountAuthScreen("login"),
    });
  } else if (screen === "forgot") {
    appEl.innerHTML = renderPasswordResetRequest2(params);
    wirePasswordResetRequest2(appEl, {
      onSubmit: async ({ organisationId, email }) => {
        const res = await handlePasswordResetRequest({ organisationId, email });
        mountAuthScreen("verify", { organisationId, email, challengeId: res?.data?.challengeId });
      },
      onBack: () => mountAuthScreen("login")
    });
  } else if (screen === "verify") {
    appEl.innerHTML = renderPasswordResetVerify2(params);
    wirePasswordResetVerify2(appEl, {
      onSubmit: async ({ code }) => {
        const res = await handlePasswordResetVerify({
          organisationId: params.organisationId,
          email: params.email,
          challengeId: params.challengeId,
          code
        });
        mountAuthScreen("reset", {
          organisationId: params.organisationId,
          resetToken: res.resetToken,
          challengeId: res.challengeId
        });
      },
      onResend: async () => {
        const res = await handlePasswordResetRequest({
          organisationId: params.organisationId || "ZAMORIN",
          email: params.email,
        });
        if (res?.data?.challengeId) {
          params.challengeId = res.data.challengeId;
        }
      },
      onBack: () => mountAuthScreen("forgot")
    });
  } else if (screen === "reset") {
    appEl.innerHTML = renderPasswordResetFinal2(params);
    wirePasswordResetFinal2(appEl, {
      onSubmit: async ({ newPassword }) => {
        await handlePasswordResetFinal({
          organisationId: params.organisationId,
          challengeId: params.challengeId,
          resetToken: params.resetToken,
          newPassword
        });
        mountAuthScreen("login", { notice: "Password updated successfully. Please sign in with your new password." });
      },
      onCancel: () => mountAuthScreen("login")
    });
  } else if (screen === "register") {
    appEl.innerHTML = renderRegisterPage2(params);
    wireRegisterPage2(appEl, {
      onLogin: () => mountAuthScreen("login")
    });
  } else if (screen === "password_change") {
    appEl.innerHTML = renderForcedPasswordChange2({
      notice: params.notice || "You must change your password before you can access the system.",
      email: params.email || "",
    });
    wireForcedPasswordChange2(appEl, {
      onSubmit: async ({ currentPassword, newPassword }) => {
        await handlePasswordChange({
          organisationId: params.organisationId || "ZAMORIN",
          currentPassword,
          newPassword,
        });
        // Changing the password ends every session, so the person signs in again with the new one
        clearAllAuthTokens();
        mountAuthScreen("login", { notice: "Password changed. Sign in with your new password." });
      },
      onCancel: () => {
        clearAllAuthTokens();
        mountAuthScreen("login", { notice: "Password change was cancelled. You must change your password to access the system." });
      }
    });
  }
}

async function handleCompleteLoginFlow({ organisationId, email, password, rememberDevice = false, targetCafeId = null }) {
  try {
    const loginPayload = {
      organisationId,
      email,
      // Trim accidental leading/trailing whitespace from copy-paste; stored
      // passwords never intentionally begin or end with spaces.
      password: typeof password === "string" ? password.trim() : password,
      rememberDevice: Boolean(rememberDevice),
      identifier: email,
      device: {
        deviceId: getOrCreateDeviceId(),
        deviceName: "Browser Client",
        deviceType: "DESKTOP",
      },
    };
    if (targetCafeId) {
      loginPayload.targetCafeId = String(targetCafeId).trim().toUpperCase();
    }

    const res = await whenServerAnswers(
      () => apiPost("/auth/login", loginPayload, { timeoutMs: 60000 }),
      { onWaiting: () => showToast("The server is starting up. You will be signed in as soon as it is ready. Please keep this page open.", "info") }
    );

    // Check if MFA is required (200/202 responses with challenge tokens)
    const isMfa = Boolean(
      res?.data?.mfaRequired ||
      res?.data?.requiresMfa ||
      res?.data?.mfaChallengeToken ||
      res?.data?.mfaSetupToken ||
      res?.status === 202 ||
      (res?.data?.challengeId && !res?.data?.accessToken)
    );

    if (isMfa) {
      const mfaChallengeToken = res?.data?.mfaChallengeToken || res?.data?.mfaSetupToken || res?.data?.tempToken || res?.data?.token || "";
      const isSetup = Boolean(res?.data?.mfaSetupRequired || res?.data?.mfaSetupToken);
      mountAuthScreen("mfa", {
        organisationId,
        email,
        challengeId: res?.data?.challengeId || res?.data?.userId || "",
        tempToken: mfaChallengeToken,
        mfaChallengeToken,
        mfaSetupRequired: isSetup,
        rememberDevice: Boolean(rememberDevice || res?.data?.rememberDevice),
      });
      return { mfaRequired: true };
    }

    const accessToken = res?.data?.accessToken || res?.data?.token;
    if (accessToken) {
      setAccessToken(accessToken);
    }
    const user = res?.data?.user;
    const mustChangePassword = Boolean(res?.data?.mustChangePassword || user?.mustChangePassword);

    if (user) {
      if (mustChangePassword) {
        // If the user must change their password (e.g. first login with temp password),
        // force the password change screen before allowing access to the dashboard.
        setAccessToken(accessToken);
        mountAuthScreen("password_change", {
          organisationId,
          email,
          user,
          notice: "You must change your password before you can access the system.",
        });
        return { passwordChangeRequired: true, user };
      }
      handleAuthenticatedUserSession(user);
      return { success: true, user };
    }
    if (typeof window !== "undefined") {
      if (window.history && window.history.replaceState) {
        window.history.replaceState(null, "", "/#dashboard");
      } else {
        window.location.hash = "#dashboard";
      }
    }
    boot();
    return { success: true };
  } catch (err) {
    // Intercept MFA continuation responses (403 with MFA_REQUIRED / MFA_SETUP_REQUIRED)
    // MFA_REQUIRED is a continuation state, NOT an authentication failure or failed attempt.
    if (
      err?.code === "MFA_REQUIRED" ||
      err?.code === "MFA_SETUP_REQUIRED" ||
      err?.data?.mfaChallengeToken ||
      err?.data?.mfaSetupToken ||
      err?.data?.requiresMfa ||
      err?.data?.mfaRequired
    ) {
      const mfaChallengeToken = err?.data?.mfaChallengeToken || err?.data?.mfaSetupToken || err?.data?.tempToken || "";
      const isSetup = err?.code === "MFA_SETUP_REQUIRED" || Boolean(err?.data?.mfaSetupRequired);
      mountAuthScreen("mfa", {
        organisationId,
        email,
        challengeId: err?.data?.challengeId || err?.data?.userId || "",
        tempToken: mfaChallengeToken,
        mfaChallengeToken,
        mfaSetupRequired: isSetup,
        rememberDevice: Boolean(rememberDevice || err?.data?.rememberDevice),
      });
      return { mfaRequired: true };
    }

    throw err;
  }
}

function handleAuthenticatedUserSession(user) {
  abortActivePasskeyRequests();
  const { role, isPrimaryMaster } = resolveAuthenticatedRole(user);
  const landingRoute = (role === "staff") ? "staff-home" : "dashboard";

  let targetRoute = landingRoute;
  if (typeof window !== "undefined") {
    const searchParams = new URLSearchParams(window.location.search);
    const candidate = searchParams.get("returnTo") || searchParams.get("redirect") || searchParams.get("next");
    const safeTarget = getSafeInternalRedirect(candidate);
    if (safeTarget && isRouteAllowed(role, safeTarget, isPrimaryMaster)) {
      targetRoute = safeTarget;
    }
  }

  // Clear any residual dev/preview role overrides so the authenticated employee profile is strictly authoritative
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem("zamorin-dev-role");
      localStorage.setItem("zamorin_user", JSON.stringify(user));
    }
  } catch {}

  setSessionState(SessionState.AUTHENTICATED);

  setState({
    auth: { authenticated: true, user, loading: false },
    user,
    role,
    isPrimaryMaster,
    route: targetRoute,
  });

  if (typeof window !== "undefined") {
    if (window.history && window.history.replaceState) {
      // Transition browser out of /login into root single-page route
      window.history.replaceState(null, "", `/#${targetRoute}`);
    } else {
      window.location.hash = `#${targetRoute}`;
    }
  }

  renderShell();
  registerServiceWorker().catch(() => {});
}

function renderDevPreviewBanner() {
  document.getElementById("zamorin-dev-preview-banner")?.remove();
}

// =============================================================================
// LOADING SCREEN
// =============================================================================

function renderLoadingScreen() {
  const appEl =
    document.getElementById("app");

  if (!appEl) {
    return;
  }

  appEl.innerHTML = `
    <div
      style="
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        min-height: 100vh;
        font-family: sans-serif;
        background: #0b0f19;
        color: #f8fafc;
      "
    >
      <div
        style="
          width: 44px;
          height: 44px;
          border: 3px solid rgba(255,255,255,0.1);
          border-top-color: #d4a359;
          border-radius: 50%;
          animation: spin 0.8s linear infinite;
        "
      ></div>

      <p
        style="
          margin-top: 16px;
          color: #94a3b8;
          font-size: 14px;
          font-weight: 500;
        "
      >
        Loading Zamorin Café ERP...
      </p>

      <style>
        @keyframes spin {
          to {
            transform: rotate(360deg);
          }
        }
      </style>
    </div>
  `;
}

// =============================================================================
// STEP-UP AUTHENTICATION
// =============================================================================
//
// The historical development environment automatically approved step-up
// authentication.
//
// SECURITY REQUIREMENT:
// Never install that auto-approver on Vercel, staging, production,
// or another remote/public host.
//
// Production therefore retains apiClient.js's normal step-up behaviour.
// =============================================================================

if (isDirectDashboardAllowed()) {
  // Dev origins (localhost + *.sslip.io) bypass step-up at the backend level,
  // so this handler is a safety net only.
  setStepUpAuthenticationHandler(
    async () => {
      showToast("Step-up authentication bypassed on development origin.", "info");
    }
  );
} else {
  // Production: require real step-up (MFA code) before retrying the blocked request.
  setStepUpAuthenticationHandler(async () => {
    const status = await apiGet("/auth/mfa/status", { bypassCache: true });
    if (!status?.data?.mfaEnabled) {
      // Finishing setup also counts as the fresh check, so no second code is asked for.
      await openMfaSetup({
        intro: "This action is protected by an authenticator app, which you have not set up yet. You only need to do this once.",
      });
      return;
    }
    const { code } = await showStepUpModal();
    await apiPost("/auth/step-up", { code });
  });
}

// =============================================================================
// AUTHENTICATED SESSION BOOT
// =============================================================================

function applyAuthenticatedUser(
  user,
  requestedRoute = ""
) {
  abortActivePasskeyRequests();
  const {
    role,
    isPrimaryMaster,
  } = resolveAuthenticatedRole(user);

  const roleNavigation =
    NAVIGATION[role] ||
    NAVIGATION.staff;

  const defaultRoute =
    roleNavigation?.items?.[0]?.route ||
    (
      role === "staff"
        ? "staff-home"
        : role === "vendor"
          ? "vendor-orders"
          : "dashboard"
    );

  const initialRoute =
    requestedRoute &&
    isRouteAllowed(
      role,
      requestedRoute,
      isPrimaryMaster
    )
      ? requestedRoute
      : defaultRoute;

  setState({
    auth: {
      authenticated: true,
      loading: false,
      user,
      authentication: null,
      error: null,
    },

    user,
    isPrimaryMaster,
    role,
    route: initialRoute,
  });

  try {
    if (typeof localStorage !== "undefined" && user) {
      localStorage.setItem("zamorin_user", JSON.stringify(user));
    }
  } catch {}

  return {
    role,
    isPrimaryMaster,
    initialRoute,
  };
}

// =============================================================================
// STARTUP NOTICE
// =============================================================================

// The session check can wait a long time while a sleeping backend starts, and
// nothing is mounted until it settles. Say so instead of showing a blank page.
const STARTUP_NOTICE_DELAY_MS = 1500;

function showStartupNoticeWhenSlow() {
  let notice = null;
  let stopped = false;
  const timer = setTimeout(() => {
    const app = document.getElementById("app");
    if (!app || app.childElementCount > 0) return;
    notice = document.createElement("div");
    notice.setAttribute("role", "status");
    notice.style.cssText =
      "margin:auto;padding:24px;max-width:360px;text-align:center;font:16px/1.5 Inter,system-ui,sans-serif;color:var(--ink,#1f2937)";
    const title = document.createElement("strong");
    title.textContent = "Zamorin Cafe ERP is starting up";
    const detail = document.createElement("p");
    detail.textContent =
      "This can take a few minutes if the app has not been used for a while. Please keep this page open.";
    const signIn = document.createElement("button");
    signIn.type = "button";
    signIn.className = "z-btn z-btn-ghost";
    signIn.textContent = "Go to sign in";
    signIn.addEventListener("click", () => {
      stopped = true;
      signIn.disabled = true;
    });
    notice.append(title, detail, signIn);
    app.append(notice);
  }, STARTUP_NOTICE_DELAY_MS);

  return {
    stopped: () => stopped,
    clear: () => {
      clearTimeout(timer);
      notice?.remove();
    },
  };
}

// =============================================================================
// APPLICATION BOOT (FAST-PATH ZERO-LATENCY)
// =============================================================================

async function boot() {
  initLanguage();

  document.documentElement.setAttribute(
    "data-theme",
    state.settings.theme || "paper"
  );

  applyAppearance({ fontSize: state.settings.fontSize });
  startAutoPagination();
  startEmojiIcons();
  startRecordPickers();
startServerHeartbeat();
startNotConnected(); startPosPhase3(); installAlertShim();

  // Permanently ensure no dev preview banner exists
  document.getElementById("zamorin-dev-preview-banner")?.remove();

  const urlHash =
    typeof window !== "undefined" && window.location.hash
      ? window.location.hash.replace(/^#/, "")
      : "";

  const params =
    typeof window !== "undefined"
      ? new URLSearchParams(window.location.search)
      : null;

  // A guest who scanned the code on a table: open that table's menu, without signing in
  if (urlHash.startsWith("qr-order/")) {
    await mountGuestQrOrdering(document.getElementById("app"), urlHash.slice("qr-order/".length));
    return;
  }

  // Direct Café Access QR / Link / PIN Gateway Routing (P0-02, P0-02B, REC-03)
  const pathname = typeof window !== "undefined" ? window.location.pathname : "";
  const isCShortPath = pathname.startsWith("/c/") || urlHash.startsWith("c/");
  const isQrPath = isCShortPath || pathname.startsWith("/cafe-access/qr/") || urlHash.startsWith("cafe-access/qr/");
  const isLinkPath = pathname.startsWith("/cafe-access/link/") || urlHash.startsWith("cafe-access/link/");
  const isGatewayPath = pathname === "/cafe-gateway" || urlHash === "cafe-gateway";

  if (isQrPath || isLinkPath || isGatewayPath) {
    let token = null;
    if (pathname.startsWith("/c/")) token = pathname.slice("/c/".length);
    else if (urlHash.startsWith("c/")) token = urlHash.slice("c/".length);
    else if (pathname.startsWith("/cafe-access/qr/")) token = pathname.slice("/cafe-access/qr/".length);
    else if (urlHash.startsWith("cafe-access/qr/")) token = urlHash.slice("cafe-access/qr/".length);
    else if (pathname.startsWith("/cafe-access/link/")) token = pathname.slice("/cafe-access/link/".length);
    else if (urlHash.startsWith("cafe-access/link/")) token = urlHash.slice("cafe-access/link/".length);

    const method = isQrPath ? "QR" : isLinkPath ? "LINK" : null;

    mountPublicCafeGateway(document.getElementById("app"), { method, token });
    return;
  }

  // Direct Auth Screen Routing (0ms instant mount)
  // Handle /login2 alias -> redirect to canonical /login
  if (pathname === "/login2" || urlHash === "login2") {
    if (typeof window !== "undefined" && window.history && window.history.replaceState) {
      window.history.replaceState(null, "", "/login");
    }
  }

  // If already authenticated in memory, mount the app shell immediately
  if (state.auth?.authenticated && state.user) {
    if (pathname === "/login" || pathname === "/login2") {
      if (typeof window !== "undefined" && window.history && window.history.replaceState) {
        window.history.replaceState(null, "", `/#${state.route || "dashboard"}`);
      }
    }
    await Promise.all([loadCafesForSelector(), loadSavedPreferences()]);
    renderShell();
    registerServiceWorker().catch(() => {});
    return;
  }

  const isExplicitAppHash = Boolean(
    urlHash &&
    !["login", "login2", "forgot", "mfa", "register", "cafe-gateway"].includes(urlHash) &&
    !urlHash.startsWith("cafe-access/") &&
    !urlHash.startsWith("c/")
  );

  const isLoginRoute = !isExplicitAppHash && (
    urlHash === "login" ||
    urlHash === "login2" ||
    pathname === "/login" ||
    pathname === "/login2" ||
    params?.get("auth") === "login"
  );

  if (isLoginRoute) {
    mountAuthScreen("login");
    return;
  }
  if (urlHash === "forgot") {
    mountAuthScreen("forgot");
    return;
  }
  if (urlHash === "mfa") {
    mountAuthScreen("mfa");
    return;
  }

  // Local development explicit persona resolution (?role=vendor, ?role=staff, etc.)
  if (isDirectDashboardAllowed() && (params?.get("role") || params?.get("devRole"))) {
    const devKey = getRequestedDevRole();
    if (!devKey || !DEV_PREVIEW_USERS[devKey]) {
      clearAllAuthTokens();
      setState({
        auth: {
          authenticated: false,
          loading: false,
          user: null,
          authentication: null,
          error: "The Normal Master persona has been permanently retired.",
        },
        user: null,
        isPrimaryMaster: false,
      });
      mountAuthScreen("login");
      return;
    }
    const devUser = DEV_PREVIEW_USERS[devKey];
    const canonicalRole = devKey;
    const isPrimary = Boolean(devUser?.isPrimaryMaster);
    const roleNavigation = NAVIGATION[canonicalRole] || NAVIGATION.master;
    const defaultRoute = roleNavigation?.items?.[0]?.route || (canonicalRole === "staff" ? "staff-home" : canonicalRole === "vendor" ? "vendor-dashboard" : "dashboard");
    const initialRoute = urlHash ? (isRouteAllowed(canonicalRole, urlHash, isPrimary) ? urlHash : defaultRoute) : defaultRoute;

    setState({
      auth: {
        authenticated: true,
        loading: false,
        user: devUser,
        authentication: null,
        error: null,
      },
      user: devUser,
      isPrimaryMaster: isPrimary,
      role: canonicalRole,
      route: initialRoute,
      activeWorkspace: canonicalRole,
    });

    renderShell();
    registerServiceWorker().catch(() => {});
    return;
  }

  // Active Authenticated Session Check (Authoritative Backend Session Validation via HttpOnly Cookies & In-Memory Bearer)
  // A sleeping server is not a signed-out person: wait for it and ask again.
  const startupNotice = showStartupNoticeWhenSlow();
  try {
    const payload = await whenServerAnswers(() => apiGet("/auth/me"), { shouldStop: startupNotice.stopped });
    if (payload?.data?.user?.mustChangePassword) {
      const user = payload.data.user;
      mountAuthScreen("password_change", { organisationId: user.organisationId, email: user.email, user });
      return;
    }
    if (payload?.data?.user) {
      applyAuthenticatedUser(payload.data.user, urlHash);
      if (pathname === "/login" || pathname === "/login2") {
        if (typeof window !== "undefined" && window.history && window.history.replaceState) {
          window.history.replaceState(null, "", `/#${urlHash || state.route || "dashboard"}`);
        }
      }
      await Promise.all([loadCafesForSelector(), loadSavedPreferences()]);
      renderShell();
      registerServiceWorker().catch(() => {});
      return;
    }
  } catch (_err) {
    clearAllAuthTokens();
  } finally {
    startupNotice.clear();
  }

  // Local development / automated testing persona resolution (fallback via localStorage or URL query parameter)
  if (isDirectDashboardAllowed() && (localStorage.getItem("zamorin-dev-role") || new URLSearchParams(window.location.search).get("role") || new URLSearchParams(window.location.search).get("devRole"))) {
    const devKey = getRequestedDevRole();
    if (!devKey || !DEV_PREVIEW_USERS[devKey]) {
      clearAllAuthTokens();
      setState({
        auth: {
          authenticated: false,
          loading: false,
          user: null,
          authentication: null,
          error: "The Normal Master persona has been permanently retired.",
        },
        user: null,
        isPrimaryMaster: false,
      });
      mountAuthScreen("login");
      return;
    }
    const devUser = DEV_PREVIEW_USERS[devKey];
    const canonicalRole = devKey;
    const isPrimary = Boolean(devUser?.isPrimaryMaster);
    const roleNavigation = NAVIGATION[canonicalRole] || NAVIGATION.master;
    const defaultRoute = roleNavigation?.items?.[0]?.route || (canonicalRole === "staff" ? "staff-home" : "dashboard");
    const initialRoute = urlHash ? (isRouteAllowed(canonicalRole, urlHash, isPrimary) ? urlHash : defaultRoute) : defaultRoute;

    setState({
      auth: {
        authenticated: true,
        loading: false,
        user: devUser,
        authentication: null,
        error: null,
      },
      user: devUser,
      isPrimaryMaster: isPrimary,
      role: canonicalRole,
      route: initialRoute,
    });

    renderShell();
    registerServiceWorker().catch(() => {});
    return;
  }

  // Unauthenticated: Mount login screen immediately with ZERO latency!
  clearAllAuthTokens();
  setState({
    auth: {
      authenticated: false,
      loading: false,
      user: null,
      authentication: null,
      error: null,
    },
    user: null,
    isPrimaryMaster: false,
  });

  mountAuthScreen("login");
  registerServiceWorker().catch(() => {});
}

// =============================================================================
// HASH ROUTING
// =============================================================================

if (typeof window !== "undefined") {
  window.addEventListener("hashchange", () => {
    abortActivePasskeyRequests();
    const rawHash = window.location.hash.replace(/^#/, "");
    if (rawHash.startsWith("qr-order/")) {
      mountGuestQrOrdering(document.getElementById("app"), rawHash.slice("qr-order/".length));
    } else if (rawHash === "login" || rawHash === "login2") {
      if (rawHash === "login2" && typeof window !== "undefined" && window.history && window.history.replaceState) {
        window.history.replaceState(null, "", "/login");
      }
      mountAuthScreen("login");
    } else if (rawHash === "forgot") {
      mountAuthScreen("forgot");
    } else if (rawHash === "mfa") {
      mountAuthScreen("mfa");
    } else if (rawHash === "cafe-gateway" || rawHash.startsWith("cafe-access/") || rawHash.startsWith("c/")) {
      const isCShort = rawHash.startsWith("c/");
      const isQr = isCShort || rawHash.startsWith("cafe-access/qr/");
      const isLink = rawHash.startsWith("cafe-access/link/");
      const token = isCShort ? rawHash.slice("c/".length) : isQr ? rawHash.slice("cafe-access/qr/".length) : isLink ? rawHash.slice("cafe-access/link/".length) : null;
      const method = isQr ? "QR" : isLink ? "LINK" : null;
      mountPublicCafeGateway(document.getElementById("app"), { method, token });
    } else if (rawHash && state.route !== rawHash) {
      navigate(rawHash);
    }
  });
}

// =============================================================================
// APPLICATION START
// =============================================================================

// Session expiry automatic routing to canonical Login 2.0
if (typeof window !== "undefined") {
  addSessionExpirationListener(() => {
    clearAllAuthTokens();
    setState({
      auth: { authenticated: false, loading: false, user: null, authentication: null, error: null },
      user: null,
      isPrimaryMaster: false,
      route: "login",
    });
    mountAuthScreen("login", { notice: "Your session has expired. Please sign in again." });
  });
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
}

