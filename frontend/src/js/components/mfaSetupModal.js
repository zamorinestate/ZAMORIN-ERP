// =============================================================================
// COMPONENT: Authenticator app setup and recovery codes
//
// - openMfaSetup():          QR code, first code check, recovery codes
// - openRecoveryCodes():     replaces the recovery codes (password + code)
//
// The dialog is attached to <body>, so it also works on the sign-in screen and on
// top of another open dialog. It resolves with the result, or rejects on cancel.
// =============================================================================

import { apiGet, apiPost } from "../apiClient.js";
import { generateQrSvg } from "../utils/qrCodeGen.js";

const escapeHtml = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const messageOf = (err) => err?.userMessage || err?.message || "Something went wrong. Please try again.";

const FIELD_STYLE =
  "width:100%; box-sizing:border-box; min-height:44px; padding:10px 12px; border:1px solid var(--line); border-radius:8px; background:var(--surface); color:var(--ink); font-size:15px;";

const field = (id, label, attributes) => `
  <label for="${id}" style="display:block; font-size:13px; font-weight:600; margin:14px 0 6px;">${label}</label>
  <input id="${id}" ${attributes} required style="${FIELD_STYLE}" />`;

const CODE_ATTRIBUTES = 'type="text" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="one-time-code" placeholder="6-digit code"';
const PASSWORD_ATTRIBUTES = 'type="password" autocomplete="current-password"';

function createDialog() {
  const opener = document.activeElement;
  const overlay = document.createElement("div");
  overlay.className = "modal-backdrop open";
  overlay.id = "mfa-setup-overlay";
  overlay.style.zIndex = "10050";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-labelledby", "mfa-setup-title");
  document.body.appendChild(overlay);

  // Keep typing and Escape inside this dialog when another dialog is underneath.
  const keepFocus = (event) => {
    if (!overlay.contains(event.target)) {
      event.stopPropagation();
      overlay.querySelector("input, button")?.focus();
    }
  };
  document.addEventListener("focusin", keepFocus, true);

  return {
    overlay,
    close() {
      document.removeEventListener("focusin", keepFocus, true);
      overlay.remove();
      if (opener?.isConnected) opener.focus?.();
    },
  };
}

/** Shows one form step and resolves with onSubmit's result once it succeeds. */
function showStep(overlay, { title, body, submitLabel, cancellable = true, onSubmit }) {
  return new Promise((resolve, reject) => {
    overlay.innerHTML = `
      <div class="modal-window modal" role="document" style="max-width:460px;">
        <div class="modal-header"><h3 class="modal-title" id="mfa-setup-title">${title}</h3></div>
        <form id="mfa-setup-form" style="display:contents;">
          <div class="modal-content" style="font-size:14px; line-height:1.5; overflow-y:auto;">
            ${body}
            <p id="mfa-setup-error" role="alert" hidden style="margin:12px 0 0; color:var(--err); font-weight:600;"></p>
          </div>
          <div class="modal-footer">
            ${cancellable ? '<button class="z-btn z-btn-ghost" type="button" id="mfa-setup-cancel">Cancel</button>' : ""}
            <button class="z-btn z-btn-primary" type="submit" id="mfa-setup-submit">${submitLabel}</button>
          </div>
        </form>
      </div>`;

    const form = overlay.querySelector("#mfa-setup-form");
    const errorEl = overlay.querySelector("#mfa-setup-error");
    const submitBtn = overlay.querySelector("#mfa-setup-submit");

    const cancel = () => {
      const error = new Error("Authenticator setup was cancelled.");
      error.code = "MFA_SETUP_CANCELLED";
      reject(error);
    };
    overlay.querySelector("#mfa-setup-cancel")?.addEventListener("click", cancel);
    overlay.onkeydown = (event) => {
      event.stopPropagation();
      if (event.key === "Escape" && cancellable) cancel();
    };

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      errorEl.hidden = true;
      submitBtn.disabled = true;
      submitBtn.textContent = "Please wait...";
      try {
        resolve(await onSubmit(form));
      } catch (err) {
        errorEl.textContent = messageOf(err);
        errorEl.hidden = false;
        submitBtn.disabled = false;
        submitBtn.textContent = submitLabel;
      }
    });

    setTimeout(() => (form.querySelector("input") || submitBtn).focus(), 30);
  });
}

const valueOf = (form, id) => form.querySelector(`#${id}`)?.value?.trim() || "";

function showCodesStep(overlay, codes) {
  return showStep(overlay, {
    title: "Save your recovery codes",
    submitLabel: "I have saved these codes",
    cancellable: false,
    body: `
      <p style="margin:0 0 12px;">If you lose your phone, use one of these codes to set up a new authenticator. Each code works once. They are shown only now, so print them or write them down and keep them somewhere safe.</p>
      <div id="mfa-recovery-codes" style="background:var(--surface-2); border-radius:8px; padding:12px 14px; font-family:var(--font-mono, monospace); font-size:12px; line-height:1.9; overflow-wrap:anywhere;">
        ${codes.map((code) => `<div>${escapeHtml(code)}</div>`).join("")}
      </div>`,
    onSubmit: async () => true,
  });
}

/**
 * Guides the user through connecting an authenticator app.
 *
 * @param {object}   options
 * @param {string}  [options.intro]    Why setup is needed, shown first.
 * @param {Function} [options.start]   Sign-in flow only: returns { otpauthUri, manualEntrySecret }.
 * @param {Function} [options.confirm] Sign-in flow only: receives the code.
 * @returns {Promise<object>} the confirm response
 */
export async function openMfaSetup({ intro = "", start = null, confirm = null } = {}) {
  const { overlay, close } = createDialog();
  try {
    let setup;
    if (start) {
      setup = await start();
    } else {
      const status = await apiGet("/auth/mfa/status", { bypassCache: true });
      const replacing = Boolean(status?.data?.mfaEnabled);
      setup = await showStep(overlay, {
        title: replacing ? "Change your authenticator app" : "Set up your authenticator app",
        submitLabel: "Continue",
        body: `
          ${intro ? `<p style="margin:0 0 10px;">${escapeHtml(intro)}</p>` : ""}
          <p style="margin:0;">You need an authenticator app on your phone, such as Google Authenticator or Microsoft Authenticator. First, confirm that it is you.</p>
          ${field("mfa-setup-password", "Your current password", PASSWORD_ATTRIBUTES)}
          ${replacing ? field("mfa-setup-current", "Code from your current app, or a recovery code", 'type="text" autocomplete="off"') : ""}`,
        onSubmit: async (form) => {
          const res = await apiPost("/auth/mfa/enroll/start", {
            password: form.querySelector("#mfa-setup-password").value,
            currentCode: valueOf(form, "mfa-setup-current"),
          });
          return res?.data;
        },
      });
    }

    const result = await showStep(overlay, {
      title: "Scan this code",
      submitLabel: "Confirm",
      body: `
        <p style="margin:0 0 12px;">In your authenticator app, add an account and scan this code.</p>
        <div id="mfa-setup-qr" style="text-align:center;">${generateQrSvg(setup.otpauthUri, { size: 216, includeLogo: false })}</div>
        <p style="margin:12px 0 0; font-size:13px; color:var(--mute);">Cannot scan it? Type this key into the app instead:<br>
          <code id="mfa-setup-secret" style="font-family:var(--font-mono, monospace); color:var(--ink); overflow-wrap:anywhere;">${escapeHtml(setup.manualEntrySecret.match(/.{1,4}/g).join(" "))}</code></p>
        ${field("mfa-setup-code", "Code shown in the app", CODE_ATTRIBUTES)}`,
      onSubmit: async (form) => {
        const code = valueOf(form, "mfa-setup-code");
        return confirm ? confirm(code) : apiPost("/auth/mfa/enroll/confirm", { code });
      },
    });

    await showCodesStep(overlay, result?.data?.recoveryCodes || []);
    return result;
  } finally {
    close();
  }
}

/** Replaces the recovery codes and shows the new ones once. */
export async function openRecoveryCodes() {
  const status = await apiGet("/auth/mfa/status", { bypassCache: true });
  if (!status?.data?.mfaEnabled) {
    return openMfaSetup({
      intro: "Recovery codes come with an authenticator app, which is not set up yet.",
    });
  }

  const { overlay, close } = createDialog();
  try {
    const codes = await showStep(overlay, {
      title: "Get new recovery codes",
      submitLabel: "Get new codes",
      body: `
        <p style="margin:0;">You have ${Number(status.data.recoveryCodesRemaining) || 0} unused recovery codes. For safety, saved codes cannot be shown again. You can get a new set, and the old codes then stop working.</p>
        ${field("mfa-setup-password", "Your current password", PASSWORD_ATTRIBUTES)}
        ${field("mfa-setup-code", "Code shown in your authenticator app", CODE_ATTRIBUTES)}`,
      onSubmit: async (form) => {
        const res = await apiPost("/auth/mfa/recovery-codes/regenerate", {
          password: form.querySelector("#mfa-setup-password").value,
          code: valueOf(form, "mfa-setup-code"),
        });
        return res?.data?.recoveryCodes || [];
      },
    });
    await showCodesStep(overlay, codes);
    return codes;
  } finally {
    close();
  }
}
