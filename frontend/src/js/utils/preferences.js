// Choices saved under Settings (clock, accessibility, alerts) follow the person to
// any device, so they are read from the server at sign-in.

import { apiGet } from "../apiClient.js";
import { setSettings, state, subscribe } from "../state.js";

const ACCESSIBILITY_KEYS = ["highContrast", "enhancedFocus", "reducedMotion", "increasedSpacing", "underlineLinks"];
let applied = null;

/** Turns each accessibility choice into a class on the page, which app.css styles. */
function applyAccessibility(choices = {}) {
  if (choices === applied) return;
  applied = choices;
  for (const key of ACCESSIBILITY_KEYS) {
    const name = `a11y-${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
    document.documentElement.classList.toggle(name, choices[key] === true);
  }
}

subscribe(() => applyAccessibility(state.settings?.accessibility));

export async function loadSavedPreferences() {
  try {
    const saved = (await apiGet("/settings/preferences", { bypassCache: true }))?.data;
    if (!saved) return;
    const notifications = Object.fromEntries((saved.notifications || []).map((n) => [`${n.category}:${n.channel}`, n.enabled]));
    setSettings({
      timeFormat: saved.timeFormat || "12h",
      accessibility: saved.accessibility || {},
      notifications: { ...state.settings.notifications, ...notifications },
    });
  } catch {
    // Settings are a convenience. Signing in must never wait for or fail on them.
  }
}
