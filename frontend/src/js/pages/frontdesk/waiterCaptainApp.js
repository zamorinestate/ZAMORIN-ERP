/**
 * MOBILE WAITER CAPTAIN WEB APP (F253–F259, A131)
 *
 * Lightweight mobile-first interface for floor waitstaff and captains on tablets/smartphones.
 * Supports tableside order taking, table occupancy visual matrix, modifier additions,
 * instant KOT kitchen dispatch, and tableside bill requests.
 */

import { apiGet, apiPost } from "../../apiClient.js";
import { showToast, confirmAction } from "../../components.js";
import { state } from "../../state.js";
import {
  esc, rupees, categoryLabel, flattenMenu, chooseItem, addToCart, changeQty, cartCount, cartPaisa, cartForServer, askPayment, pickCafe,
} from "./channelOrderKit.js";

let captainCafeId = "";
let selectedTable = null;
let captainCart = [];
let cachedTables = [];
let cachedCaptainMenu = [];
let activeCaptainCat = "ALL";

// ── Offline KOT Outbox (IndexedDB-backed PWA support) ────────────────────────
const OFFLINE_OUTBOX_KEY = "zamorin_captain_kot_outbox";

function readOutbox() {
  try {
    return JSON.parse(localStorage.getItem(OFFLINE_OUTBOX_KEY) || "[]");
  } catch { return []; }
}

function writeOutbox(items) {
  try {
    localStorage.setItem(OFFLINE_OUTBOX_KEY, JSON.stringify(items));
  } catch (_) {}
}

function queueOfflineKot(payload) {
  const outbox = readOutbox();
  outbox.push({ payload, queuedAt: new Date().toISOString(), id: `OFX-${Date.now()}` });
  writeOutbox(outbox);
}

async function flushOfflineOutbox() {
  const outbox = readOutbox();
  if (!outbox.length) return;
  const remaining = [];
  for (const item of outbox) {
    try {
      const { tableId, ...kot } = item.payload || {};
      if (!tableId) continue;
      await apiPost(`/channels/tables/${encodeURIComponent(tableId)}/kot`, kot);
    } catch (err) {
      // The server refused it (sold out, for example): retrying can never work, so tell the waiter
      if (err?.status >= 400 && err.status < 500 && ![401, 408, 429].includes(err.status)) {
        showToast(`A saved order was refused: ${err.message}`, "error");
      } else {
        remaining.push(item);
      }
    }
  }
  writeOutbox(remaining);
  if (remaining.length < outbox.length) {
    const synced = outbox.length - remaining.length;
    showToast(`${synced} saved order(s) checked with the server.`, "success");
  }
}

// Register online event to auto-flush when reconnected
if (typeof window !== "undefined") {
  window.addEventListener("online", flushOfflineOutbox);

  // Register PWA service worker if supported
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/captain-sw.js")
      .then((reg) => {
        // Request Background Sync registration when SW is ready
        if (reg.sync) {
          reg.sync.register("captain-kot-outbox-sync").catch(() => {});
        }
      })
      .catch(() => {});

    // Listen for SW-initiated flush messages (Background Sync wake-up)
    navigator.serviceWorker.addEventListener("message", (event) => {
      if (event.data && event.data.type === "CAPTAIN_FLUSH_KOT_OUTBOX") {
        flushOfflineOutbox();
      }
    });
  }
}

export function renderWaiterCaptainApp(subroute) {
  // Resolve cafe context for this captain session.
  // Priority: explicit URL subroute > current global cafe selection > user's
  // primary cafe > last-known captainCafeId > empty. Re-read state on every
  // render so switching cafes globally is honoured instead of sticking to a
  // stale module-level value.
  captainCafeId = subroute || state.selectedCafeId || state.user?.primaryCafeId || captainCafeId || "";

  return `
    <div class="captain-app-root" style="max-width:520px; margin:0 auto; min-height:100vh; background:#0F172A; color:#F8FAFC; font-family:-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; display:flex; flex-direction:column;">
      
      <!-- Top Captain Header -->
      <header style="background:#1E293B; border-bottom:1px solid rgba(255,255,255,0.08); padding:14px 18px; display:flex; justify-content:space-between; align-items:center; position:sticky; top:0; z-index:20;">
        <div style="display:flex; align-items:center; gap:10px;">
          <div style="background:#3B82F6; color:#FFFFFF; width:34px; height:34px; border-radius:8px; display:flex; align-items:center; justify-content:center; font-size:16px;">
            🧑‍🍳
          </div>
          <div>
            <div style="font-size:14px; font-weight:800; color:#FFFFFF;">Captain Floor Portal</div>
            <div style="font-size:11px; color:#94A3B8;"><span id="captain-cafe-name"></span></div>
          </div>
        </div>

        <button id="btn-captain-refresh" style="background:rgba(255,255,255,0.08); border:1px solid rgba(255,255,255,0.15); color:#E2E8F0; padding:6px 12px; border-radius:8px; font-size:11px; font-weight:700; cursor:pointer;">
          🔄 Sync Floor
        </button>
      </header>

      <!-- Active Table Selector Bar -->
      <div style="background:#131B2E; padding:12px 18px; border-bottom:1px solid rgba(255,255,255,0.06); display:flex; justify-content:space-between; align-items:center;">
        <div>
          <span style="font-size:11px; color:#94A3B8; text-transform:uppercase; letter-spacing:0.5px;">Active Table:</span>
          <strong id="captain-active-table-label" style="font-size:15px; color:#D4AF37; margin-left:6px;">
            ${selectedTable ? `Table ${selectedTable.tableNumber}` : 'None Selected'}
          </strong>
        </div>
        <button id="btn-switch-table" style="background:#3B82F6; color:#FFFFFF; border:none; padding:6px 14px; border-radius:8px; font-size:12px; font-weight:700; cursor:pointer;">
          Select Table
        </button>
      </div>

      <!-- Main Ordering Area (Visible when Table is Selected) -->
      <div id="captain-ordering-view" style="display:${selectedTable ? 'flex' : 'none'}; flex-direction:column; flex:1;">
        
        <!-- Category Filter Strip -->
        <div id="captain-categories" style="display:flex; gap:6px; overflow-x:auto; padding:10px 16px; background:#1E293B; border-bottom:1px solid rgba(255,255,255,0.06);"></div>

        <!-- Search Bar -->
        <div style="padding:10px 16px; background:#0F172A;">
          <input type="text" id="captain-search-input" placeholder="Quick search item name..." style="width:100%; box-sizing:border-box; background:#1E293B; border:1px solid rgba(255,255,255,0.1); border-radius:8px; padding:8px 12px; color:#FFFFFF; font-size:12px;" />
        </div>

        <!-- Menu Grid -->
        <div id="captain-menu-list" style="flex:1; padding:12px 16px; display:flex; flex-direction:column; gap:8px; overflow-y:auto;">
          <!-- Items inserted here -->
        </div>

        <!-- Sticky Captain Cart Bar -->
        <div style="background:#1E293B; border-top:1px solid rgba(255,255,255,0.1); padding:12px 16px; position:sticky; bottom:0; z-index:30; display:flex; justify-content:space-between; align-items:center;">
          <div>
            <div id="captain-cart-count" style="font-size:11px; color:#94A3B8;">To send (${cartCount(captainCart)} items)</div>
            <div style="font-size:16px; font-weight:800; color:#FFFFFF;" id="captain-cart-val">₹0</div>
          </div>
          <div style="display:flex; gap:8px;">
            <button id="btn-captain-request-bill" style="background:rgba(255,255,255,0.08); border:1px solid rgba(255,255,255,0.2); color:#E2E8F0; padding:8px 14px; border-radius:8px; font-size:12px; font-weight:700; cursor:pointer;">
              Bill table
            </button>
            <button id="btn-captain-close-session" style="background:rgba(239,68,68,0.2); border:1px solid rgba(239,68,68,0.4); color:#FCA5A5; padding:8px 14px; border-radius:8px; font-size:12px; font-weight:700; cursor:pointer;">
              Free table
            </button>
            <button id="btn-captain-fire-kot" style="background:#10B981; color:#FFFFFF; border:none; padding:8px 16px; border-radius:8px; font-size:12px; font-weight:800; cursor:pointer;">
              Send to kitchen
            </button>
          </div>
        </div>
      </div>

      <!-- Floor Table Selector Modal -->
      <div id="captain-tables-modal" style="display:${selectedTable ? 'none' : 'flex'}; position:fixed; inset:0; background:rgba(0,0,0,0.8); z-index:50; flex-direction:column; padding:20px; box-sizing:border-box;">
        <div style="background:#1E293B; border-radius:16px; border:1px solid rgba(255,255,255,0.1); padding:20px; display:flex; flex-direction:column; max-height:85vh;">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px;">
            <div style="font-size:16px; font-weight:800; color:#FFFFFF;">Select Dining Table</div>
            <span id="captain-cafe-picker" style="color:#FFFFFF;"></span>
            ${selectedTable ? `
              <button id="btn-close-table-modal" style="background:none; border:none; color:#94A3B8; font-size:20px; cursor:pointer;">✕</button>
            ` : ''}
          </div>
          
          <div id="captain-tables-grid" style="display:grid; grid-template-columns:repeat(3, 1fr); gap:12px; overflow-y:auto; flex:1; padding-bottom:10px;">
            <!-- Tables inserted here -->
          </div>
        </div>
      </div>

    </div>
  `;
}

export async function wireWaiterCaptainApp(root, subroute) {
  const open = async (cafe) => {
    captainCafeId = cafe?.cafeId || "";
    const name = root.querySelector("#captain-cafe-name");
    if (name) name.textContent = cafe?.displayName || cafe?.name || "";
    await loadFloorTables(root);
    await loadCaptainMenu(root);
  };
  try {
    await open(await pickCafe(root.querySelector("#captain-cafe-picker"), captainCafeId, (cafe) => {
      selectedTable = null;
      captainCart = [];
      updateCaptainCartFooter(root);
      open(cafe);
    }));
  } catch (err) {
    showToast(err.message || "The cafés could not be loaded.", "error");
  }


  // Switch table button
  root.querySelector("#btn-switch-table")?.addEventListener("click", () => {
    const modal = root.querySelector("#captain-tables-modal");
    if (modal) modal.style.display = "flex";
  });
  root.querySelector("#btn-close-table-modal")?.addEventListener("click", () => {
    const modal = root.querySelector("#captain-tables-modal");
    if (modal) modal.style.display = "none";
  });

  root.querySelector("#captain-categories")?.addEventListener("click", (event) => {
    const btn = event.target.closest("[data-cat]");
    if (!btn) return;
    activeCaptainCat = btn.dataset.cat;
    renderCaptainCategories(root);
    renderCaptainMenuItems(root);
  });
  root.querySelector("#captain-menu-list")?.addEventListener("click", async (event) => {
    const btn = event.target.closest("[data-cap-act]");
    if (!btn) return;
    if (btn.dataset.capAct === "add") {
      const line = await chooseItem(cachedCaptainMenu.find((item) => item.menuItemId === btn.dataset.id));
      if (line) addToCart(captainCart, line);
    } else {
      changeQty(captainCart, btn.dataset.id, Number(btn.dataset.by));
    }
    updateCaptainCartFooter(root);
    renderCaptainMenuItems(root);
  });

  // Search input
  root.querySelector("#captain-search-input")?.addEventListener("input", (e) => {
    renderCaptainMenuItems(root);
  });

  // Close Table Session (without billing) - releases table back to AVAILABLE
  root.querySelector("#btn-captain-close-session")?.addEventListener("click", async () => {
    if (!selectedTable) {
      showToast("Please select a table first.", "warning");
      return;
    }

    try {
      await apiPost("/channels/tables/session/close-only", {
        tableId: selectedTable.tableId,
        cafeId: captainCafeId,
      });
      showToast(`✅ Table ${selectedTable.tableNumber} session closed.`, "success");
      selectedTable = null;
      captainCart = [];
      updateCaptainCartFooter(root);
      renderCaptainMenuItems(root);
      updateCaptainTableSelectionUI(root);
      await loadFloorTables(root);
    } catch (err) {
      showToast(err.message || "Failed to close table session.", "error");
    }
  });

  // Fire KOT with Offline Outbox Auto-Sync (PWA Enabler)
  root.querySelector("#btn-captain-fire-kot")?.addEventListener("click", async () => {
    if (!selectedTable) {
      showToast("Please select a table first.", "warning");
      return;
    }
    if (!captainCart.length) {
      showToast("Choose at least one item first.", "warning");
      return;
    }

    // If browser is offline, queue immediately
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      const offlinePayload = {
        tableId: selectedTable.tableId,
        cafeId: captainCafeId,
        lineItems: cartForServer(captainCart),
      };
      queueOfflineKot(offlinePayload);
      showToast(`📡 Offline: KOT queued for Table ${selectedTable.tableNumber}. Will sync upon reconnect!`, "warning");
      captainCart = [];
      updateCaptainCartFooter(root);
      renderCaptainMenuItems(root);
      return;
    }

    try {
      const res = await apiPost(`/channels/tables/${selectedTable.tableId}/kot`, {
        cafeId: captainCafeId,
        lineItems: cartForServer(captainCart),
      });
      showToast(`Sent to the kitchen for table ${selectedTable.tableNumber}!`, "success");
      captainCart = [];
      updateCaptainCartFooter(root);
      renderCaptainMenuItems(root);
      loadFloorTables(root);
    } catch (err) {
      // The server answered and refused the order: do not queue it, keep the cart.
      if (err && err.status) {
        showToast(err.message || "The KOT was rejected by the server. Nothing was sent.", "error");
        return;
      }
      // Network failure fallback -> queue to offline outbox
      queueOfflineKot({
        tableId: selectedTable.tableId,
        cafeId: captainCafeId,
        lineItems: cartForServer(captainCart),
      });
      showToast(`📡 Network error: KOT saved to offline outbox. Will auto-sync when online!`, "warning");
      captainCart = [];
      updateCaptainCartFooter(root);
      renderCaptainMenuItems(root);
    }
  });

  // Bill Table - close session with billing.
  // The bill total is computed server-side from the session's accumulated
  // rounds (not the transient cart, which is empty after a KOT fire).
  root.querySelector("#btn-captain-request-bill")?.addEventListener("click", async () => {
    if (!selectedTable) return;
    if (captainCart.length) {
      showToast("Some items are not sent to the kitchen yet. Send or remove them first.", "warning");
      return;
    }
    await loadFloorTables(root);
    const owed = cachedTables.find((t) => t.tableId === selectedTable.tableId)?.activeSession?.cumulativeTotalPaisa || 0;
    if (!owed) {
      showToast("Nothing has been ordered at this table yet.", "warning");
      return;
    }
    const payment = await askPayment({ title: `Bill table ${esc(selectedTable.tableNumber)}`, amountPaisa: owed });
    if (!payment) return;
    try {
      const res = await apiPost("/channels/tables/session/close", {
        cafeId: captainCafeId,
        tableId: selectedTable.tableId,
        ...payment,
      });
      showToast(`Table ${selectedTable.tableNumber} paid. Bill ${res?.data?.bill?.invoiceNumber || res?.data?.bill?.billId}, ${rupees(res?.data?.bill?.totalPaisa)}.`, "success");
      selectedTable = null;
      captainCart = [];
      updateCaptainCartFooter(root);
      renderCaptainMenuItems(root);
      updateCaptainTableSelectionUI(root);
      await loadFloorTables(root);
    } catch (err) {
      showToast(err.message || "Failed to settle bill.", "error");
    }
  });

  // Refresh floor
  root.querySelector("#btn-captain-refresh")?.addEventListener("click", () => {
    loadFloorTables(root);
    showToast("Floor synced.", "info");
  });
}

async function loadFloorTables(root) {
  try {
    const res = await apiGet(`/channels/tables?cafeId=${captainCafeId}`, { bypassCache: true });
    cachedTables = res.data?.tables || res.data || [];
  } catch (e) {
    cachedTables = [];
    showToast("Tables could not be loaded. Tap Refresh to retry.", "error");
  }

  const grid = root.querySelector("#captain-tables-grid");
  if (!grid) return;

  if (!cachedTables.length) {
    grid.innerHTML = `<p style="grid-column:1/-1; color:#CBD5E1; margin:0;">No tables yet. Add them under Channels, Dining Tables.</p>`;
    return;
  }
  grid.innerHTML = cachedTables.map((t) => {
    const isOccupied = t.status === "OCCUPIED";
    return `
      <div class="captain-table-card" z-data-table="${t.tableId}" data-num="${t.tableNumber}" data-session-id="${t.activeSessionId || ''}" style="
        background:${isOccupied ? '#1E293B' : '#064E3B'};
        border:1.5px solid ${isOccupied ? '#F59E0B' : '#10B981'};
        border-radius:12px; padding:14px 8px; text-align:center; cursor:pointer;
      ">
        <div style="font-size:18px; font-weight:800; color:#FFFFFF;">${esc(t.tableNumber)}</div>
        <div style="font-size:10.5px; color:${isOccupied ? '#FBBF24' : '#34D399'}; font-weight:700; margin-top:4px;">
          ${isOccupied ? '🔴 Seated' : '🟢 Vacant'}
        </div>
        <div style="font-size:10px; color:#94A3B8; margin-top:2px;">${t.seatingCapacity} seats</div>
        ${t.activeSession?.cumulativeTotalPaisa ? `<div style="font-size:12px; font-weight:700; color:#FBBF24;">${rupees(t.activeSession.cumulativeTotalPaisa)}</div>` : ""}
      </div>
    `;
  }).join("");

  grid.querySelectorAll(".captain-table-card").forEach((card) => {
    card.addEventListener("click", () => {
      const tableId = card.getAttribute("z-data-table");
      const tableNumber = card.getAttribute("data-num");
      const sessionId = card.getAttribute("data-session-id") || undefined;
      selectedTable = { tableId, tableNumber, sessionId };
      updateCaptainTableSelectionUI(root);
      renderCaptainMenuItems(root);
    });
  });
}

function updateCaptainTableSelectionUI(root) {
  const orderingView = root.querySelector("#captain-ordering-view");
  const tablesModal = root.querySelector("#captain-tables-modal");
  const tableLabel = root.querySelector("#captain-active-table-label");

  if (selectedTable) {
    // Show ordering view, hide table picker
    if (orderingView) orderingView.style.display = "flex";
    if (tablesModal) tablesModal.style.display = "none";
    if (tableLabel) tableLabel.textContent = `Table ${selectedTable.tableNumber}`;
  } else {
    // Hide ordering view, show table picker
    if (orderingView) orderingView.style.display = "none";
    if (tablesModal) tablesModal.style.display = "flex";
    if (tableLabel) tableLabel.textContent = "None Selected";
  }
}

async function loadCaptainMenu(root) {
  try {
    const res = await apiGet(`/channels/menu?mode=DINE_IN&cafeId=${encodeURIComponent(captainCafeId)}`, { bypassCache: true });
    cachedCaptainMenu = flattenMenu(res.data.categories);
  } catch (e) {
    cachedCaptainMenu = [];
    showToast("The menu could not be loaded. Tap Sync Floor to retry.", "error");
  }
  renderCaptainCategories(root);
  renderCaptainMenuItems(root);
}

function renderCaptainCategories(root) {
  const strip = root.querySelector("#captain-categories");
  if (!strip) return;
  strip.innerHTML = ["ALL", ...new Set(cachedCaptainMenu.map((item) => item.category))].map((cat) => `
    <button type="button" data-cat="${esc(cat)}" aria-pressed="${activeCaptainCat === cat}" style="
      background:${activeCaptainCat === cat ? "#3B82F6" : "rgba(255,255,255,0.06)"}; color:#FFFFFF;
      border:none; padding:9px 14px; border-radius:16px; font-size:13px; font-weight:700; white-space:nowrap; cursor:pointer;">${cat === "ALL" ? "All" : esc(categoryLabel(cat))}</button>`).join("");
}

function renderCaptainMenuItems(root) {
  const list = root.querySelector("#captain-menu-list");
  if (!list) return;
  const term = (root.querySelector("#captain-search-input")?.value || "").trim().toLowerCase();
  const items = cachedCaptainMenu.filter((item) =>
    (activeCaptainCat === "ALL" || item.category === activeCaptainCat) && item.name.toLowerCase().includes(term));
  const button = (act, id, label, text, by = "") => `<button type="button" data-cap-act="${act}" data-id="${esc(id)}" data-by="${by}" aria-label="${esc(label)}"
    style="min-width:44px; min-height:44px; background:#3B82F6; color:#FFFFFF; border:none; border-radius:8px; font-size:14px; font-weight:800; cursor:pointer;">${text}</button>`;

  list.innerHTML = items.map((item) => {
    const lines = captainCart.filter((line) => line.menuItemId === item.menuItemId);
    return `
      <div style="background:#1E293B; border:1px solid rgba(255,255,255,0.06); border-radius:10px; padding:10px 14px;">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:12px;">
          <div>
            <div style="font-weight:700; color:#FFFFFF; font-size:14px;">${esc(item.name)}</div>
            <div style="font-size:13px; color:#D4AF37;">${item.isSoldOut ? "Sold out" : rupees(item.pricePaisa)}</div>
          </div>
          ${item.isSoldOut ? "" : button("add", item.menuItemId, `Add ${item.name}`, "Add")}
        </div>
        ${lines.map((line) => `<div style="display:flex; align-items:center; gap:10px; margin-top:8px; color:#E2E8F0; font-size:13px;">
          <span style="flex:1;">${esc(line.detail || "In this order")}</span>
          ${button("qty", line.key, `One less ${line.name}`, "−", -1)}<strong>${line.qty}</strong>${button("qty", line.key, `One more ${line.name}`, "+", 1)}
        </div>`).join("")}
      </div>`;
  }).join("") || `<p style="color:#CBD5E1;">${cachedCaptainMenu.length ? "No item matches." : "This café has no menu items yet."}</p>`;
}

function updateCaptainCartFooter(root) {
  const totalEl = root.querySelector("#captain-cart-val");
  if (totalEl) totalEl.textContent = rupees(cartPaisa(captainCart));
  const countEl = root.querySelector("#captain-cart-count");
  if (countEl) countEl.textContent = `To send (${cartCount(captainCart)} items)`;
}
