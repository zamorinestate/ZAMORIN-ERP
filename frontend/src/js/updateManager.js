'use strict';

import {
  ROLES,
} from './navigation.js';

import {
  pushNotification,
} from './notifications.js';

import {
  enqueuePopup,
} from './popup.js';

import {
  state,
} from './state.js';

import {
  APP_VERSION,
} from './version.js';

let registration = null;
let updateAvailable = false;
let updatePopupHandled = false;
let reloadPending = false;
let updateCheckTimer = null;

const MANAGEMENT_ROLES = [
  ROLES.MASTER,
  ROLES.OWNER,
  ROLES.CAFE_ADMIN,
];

function currentRole() {
  return state.role || state.auth?.user?.role || null;
}

const UPDATE_CHECK_INTERVAL_MS =
  30 * 60 * 1000;

export function getCurrentVersion() {
  return APP_VERSION;
}

export function isUpdateAvailable() {
  return updateAvailable;
}

function dispatchUpdateEvent() {
  window.dispatchEvent(
    new CustomEvent(
      'zamorin-update-available',
      {
        detail: {
          version: APP_VERSION,
        },
      }
    )
  );
}

function publishUpdateNotifications() {
  if (updatePopupHandled) {
    return;
  }

  const role = currentRole();

  // Before the user's role is known (login / public pages) there is no correct
  // audience for the popup. Leave the flag unset so the authenticated boot can
  // publish it once instead of showing both role variants at once.
  if (!role) {
    return;
  }

  updatePopupHandled = true;

  const isManagement = MANAGEMENT_ROLES.includes(role);
  const isStaff = role === ROLES.STAFF;

  if (!isManagement && !isStaff) {
    // Vendor / unknown windows never saw this update prompt.
    return;
  }

  const notification =
    pushNotification({
      category: 'System',
      severity: 'info',
      title:
        'A new Zamorin version is ready',
      message:
        'Open Settings when convenient to apply the update.',
      recipientRoles: isManagement
        ? MANAGEMENT_ROLES
        : [ROLES.STAFF],
      actionRequired: false,
      popupEligible: true,
      deepLink: isManagement
        ? 'settings'
        : 'staff-settings',
    });

  // Exactly one record and one popup per user, scoped to their role.
  if (notification) {
    enqueuePopup(notification);
  }
}

function markUpdateAvailable() {
  if (!updateAvailable) {
    updateAvailable = true;
    dispatchUpdateEvent();
  }

  // Re-attempt on every call: the first boot may run before the role is known.
  publishUpdateNotifications();
}

function observeInstallingWorker(
  installingWorker
) {
  if (!installingWorker) {
    return;
  }

  installingWorker.addEventListener(
    'statechange',
    () => {
      if (
        installingWorker.state ===
          'installed' &&
        navigator.serviceWorker.controller
      ) {
        markUpdateAvailable();
      }
    }
  );
}

function beginPeriodicUpdateChecks() {
  if (updateCheckTimer) {
    window.clearInterval(
      updateCheckTimer
    );
  }

  updateCheckTimer =
    window.setInterval(() => {
      registration
        ?.update()
        .catch(() => {});
    }, UPDATE_CHECK_INTERVAL_MS);
}

export async function registerServiceWorker() {
  if (
    typeof navigator === 'undefined' ||
    !('serviceWorker' in navigator)
  ) {
    return {
      supported: false,
      registered: false,
    };
  }

  if (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') {
    try {
      const registrations = await navigator.serviceWorker.getRegistrations();
      for (const reg of registrations) {
        await reg.unregister();
      }
      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(keys.map((k) => caches.delete(k)));
      }
    } catch {}
    return { supported: true, registered: false };
  }

  try {
    registration =
      await navigator.serviceWorker.register(
        './sw.js',
        {
          scope: './',
          updateViaCache: 'none',
        }
      );

    if (registration.waiting) {
      markUpdateAvailable();
    }

    registration.addEventListener(
      'updatefound',
      () => {
        observeInstallingWorker(
          registration.installing
        );
      }
    );

    // NOTE: Do NOT auto-reload on controllerchange.
    // The service worker's clients.claim() already takes control of the page.
    // Reloading here creates an infinite loop when index.html also unregisters
    // all service workers on every load. The new SW takes effect on the next
    // page navigation naturally.
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      // Intentionally no-op: let the next navigation pick up the new worker.
    });

    registration
      .update()
      .catch(() => {});

    beginPeriodicUpdateChecks();

    return {
      supported: true,
      registered: true,
    };
  } catch {
    return {
      supported: true,
      registered: false,
    };
  }
}

export async function checkForUpdates() {
  if (!registration) {
    return {
      checked: false,
      updateAvailable,
    };
  }

  try {
    await registration.update();

    if (registration.waiting) {
      markUpdateAvailable();
    }

    return {
      checked: true,
      updateAvailable,
    };
  } catch {
    return {
      checked: false,
      updateAvailable,
    };
  }
}

export function applyUpdate() {
  if (
    registration?.waiting
  ) {
    registration.waiting.postMessage(
      'SKIP_WAITING'
    );

    return {
      applied: true,
      reloading: true,
    };
  }

  window.location.reload(); // SW update fallback: no waiting worker, force fresh fetch from network

  return {
    applied: false,
    reloading: true,
  };
}

export async function clearPublicAppCaches() {
  if (
    typeof navigator !== 'undefined' &&
    navigator.serviceWorker?.controller
  ) {
    navigator.serviceWorker.controller
      .postMessage(
        'CLEAR_PUBLIC_APP_CACHE'
      );
  }

  if (
    typeof caches === 'undefined'
  ) {
    return false;
  }

  const cacheNames =
    await caches.keys();

  const zamorinCacheNames =
    cacheNames.filter(
      (name) =>
        name.startsWith(
          'zamorin-public-shell-'
        )
    );

  await Promise.all(
    zamorinCacheNames.map(
      (name) =>
        caches.delete(name)
    )
  );

  return true;
}