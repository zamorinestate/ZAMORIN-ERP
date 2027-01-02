import { askText } from "../../utils/dialogs.js";
// =============================================================================
// PAGE: POS & Billing Terminal — Canonical Zamorin Point of Sale (SCR-019 / ADM-SCR-002)
//
// Shared canonical POS engine supporting:
//   - Primary Master (Full org scope, void authority)
//   - Cafe Operations / CAFE_ADMIN (Strict single-cafe scope, Operator Session attribution,
//     no void authority, fixed device context)
// =============================================================================
import { apiGet, apiPost } from "../../apiClient.js";
import { showToast, openModal, closeModal, confirmAction, openApplicationLockModal } from "../../components.js";
import { state } from "../../state.js";
import { ROLES } from "../../navigation.js";
import { generateInvoicePdf } from "../../utils/invoicePdfGenerator.js";
import { renderCorporateInvoiceHtml } from "../../components/corporateInvoiceTemplate.js";
import { renderPosThermalReceiptHtml } from "../../components/posThermalReceiptTemplate.js";
import { generateQrSvg } from "../../utils/qrCodeGen.js";
import { openOnlinePaymentModal } from "../../utils/onlinePayment.js";
import { offlineManager, QUEUE_STATUSES } from "../../utils/offlineManager.js";


function resolvePosCafeId() {
  const user = state.auth?.user || state.user || {};
  const isPrimary = user.isPrimaryMaster === true;
  const role = user.role || state.role;

  if (role === "MASTER" && isPrimary) {
    return state.currentCafeId || (state.selectedCafeId && state.selectedCafeId !== "ALL" ? state.selectedCafeId : "");
  }

  // CAFE_ADMIN / STAFF / Terminal Operations:
  // Strictly bound to hardware device or authenticated operator assignment.
  // Must NEVER fall back to global UI dropdown selector (state.currentCafeId).
  const boundDeviceCafe = typeof localStorage !== "undefined" ? (localStorage.getItem("zamorin_bound_cafe_id") || "").trim() : "";
  if (boundDeviceCafe) {
    return boundDeviceCafe;
  }

  if (role === "CAFE_ADMIN") {
    return user.primaryCafeId || user.assignedCafeIds?.[0] || "";
  }

  return user.assignedCafeIds?.[0] || user.primaryCafeId || "";
}

/** A café without a GST number may not charge GST. */
function chargesGst() {
  const cafeId = resolvePosCafeId();
  const cafe = (state.cafes || []).find((c) => (c.cafeId || c.id) === cafeId);
  const registrations = cafe?.registrations;
  return !(registrations && !registrations.gstin && !registrations.gstDetails?.gstin);
}

const isZeroCollect = (tender = activeTender) =>
  ["STAFF_MEAL", "COMPLIMENTARY"].includes(activeServiceMode) || ["STAFF_MEAL", "COMPLIMENTARY"].includes(tender);

/** Totals in rupees. Same rules as the server, so the till asks for exactly what the bill says. */
function cartTotals(entries = cart, { discount = discountPaisa, tender = activeTender } = {}) {
  const lines = entries.map((l) => ({
    amount: Math.round((Math.round(Math.round(l.item.price * 100)) + (Number(l.modifiers?.modifierPricePaisa) || 0)) * l.qty),
    rate: Number(l.item.taxRatePercent ?? 5),
  }));
  const subtotal = lines.reduce((sum, line) => sum + line.amount, 0);
  const discountTotal = isZeroCollect(tender) ? subtotal : Math.min(subtotal, Math.round(discount || 0));
  const withGst = chargesGst();
  let discountLeft = discountTotal;
  let gst = 0;
  lines.forEach((line, index) => {
    const share = index === lines.length - 1
      ? discountLeft
      : Math.min(discountLeft, Math.round((discountTotal * line.amount) / (subtotal || 1)));
    discountLeft -= share;
    if (withGst) gst += 2 * Math.round(((line.amount - share) * (line.rate / 2)) / 100);
  });
  const exact = subtotal - discountTotal + gst;
  const over = exact % 100;
  const payable = exact - over + (over <= 25 ? 0 : over <= 75 ? 50 : 100); // nearest 50 paise
  const surchargePercent = tender === "CARD" && payable > 0 ? CARD_SURCHARGE_PERCENT[activeCardType] || 0 : 0;
  const surcharge = Math.round((payable * surchargePercent) / 100);
  return {
    subtotal: subtotal / 100,
    discount: discountTotal / 100,
    taxable: (subtotal - discountTotal) / 100,
    gst: gst / 100,
    surchargePercent,
    surcharge: surcharge / 100,
    grandTotal: (payable + surcharge) / 100,
  };
}

const money = (rupees) => (Number(rupees) || 0).toLocaleString("en-IN", { minimumFractionDigits: Number.isInteger(Number(rupees)) ? 0 : 2, maximumFractionDigits: 2 });

function getOperatorSession() {
  const user = state.auth?.user || state.user || {};
  const resolvedCafe = resolvePosCafeId();
  return {
    operatorUserId: user.userId || "",
    operatorName: user.name || "Operator",
    role: user.role || state.role || "CAFE_ADMIN",
    primaryCafeId: resolvedCafe,
    primaryCafeName: user.primaryCafeName || (resolvedCafe ? `Outlet ${resolvedCafe}` : "Café Outlet"),
    deviceId: user.deviceId || "DEV-POS-01",
    businessDate: new Date().toISOString().slice(0, 10),
  };
}

function posTableOptionsHtml() {
  if (!posTables.length) {
    return `<option value="">No tables configured</option>`;
  }
  return posTables
    .map((table) => {
      const stateSuffix = table.status === "BLOCKED"
        ? " (Blocked)"
        : table.activeSessionId ? " (Occupied)" : "";
      return `<option value="${escapeHtml(table.tableId)}" ${table.tableId === activeTableId ? "selected" : ""}>`
        + `${escapeHtml(table.tableNumber)}${table.section ? ` · ${escapeHtml(table.section)}` : ""}${stateSuffix}`
        + `</option>`;
    })
    .join("");
}

async function loadPosTables() {
  const cafeId = resolvePosCafeId();
  if (!cafeId) {
    posTables = [];
    return;
  }
  try {
    const res = await apiGet(`/channels/tables?cafeId=${encodeURIComponent(cafeId)}`);
    posTables = Array.isArray(res?.data) ? res.data : [];
  } catch {
    posTables = [];
  }
  if (!posTables.length) {
    activeTableId = "";
    activeTable = "";
    return;
  }
  const selected = posTables.find((table) => table.tableId === activeTableId);
  if (selected) {
    activeTable = selected.tableNumber;
    return;
  }
  const first = posTables.find((table) => table.status !== "BLOCKED") || posTables[0];
  activeTableId = first.tableId;
  activeTable = first.tableNumber;
}

function setActiveTableNumber(tableNumber) {
  const value = String(tableNumber || "").trim();
  activeTable = value;
  const match = posTables.find(
    (table) => String(table.tableNumber).toUpperCase() === value.toUpperCase()
  );
  activeTableId = match ? match.tableId : "";
  if (match) activeTable = match.tableNumber;
}

// Master menu catalogue (Loaded dynamically from database)
let _menuCatalogue = [];

// POS State
let cart = []; // Array of { lineId, item, qty, modifiers, notes }
let activeServiceMode = "QUICK_SALE"; // QUICK_SALE | DINE_IN | TAKEAWAY | STAFF_MEAL | COMPLIMENTARY
let activeTable = "";
let activeTableId = "";

// ── Draft Persistence (A015) ──────────────────────────────────────────────
// Auto-saves the in-progress cart to localStorage per café so a page refresh
// does not lose items the cashier has added but not yet held or committed.

function draftStorageKey(cafeId) {
  return `zamorin_pos_draft_${cafeId || "UNKNOWN"}`;
}

function saveCartDraft() {
  const cafeId = resolvePosCafeId();
  if (!cafeId || typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(draftStorageKey(cafeId), JSON.stringify(cart));
  } catch (_e) {
    // localStorage may be blocked/quota-exceeded; silently ignore
  }
}

function loadCartDraft() {
  const cafeId = resolvePosCafeId();
  if (!cafeId || typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(draftStorageKey(cafeId));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_e) {
    return [];
  }
}

// The held order the current cart came from, so paying it (or holding it again) closes the old one.
function heldSourceKey() { return `zamorin_held_source_${resolvePosCafeId() || "default"}`; }
function getHeldSource() {
  try { return localStorage.getItem(heldSourceKey()) || ""; } catch { return ""; }
}
function setHeldSource(billId) {
  try {
    if (billId) localStorage.setItem(heldSourceKey(), billId);
    else localStorage.removeItem(heldSourceKey());
  } catch { /* storage is off: the old ticket stays on the list */ }
}
async function refreshOpenTickets() {
  const openRes = await apiGet("/bills/tickets/open").catch(() => null);
  if (openRes?.data?.tickets) openTicketsList = openRes.data.tickets;
}

function clearCartDraft() {
  setHeldSource("");
  const cafeId = resolvePosCafeId();
  if (!cafeId || typeof localStorage === "undefined") return;
  try {
    localStorage.removeItem(draftStorageKey(cafeId));
  } catch (_e) {
    // ignore
  }
}

// ──────────────────────────────────────────────────────────────────────────
let posTables = []; // Dining tables loaded from /channels/tables for the selected café
let activeToken = "A-101";
let guestCovers = 2;
let activeCategory = "ALL";

// Category display labels mapped to API category codes.
// The API stores category codes (BAKERY, COFFEE, MAIN_COURSE, OTHER)
// while the POS displays human-readable labels. This map bridges them.
const CATEGORY_LABELS = {
  COFFEE: "☕ Coffee", TEA: "🍵 Tea", BEVERAGES_OTHER: "🥤 Other drinks", BAKERY: "🥐 Bakery", SNACKS: "🍟 Snacks",
  STARTERS: "🥗 Starters", SOUPS: "🍲 Soups", SALADS: "🥬 Salads", MAIN_COURSE: "🍝 Main course", SIDES: "🍚 Sides",
  DESSERTS: "🍰 Desserts", MERCHANDISE: "🛍️ Merchandise", OTHER: "⭐ Other", COMBO: "🍱 Combos",
};
const CATEGORY_CODES = Object.fromEntries(Object.entries(CATEGORY_LABELS).map(([code, label]) => [label, code]));

let activeTender = "UPI"; // UPI | CASH | CARD | COMPLIMENTARY | SPLIT
let searchQuery = "";
let isCompactMode = false;
let discountPaisa = 0;
let discountReason = "";
let currentSupervisorPin = "";
let isPaymentInProgress = false;

export function resetPaymentInProgress() {
  isPaymentInProgress = false;
}

// Listen for cafe-change reset events from components.js (avoids importing
// posTill.js into components.js, which can break module load order)
if (typeof window !== "undefined") {
  window.addEventListener("zamorin-pos-reset-payment-in-progress", () => {
    isPaymentInProgress = false;
  });
}
let activeCustomer = null;
let gstBuyer = null; // the business a GST bill is made out to
let customerAuthToken = "";
let isWalletOtpVerified = false;
let activeSirenAudioInterval = null;
let isNumpadVisible = false;
let activeDiningAreaId = "DEFAULT";
let numpadBuffer = "";
let activeCardType = "DOMESTIC"; // DOMESTIC | CREDIT | INTERNATIONAL (A119)
let soundboxLanguage = "en"; // en | hi | ml | ta (A057)

const CARD_SURCHARGE_PERCENT = { CREDIT: 1, INTERNATIONAL: 2.5 };

// Subview state
let activeMainView = "POS"; // POS | PAST_ORDERS | REGISTER | DAILY_CLOSE
let pastOrdersTab = "ORDERS"; // ORDERS | STATS | CALENDAR
let pastOrdersStats = null;
let pastOrdersList = [];
let pastOrdersSearch = "";
let pastOrdersStatus = "ALL";
let salesCalendarData = null;
let activeRegisterSession = null;
let openTicketsList = [];
let openTicketsFilter = "ALL";
let openTicketsSearch = "";

// REC-13 Offline Queue State & CTL-08 Sync Control
let _offlinePendingCount = 0;

// UPI Assistant State
let upiState = "READY"; // READY | GENERATING | PRESENTED | CONFIRMING | PAID | EXPIRED | FAILED
let cashReceivedAmount = 0;
let isMobileTicketOpen = false;

// A014: Persistent Held Carts Queue
function getLocalHeldCarts(cafeId) {
  try {
    const key = `zamorin_held_carts_${cafeId || "default"}`;
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

function saveLocalHeldCarts(cafeId, carts) {
  try {
    const key = `zamorin_held_carts_${cafeId || "default"}`;
    localStorage.setItem(key, JSON.stringify(carts));
  } catch (e) {
    console.error("Failed to save held carts", e);
  }
}

function escapeHtml(str) {
  if (typeof str !== "string") return "";
  return str.replace(/[&<>'"]/g, (tag) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "'": "&#39;",
    '"': "&quot;",
  }[tag] || tag));
}

// A057: Multilingual Soundbox Receipts (Web Speech API in EN, HI, ML, TA)
function speakSoundboxReceipt(amountRupees, language = "en") {
  if (typeof window === "undefined" || !window.speechSynthesis) return;
  try {
    const text = language === "ml"
      ? `ഭീം യുപിഐ വഴി ${amountRupees} രൂപ ലഭിച്ചു`
      : language === "hi"
      ? `भीम यूपीआई पर ${amountRupees} रुपये प्राप्त हुए`
      : language === "ta"
      ? `பீம் யுபிஐ மூலம் ${amountRupees} ரூபாய் பெறப்பட்டது`
      : `Received ${amountRupees} rupees on BHIM UPI`;
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.rate = 1.0;
    utterance.pitch = 1.1;
    window.speechSynthesis.speak(utterance);
  } catch (_) {}
}

// A060: Live BroadcastChannel for Customer Dual-Screen
function broadcastToCustomerDualScreen(cartEntries = [], subtotal = 0, tax = 0, grandTotal = 0) {
  try {
    const ch = new BroadcastChannel("zamorin_pos_dualscreen");
    ch.postMessage({
      items: cartEntries.map((l) => ({ name: l.item?.name || "Item", qty: l.qty, pricePaisa: Math.round((l.item?.price || 0) * 100) })),
      subtotalPaisa: Math.round(Math.round(subtotal * 100)),
      taxPaisa: Math.round(tax * 100),
      totalPaisa: Math.round(Math.round(grandTotal * 100)),
    });
    ch.close();
  } catch (_) {}
}

export function renderPOS() {
  if (activeMainView === "PAST_ORDERS") {
    return renderPastOrdersView();
  }
  return renderTerminalView();
}


function renderTerminalView() {
  const isCafeOps = state.role === ROLES.CAFE_ADMIN;
  const operator = getOperatorSession();
  const operatorName = operator?.operatorName || state.user?.name || "Duty Operator";
  const operatorEmpId = operator?.operatorUserId || state.user?.employeeId || "—";
  const cafeName = isCafeOps ? `📍 ${operator?.primaryCafeName || 'Café Outlet'}` : "☕ Zamorin Master POS Terminal · All Outlets";
  const deviceName = operator?.deviceId ? `Register · ${operator.deviceId}` : "Active Register";
  const businessDateStr = new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    year: "numeric",
  }).format(new Date());

  const filteredItems = _menuCatalogue.filter((item) => {
    const targetCode = CATEGORY_CODES[activeCategory];
    const matchesCat = activeCategory === "ALL" || !targetCode || item.category === targetCode;
    const matchesSearch = !searchQuery ||
      String(item.name || "").toLowerCase().includes(searchQuery.toLowerCase()) ||
      String(item.code || "").toLowerCase().includes(searchQuery.toLowerCase());
    return matchesCat && matchesSearch;
  });

  const isZeroCollectMode = isZeroCollect();
  const { subtotal, discount, taxable: taxableAmount, gst, surcharge: cardSurchargeRupees, grandTotal } = cartTotals();
  // A060: Mirror live cart to Customer Dual-Screen
  broadcastToCustomerDualScreen(cart, taxableAmount, gst, grandTotal);

  // Build category pills from actual loaded menu data so we never show empty categories.
  const presentCodes = [...new Set(_menuCatalogue.map((i) => i.category).filter(Boolean))];
  const categories = ["ALL", ...presentCodes.map((c) => CATEGORY_LABELS[c] || c)];
  const totalItemCount = cart.reduce((a, c) => a + c.qty, 0);
  return `
    <div class="page-enter pos-workspace" style="display:flex;flex-direction:column;gap:12px;min-height:calc(100vh - 90px);">
      <!-- Offline Notice Banner if disconnected -->
      <div id="pos-offline-banner" style="display:${navigator.onLine ? "none" : "flex"};background:var(--danger);color:#ffffff;padding:8px 16px;border-radius:var(--radius-sm);align-items:center;justify-content:space-between;font-size:12px;font-weight:700;">
        <span>⚠️ TERMINAL OFFLINE — Cached menu active. Cash payments only permitted. Card/UPI disabled.</span>
        <span style="font-family:var(--font-mono);font-size:11px;">0 Pending Sync</span>
      </div>

      ${state.isTrainingMode ? `
        <div id="pos-training-banner" style="display:flex;background:#fffbeb;border:1px solid #fde68a;color:#b45309;padding:8px 14px;border-radius:var(--radius-sm);align-items:center;justify-content:space-between;font-size:12px;font-weight:700;">
          <span>⚠️ ISOLATED TRAINING MODE ACTIVE — Practice orders do not post to live General Ledger or register cash.</span>
          <button id="exit-training-mode-banner-btn" class="z-btn z-btn-sm" style="font-size:11px;padding:2px 8px;background:#f59e0b;color:#ffffff;font-weight:700;" type="button">Exit Training</button>
        </div>
      ` : ""}

      <!-- Area 1: Fixed Operational Context Bar (§10, §17, §18) -->
      <div class="z-card" style="padding:10px 16px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;background:var(--surface);border:1px solid var(--line);">
        <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;">
          <div style="display:flex;align-items:center;gap:8px;">
            <span style="font-size:20px;">⚡</span>
            <div>
              <strong style="font-size:14px;color:var(--ink);display:block;line-height:1.2;">${cafeName}</strong>
              <span style="font-size:11px;color:var(--muted);font-family:var(--font-mono);">${deviceName} · ${businessDateStr}</span>
            </div>
          </div>

          <div style="height:24px;width:1px;background:var(--line);display:inline-block;"></div>

          <!-- Operator Attribution (§14, §15) -->
          <div style="display:flex;align-items:center;gap:6px;background:var(--surface-sunken);padding:3px 8px;border-radius:var(--radius-sm);border:1px solid var(--line);">
            <span style="font-size:11px;">👤</span>
            <span style="font-size:11.5px;font-weight:700;color:var(--ink);">${operatorName}</span>
            <span style="font-size:10px;color:var(--muted);font-family:var(--font-mono);">(${operatorEmpId})</span>
          </div>

          <!-- Service Mode Button Group (§19–§23) -->
          <div class="pos-service-btn-group" style="display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;">
            ${[
              { id: "QUICK_SALE", icon: "⚡", label: "Quick Sale" },
              { id: "DINE_IN", icon: "🍽️", label: "Dine-In" },
              { id: "TAKEAWAY", icon: "🛍️", label: "Takeaway" },
              { id: "STAFF_MEAL", icon: "🥗", label: "Staff Meal" },
              { id: "COMPLIMENTARY", icon: "🎁", label: "Complimentary" },
            ].map((m) => `
              <button
                class="pos-service-mode-btn ${activeServiceMode === m.id ? "active" : ""}"
                data-service-mode="${m.id}"
                style="
                  display:inline-flex;
                  align-items:center;
                  gap:6px;
                  border:1.5px solid ${activeServiceMode === m.id ? "var(--ink, #18181b)" : "var(--line, #e2e8f0)"};
                  outline:none;
                  cursor:pointer;
                  padding:6px 12px;
                  font-size:12px;
                  font-weight:700;
                  font-family:inherit;
                  border-radius:8px;
                  transition:all 0.15s ease;
                  line-height:1.2;
                  background:${activeServiceMode === m.id ? "var(--ink, #18181b)" : "var(--surface, #ffffff)"};
                  color:${activeServiceMode === m.id ? "#ffffff" : "var(--ink, #1e293b)"};
                  box-shadow:${activeServiceMode === m.id ? "0 2px 5px rgba(0,0,0,0.18)" : "0 1px 2px rgba(0,0,0,0.05)"};
                "
                type="button"
              >
                <span style="font-size:13px;line-height:1;">${m.icon}</span>
                <span>${m.label}</span>
              </button>
            `).join("")}
          </div>

          <!-- Dine-In / Takeaway / Special Metadata Controls -->
          ${activeServiceMode === "DINE_IN" ? `
            <div style="display:flex;align-items:center;gap:6px;">
              <select id="pos-dining-area-picker" class="z-input z-select" style="font-size:11.5px;padding:3px 8px;font-weight:700;" title="Dining Area Pricing">
                <option value="DEFAULT" ${activeDiningAreaId === "DEFAULT" ? "selected" : ""}>Main Area</option>
                <option value="AREA-ROOFTOP" ${activeDiningAreaId === "AREA-ROOFTOP" ? "selected" : ""}>Rooftop (+Area Price)</option>
                <option value="AREA-GARDEN" ${activeDiningAreaId === "AREA-GARDEN" ? "selected" : ""}>Garden</option>
              </select>
              <select id="pos-table-picker" class="z-input z-select" style="font-size:11.5px;padding:3px 8px;font-weight:700;">
                ${posTableOptionsHtml()}
              </select>
              <select id="pos-covers-picker" class="z-input z-select" style="font-size:11.5px;padding:3px 6px;">
                ${[1, 2, 3, 4, 5, 6, 8].map((c) => `<option value="${c}" ${guestCovers === c ? "selected" : ""}>${c}p</option>`).join("")}
              </select>
              <button class="z-btn z-btn-sm z-btn-ghost" id="pos-shift-table-btn" type="button" style="padding:2px 8px;font-size:11px;font-weight:700;" title="Shift Table">
                🔄 Shift
              </button>
              <button class="z-btn z-btn-sm z-btn-ghost" id="pos-merge-table-btn" type="button" style="padding:2px 8px;font-size:11px;font-weight:700;" title="Merge Tables">
                🔗 Merge
              </button>
            </div>
          ` : activeServiceMode === "TAKEAWAY" ? `
            <div style="display:flex;align-items:center;gap:6px;">
              <span style="font-size:11.5px;font-weight:700;color:var(--ink);background:var(--surface-sunken);padding:3px 8px;border-radius:4px;border:1px solid var(--line);">
                Token: ${activeToken}
              </span>
            </div>
          ` : activeServiceMode === "STAFF_MEAL" ? `
            <div style="display:flex;align-items:center;gap:6px;">
              <span style="font-size:11px;font-weight:700;color:var(--success);background:var(--surface-sunken);padding:3px 8px;border-radius:4px;border:1px solid var(--line);">
                🥗 100% Staff Meal · Zero Collection
              </span>
            </div>
          ` : activeServiceMode === "COMPLIMENTARY" ? `
            <div style="display:flex;align-items:center;gap:6px;">
              <span style="font-size:11px;font-weight:700;color:var(--bronze-600);background:var(--surface-sunken);padding:3px 8px;border-radius:4px;border:1px solid var(--line);">
                🎁 Complimentary / Sampling · Zero Collection
              </span>
            </div>
          ` : ""}
        </div>

        <!-- Top Right Actions -->
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <button class="pos-service-mode-btn ${state.isTrainingMode ? 'active' : ''}" id="toggle-training-mode-btn" style="padding:6px 12px;font-size:12px; ${state.isTrainingMode ? 'background:#fef3c7; color:#92400e; border-color:#f59e0b;' : ''}" type="button" title="Toggle Isolated Training Mode (Practice without affecting live sales)">
            🎓 ${state.isTrainingMode ? 'Training ACTIVE' : 'Training Mode'}
          </button>
          <button class="pos-service-mode-btn" id="open-tickets-btn" style="padding:6px 12px;font-size:12px;" type="button">
            📋 Open Tickets ${openTicketsList.length ? `<span class="z-badge z-badge-warning" style="font-size:9.5px;margin-left:4px;">${openTicketsList.length}</span>` : ""}
          </button>
          <button class="pos-service-mode-btn" id="register-session-btn" style="padding:6px 12px;font-size:12px;" type="button">
            💵 Cash Drawer
          </button>
          <button class="pos-service-mode-btn" id="pos-reprint-last-btn" style="padding:6px 12px;font-size:12px;" title="Reprint Last Finalized Receipt" type="button">
            🔁 Reprint Last
          </button>
          <button class="z-btn z-btn-sm z-btn-secondary" id="view-past-orders-btn" style="font-size:12px;padding:6px 12px;font-weight:700;min-height:32px;" type="button">
            📜 Past Orders
          </button>
          <button class="pos-service-mode-btn" id="toggle-density-btn" style="padding:6px 10px;font-size:12px;" title="Toggle Compact Mode" type="button">
            ${isCompactMode ? "🖼️ Visual" : "☷ Compact"}
          </button>
          <button class="pos-service-mode-btn ${isNumpadVisible ? 'active' : ''}" id="pos-numpad-toggle-btn" style="padding:6px 10px;font-size:12px;" title="Toggle On-Screen Touch Numpad" type="button">
            🔢 ${isNumpadVisible ? "Hide Numpad" : "Touch Numpad"}
          </button>
          <button class="pos-service-mode-btn" id="pos-test-siren-btn" style="padding:6px 10px;font-size:12px;color:var(--danger);font-weight:700;" title="Test Real-Time Negative Feedback Alert Siren" type="button">
            🚨 Siren Test
          </button>
          <button class="pos-service-mode-btn" id="pos-kitchen-snooze-btn" style="padding:6px 10px;font-size:12px;" title="Pause web orders for 30 minutes" type="button">
            ⏳ 30m Snooze
          </button>
          <button class="pos-service-mode-btn" id="pos-partner-voucher-btn" style="padding:6px 10px;font-size:12px;" title="Partner Dining Voucher" type="button">
            🎟️ Voucher
          </button>
          <button class="pos-service-mode-btn" id="pos-captain-pairing-btn" style="padding:6px 10px;font-size:12px;" title="Floor Captain QR Pairing" type="button">
            📱 Captain QR
          </button>
          <button class="pos-service-mode-btn" id="pos-hardware-diag-btn" style="padding:6px 10px;font-size:12px;" title="Peripheral Diagnostics" type="button">
            🩺 Hardware
          </button>
          <button class="pos-service-mode-btn" id="pos-lock-terminal-btn" style="padding:6px 10px;font-size:12px;" title="Inactivity Auto-Lock" type="button">
            🔒 Lock
          </button>
          <button class="pos-service-mode-btn" id="pos-dual-screen-btn" style="padding:6px 10px;font-size:12px;" title="Launch Secondary Customer Display" type="button">
            🖥️ Dual Screen
          </button>
          <button class="pos-service-mode-btn" id="pos-cpg-billing-btn" style="padding:6px 10px;font-size:12px;" title="Retail & Wholesale CPG Barcode Billing" type="button">
            🏷️ CPG Billing
          </button>
          <button class="pos-service-mode-btn" id="pos-soundbox-settings-btn" style="padding:6px 10px;font-size:12px;" title="Multilingual Soundbox Settings & Test" type="button">
            🔊 Soundbox
          </button>
          <div id="pos-offline-status-container" style="display:inline-flex;align-items:center;gap:6px;">
            <span id="pos-offline-badge" style="display:inline-flex;align-items:center;gap:4px;padding:3px 8px;border-radius:6px;font-size:11px;font-weight:700;background:${_offlinePendingCount > 0 ? "rgba(245,158,11,0.15)" : (navigator?.onLine ? "rgba(16,185,129,0.12)" : "rgba(239,68,68,0.15)")};color:${_offlinePendingCount > 0 ? "#b45309" : (navigator?.onLine ? "#059669" : "#dc2626")};">
              ${_offlinePendingCount > 0 ? `⚠️ Offline — ${_offlinePendingCount} waiting to sync` : (navigator?.onLine ? "🟢 Online" : "🔴 Offline")}
            </span>
            <button class="pos-service-mode-btn" id="pos-sync-queue-btn" style="padding:4px 10px;font-size:11px;font-weight:700;display:${_offlinePendingCount > 0 ? "inline-flex" : "none"};background:var(--bronze-600);color:#ffffff;border:none;border-radius:6px;cursor:pointer;" title="Sync Pending Sales (CTL-08)" type="button">
              🔄 Sync Pending (${_offlinePendingCount})
            </button>
          </div>
        </div>
      </div>

      <!-- Main Split Selling Layout (§107–§112) -->
      <div class="pos-grid-layout" style="display:grid;grid-template-columns:1fr 390px;gap:14px;flex:1;align-items:start;">
        <!-- Left Column: Menu Search, Categories, Product Cards -->
        <div class="z-card" style="padding:16px;display:flex;flex-direction:column;gap:12px;background:var(--surface);border:1px solid var(--line);">
          ${isNumpadVisible ? `
            <div id="pos-touch-numpad" style="background:var(--surface-sunken);border:1px solid var(--line);border-radius:10px;padding:10px;display:flex;flex-direction:column;gap:8px;">
              <div style="display:flex;justify-content:space-between;align-items:center;">
                <span style="font-size:11.5px;font-weight:700;color:var(--ink);">🔢 Touch Numpad / On-Screen Keypad</span>
                <span id="pos-numpad-display" style="font-family:var(--font-mono);font-size:14px;font-weight:800;color:var(--ink);background:var(--surface);padding:3px 10px;border-radius:6px;border:1px solid var(--line);min-width:80px;text-align:right;">${numpadBuffer || "0"}</span>
              </div>
              <div style="display:grid;grid-template-columns:repeat(4, 1fr);gap:6px;">
                ${['7','8','9','⌫','4','5','6','CLR','1','2','3','ENT','.','0','+','−'].map((k) => `
                  <button class="z-btn z-btn-secondary pos-numpad-key" data-numpad-key="${k}" style="padding:10px;font-size:14px;font-weight:800;min-height:42px;border-radius:8px;" type="button">
                    ${k}
                  </button>
                `).join('')}
              </div>
            </div>
          ` : ""}

          <!-- Search & Category Filter Bar (§24–§27) -->
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
            <div style="position:relative;flex:1;min-width:220px;">
              <input type="text" id="pos-menu-search" class="z-input" placeholder="Search menu, code (PO-01), KOT#, slip..." value="${escapeHtml(searchQuery)}" style="font-size:12.5px;padding:6px 28px 6px 30px;" />
              <span style="position:absolute;left:10px;top:50%;transform:translateY(-50%);font-size:12px;color:var(--muted);">🔍</span>
              ${searchQuery ? `
                <button id="pos-clear-search" style="position:absolute;right:8px;top:50%;transform:translateY(-50%);background:none;border:none;color:var(--muted);cursor:pointer;font-size:14px;" type="button">✕</button>
              ` : ""}
            </div>
            <!-- Horizontal Scrollable Category Chips (§27) -->
            <div style="display:flex;gap:6px;overflow-x:auto;padding-bottom:2px;max-width:100%;-webkit-overflow-scrolling:touch;">
              ${categories.map((cat) => `
                <button
                  class="pos-cat-pill-btn ${activeCategory === cat ? "active" : ""}"
                  data-pos-cat="${cat}"
                  style="
                    display:inline-flex;
                    align-items:center;
                    gap:4px;
                    border:1.5px solid ${activeCategory === cat ? "var(--ink, #18181b)" : "var(--line, #e2e8f0)"};
                    outline:none;
                    cursor:pointer;
                    padding:5px 13px;
                    font-size:11.5px;
                    font-weight:700;
                    font-family:inherit;
                    border-radius:20px;
                    white-space:nowrap;
                    transition:all 0.15s ease;
                    background:${activeCategory === cat ? "var(--ink, #18181b)" : "var(--surface, #ffffff)"};
                    color:${activeCategory === cat ? "#ffffff" : "var(--ink, #1e293b)"};
                    box-shadow:${activeCategory === cat ? "0 2px 4px rgba(0,0,0,0.15)" : "0 1px 2px rgba(0,0,0,0.04)"};
                  "
                  type="button"
                >
                  ${cat === "ALL" ? "☕ All Items" : cat}
                </button>
              `).join("")}
            </div>
          </div>

          <!-- Product Cards Responsive Grid (§28–§31) -->
          <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(${isCompactMode ? "140px" : "175px"},1fr));gap:10px;overflow-y:auto;max-height:calc(100vh - 255px);padding-right:2px;">
            ${filteredItems.length ? filteredItems.map((item) => `
              <div class="z-card z-card-pad interactive pos-item-card" data-select-product="${item.id}" style="${item.isAvailable === false ? "opacity:0.5;" : ""}padding:${isCompactMode ? "8px" : "12px"};cursor:pointer;display:flex;flex-direction:column;justify-content:space-between;border:1.5px solid var(--line);background:var(--surface);transition:all 0.12s ease;border-radius:8px;min-height:96px;box-shadow:var(--shadow-xs);">
                <div>
                  <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">
                    <span class="z-badge ${item.foodType === "Non-Veg" ? "danger" : "success"}" style="font-size:9px;padding:1px 4px;font-weight:800;border-radius:3px;">
                      ${item.foodType}
                    </span>
                    <span style="font-family:var(--font-mono);font-size:10px;color:var(--muted);">${item.code}</span>
                  </div>
                  <strong style="font-size:13px;color:var(--ink);display:block;margin-bottom:2px;line-height:1.25;">${escapeHtml(item.name)}</strong>
                  ${item.hasModifiers ? `<span style="font-size:10px;color:var(--bronze-600);font-weight:700;">✦ Customisable</span>` : ""}
                </div>
                <div style="display:flex;justify-content:space-between;align-items:center;margin-top:8px;border-top:1px dashed var(--line);padding-top:5px;">
                  <span style="font-family:var(--font-mono);font-weight:800;font-size:14px;color:var(--ink);">₹${money(item.price)}</span>
                  <span class="z-btn z-btn-sm z-btn-primary" style="padding:2px 8px;font-size:10.5px;font-weight:700;border-radius:6px;">${item.isAvailable === false ? "Sold out" : "+ Add"}</span>
                </div>
              </div>
            `).join("") : `
              <div style="grid-column:1/-1;text-align:center;padding:48px 10px;color:var(--muted);">
                ${searchQuery ? `
                  <p style="font-size:13px;margin:0;">No menu items match "<strong>${escapeHtml(searchQuery)}</strong>"</p>
                  <button class="z-btn z-btn-sm z-btn-secondary" id="pos-reset-search-btn" style="margin-top:8px;font-size:11.5px;" type="button">Clear Search</button>
                ` : `
                  <div style="font-size:32px;margin-bottom:8px;">☕</div>
                  <strong style="font-size:14px;display:block;color:var(--ink);">No Menu Products Configured</strong>
                  <p style="font-size:12px;margin:4px 0 0;">Create products in Menu Management or configure your café POS catalogue.</p>
                `}
              </div>
            `}
          </div>
        </div>

        <!-- Right Column: Active Order Ticket & Checkout Assistant (§42–§85) -->
        <div class="z-card z-card-pad pos-ticket-panel" style="padding:16px;display:flex;flex-direction:column;justify-content:space-between;background:var(--surface);border:1px solid var(--line);position:sticky;top:70px;border-radius:12px;box-shadow:var(--shadow-sm);">
          <div>
            <!-- Ticket Header & Quick Actions (§48–§50, A014, A041, A013) -->
            <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:10px;padding-bottom:8px;border-bottom:1px solid var(--line);gap:6px;flex-wrap:wrap;">
              <div>
                <h2 style="font-size:15px;font-weight:800;margin:0;color:var(--ink);">Active Order Ticket</h2>
                <span style="font-size:11px;color:var(--muted);">
                  ${activeServiceMode === "DINE_IN" ? `${activeTable || "Select Table"} · ${guestCovers} Covers` : activeServiceMode === "TAKEAWAY" ? `Takeaway Token ${activeToken}` : "Quick Sale · Counter"}
                </span>
              </div>
              <div style="display:flex;gap:4px;flex-wrap:wrap;">
                <button class="pos-service-mode-btn" id="held-carts-btn" style="font-size:11px;padding:3px 7px;font-weight:700;" title="View Held Carts" type="button">
                  📦 Held (<span id="held-count-badge">${getLocalHeldCarts(resolvePosCafeId()).length}</span>)
                </button>
                <button class="pos-service-mode-btn" id="open-item-btn" style="font-size:11px;padding:3px 7px;font-weight:700;color:var(--bronze-600);" title="Add Open Item" type="button">
                  ➕ Open
                </button>
                <button class="pos-service-mode-btn" id="discount-btn" ${!cart.length ? "disabled" : ""} style="font-size:11px;padding:3px 7px;font-weight:700;" title="Apply Discount" type="button">
                  🏷️ Disc
                </button>
                <button class="pos-service-mode-btn" id="pos-split-bill-cart-btn" ${!cart.length ? "disabled" : ""} style="font-size:11px;padding:3px 7px;font-weight:700;" title="Split Bill" type="button">
                  ✂️ Split
                </button>
                <button class="pos-service-mode-btn" id="hold-ticket-btn" ${!cart.length ? "disabled" : ""} style="font-size:11px;padding:3px 7px;" title="Park ticket on hold" type="button">⏸️ Hold</button>
                <button class="pos-service-mode-btn" id="clear-ticket-btn" ${!cart.length ? "disabled" : ""} style="font-size:11px;padding:3px 7px;color:var(--danger);" type="button">Clear</button>
              </div>
            </div>

            <!-- Customer & Loyalty Bar (F065, F066, F067) -->
            <div id="pos-customer-bar" style="display:flex;justify-content:space-between;align-items:center;padding:5px 8px;margin-bottom:8px;background:var(--surface-sunken);border-radius:6px;border:1px solid var(--line);font-size:11px;">
              ${activeCustomer ? `
                <div style="display:flex;align-items:center;gap:6px;overflow:hidden;">
                  <span>👤</span>
                  <strong style="color:var(--ink);">${escapeHtml(activeCustomer.name)}</strong>
                  <span style="font-family:var(--font-mono);color:var(--muted);">${escapeHtml(activeCustomer.phone)}</span>
                  <span class="z-badge" style="font-size:9px;padding:1px 5px;background:var(--bronze-500);color:#ffffff;">${activeCustomer.tier || 'BRONZE'}</span>
                </div>
                <div style="display:flex;gap:4px;align-items:center;">
                  ${activeCustomer.isPhoneMasked ? `
                    <button class="z-btn z-btn-sm z-btn-ghost" id="pos-unmask-customer-btn" type="button" style="font-size:10px;padding:1px 5px;font-weight:700;color:var(--bronze-600);" title="Verify OTP to Unmask">📲 OTP</button>
                  ` : ""}
                  <button class="z-btn z-btn-sm z-btn-ghost" id="pos-remove-customer-btn" type="button" style="font-size:10px;padding:1px 4px;color:var(--danger);" title="Remove Customer">✕</button>
                </div>
              ` : `
                <span style="color:var(--muted);">No Customer Attached</span>
                <button class="z-btn z-btn-sm z-btn-ghost" id="pos-attach-customer-btn" type="button" style="font-size:10.5px;padding:2px 6px;font-weight:700;color:var(--bronze-600);">
                  👤 + Customer / Loyalty
                </button>
              `}
            </div>

            ${chargesGst() ? `
            <div style="display:flex;justify-content:space-between;align-items:center;padding:5px 8px;margin-bottom:8px;background:var(--surface-sunken);border-radius:6px;border:1px solid var(--line);font-size:11px;">
              <span style="color:${gstBuyer ? "var(--ink)" : "var(--muted)"};">${gstBuyer ? `GST bill for <strong>${escapeHtml(gstBuyer.b2bCustomerLegalName)}</strong> · ${escapeHtml(gstBuyer.b2bCustomerGstin)}` : "Business customer?"}</span>
              <button class="z-btn z-btn-sm z-btn-ghost" id="pos-gst-buyer-btn" type="button" style="font-size:10.5px;padding:2px 6px;font-weight:700;color:var(--bronze-600);">${gstBuyer ? "Change" : "+ GST number"}</button>
            </div>` : ""}

            <!-- Cashier Milestone & Occasion Banner (F230, A078) -->
            ${(() => {
              const occ = getCustomerOccasion(activeCustomer);
              if (!occ) return "";
              return `
                <div id="pos-occasion-banner" style="background:linear-gradient(135deg, #fef3c7, #fde68a);border:1.5px solid #d97706;padding:8px 10px;border-radius:6px;margin-bottom:8px;display:flex;align-items:center;gap:8px;box-shadow:0 1px 4px rgba(217,119,6,0.15);">
                  <span style="font-size:20px;">${occ.icon}</span>
                  <div style="flex:1;min-width:0;">
                    <div style="font-weight:800;color:#92400e;font-size:11.5px;line-height:1.2;">${escapeHtml(occ.title)}</div>
                    <div style="font-size:10.5px;color:#78350f;margin-top:2px;">${escapeHtml(occ.message)}</div>
                  </div>
                  <button class="z-btn z-btn-sm" id="pos-occasion-treat-btn" type="button" style="background:#b45309;color:#ffffff;font-size:10.5px;padding:2px 8px;font-weight:700;border:none;border-radius:4px;white-space:nowrap;">
                    🎁 ${escapeHtml(occ.suggestedAction)}
                  </button>
                </div>
              `;
            })()}

            <!-- Cart Line Items (§42–§47) -->
            <div id="pos-ticket-items" style="max-height:calc(100vh - 430px);overflow-y:auto;display:flex;flex-direction:column;gap:6px;padding-right:2px;">
              ${cart.length ? cart.map((line) => {
                const modPrice = (Number(line.modifiers?.modifierPricePaisa) || 0) / 100;
                const unitTotal = line.item.price + modPrice;
                const lineTotal = unitTotal * line.qty;
                const modSummary = escapeHtml(describeChoices(line.modifiers));

                return `
                  <div style="display:flex;justify-content:space-between;align-items:flex-start;padding:6px 0;border-bottom:1px solid var(--line);">
                    <div style="flex:1;padding-right:6px;">
                      <div style="display:flex;align-items:center;gap:6px;">
                        <strong style="font-size:13px;color:var(--ink);">${escapeHtml(line.item.name)}</strong>
                        ${line.isOpenItem || line.item?.isOpenItem ? `
                          <span style="font-size:9.5px;padding:1px 5px;background:rgba(217,119,6,0.15);color:#d97706;font-weight:700;border-radius:4px;">Open</span>
                        ` : ""}
                        ${line.item.hasModifiers ? `
                          <button class="z-btn z-btn-sm z-btn-ghost" data-edit-line-mods="${line.lineId}" style="padding:0 4px;font-size:10px;color:var(--bronze-600);height:18px;" type="button">✎ Edit</button>
                        ` : ""}
                      </div>
                      ${modSummary ? `<div style="font-size:10.5px;color:var(--bronze-600);font-weight:600;line-height:1.2;">↳ ${modSummary}</div>` : ""}
                      ${line.notes ? `<div style="font-size:10px;color:var(--muted);font-style:italic;">Note: ${escapeHtml(line.notes)}</div>` : ""}
                      <div style="font-size:11px;color:var(--muted);font-family:var(--font-mono);margin-top:2px;">₹${money(unitTotal)} × ${line.qty}</div>
                    </div>
                    <div style="display:flex;align-items:center;gap:3px;">
                      <button class="z-btn z-btn-sm z-btn-ghost" data-dec-line="${line.lineId}" style="padding:1px 6px;font-size:11px;min-height:26px;" type="button">−</button>
                      <span data-qty-line="${line.lineId}" title="Click to enter decimal qty/weight" style="font-family:var(--font-mono);font-weight:800;font-size:12.5px;min-width:14px;text-align:center;cursor:pointer;text-decoration:underline dotted;">${line.qty}</span>
                      <button class="z-btn z-btn-sm z-btn-ghost" data-inc-line="${line.lineId}" style="padding:1px 6px;font-size:11px;min-height:26px;" type="button">+</button>

                      <span style="font-family:var(--font-mono);font-weight:800;font-size:13.5px;min-width:55px;text-align:right;color:var(--ink);">₹${money(lineTotal)}</span>
                      <button class="z-btn z-btn-sm z-btn-ghost" data-edit-line-shortcut="${line.lineId}" title="Edit order line shortcut" style="padding:1px 4px;font-size:11px;min-height:24px;color:var(--bronze-600);cursor:pointer;" type="button">✏️</button>
                    </div>
                  </div>
                `;
              }).join("") : `
                <div style="text-align:center;padding:36px 10px;color:var(--muted);">
                  <div style="font-size:28px;margin-bottom:6px;">🛒</div>
                  <strong style="font-size:13px;display:block;color:var(--ink);">Order Ticket is Empty</strong>
                  <p style="font-size:11px;margin:4px 0 0;">Select products from the menu to build an order.</p>
                </div>
              `}
            </div>
          </div>

          <!-- Financial Calculation & Payment Assistant (§59–§85) -->
          <div style="margin-top:10px;border-top:2px solid var(--line);padding-top:10px;">
            <div style="display:flex;justify-content:space-between;font-size:12px;color:var(--muted);margin-bottom:2px;">
              <span>Subtotal (${totalItemCount} items)</span>
              <span style="font-family:var(--font-mono);">₹${money(subtotal)}</span>
            </div>

            ${discount > 0 ? `
              <div style="display:flex;justify-content:space-between;align-items:center;font-size:12px;color:var(--danger);margin-bottom:2px;">
                <span>Discount (${escapeHtml(discountReason || "Applied")})</span>
                <div style="display:flex;align-items:center;gap:4px;">
                  <span style="font-family:var(--font-mono);">-₹${money(discount)}</span>
                  <button class="z-btn z-btn-sm z-btn-ghost" id="remove-discount-btn" style="padding:0 4px;font-size:10px;color:var(--danger);height:16px;" title="Remove discount" type="button">✕</button>
                </div>
              </div>
            ` : ""}

            ${gst > 0 ? `<div style="display:flex;justify-content:space-between;font-size:12px;color:var(--muted);margin-bottom:6px;">
              <span>GST (CGST + SGST)</span>
              <span style="font-family:var(--font-mono);">₹${money(gst)}</span>
            </div>` : ""}

            ${cardSurchargeRupees > 0 ? `
              <div style="display:flex;justify-content:space-between;font-size:12px;color:var(--muted);margin-bottom:6px;">
                <span>Card Surcharge (${activeCardType === "INTERNATIONAL" ? "2.5% Intl" : "1.0% Credit"})</span>
                <span style="font-family:var(--font-mono);color:var(--bronze-600);">+₹${money(cardSurchargeRupees)}</span>
              </div>
            ` : ""}

            <div style="display:flex;justify-content:space-between;align-items:center;font-size:16px;font-weight:900;color:var(--ink);margin-bottom:10px;padding-top:4px;border-top:1px dashed var(--line);">
              <span>Total Payable</span>
              <span style="font-family:var(--font-mono);color:var(--bronze-600);font-size:19px;">₹${money(grandTotal)}</span>
            </div>

            <!-- Tenders Grid (§71–§85) -->
            <div style="display:grid;grid-template-columns:repeat(6,1fr);gap:4px;margin-bottom:8px;">
              ${[
                { id: "UPI", label: "📱 UPI" },
                { id: "CASH", label: "💵 Cash" },
                { id: "CARD", label: "💳 Card" },
                { id: "WALLET", label: "👛 Wallet" },
                { id: "COMPLIMENTARY", label: "🎁 Free" },
                { id: "SPLIT", label: "✂️ Split" },
              ].map((t) => `
                <button
                  class="pos-service-mode-btn ${activeTender === t.id ? "active" : ""}"
                  data-select-tender="${t.id}"
                  style="
                    display:inline-flex;
                    justify-content:center;
                    align-items:center;
                    gap:4px;
                    border:1.5px solid ${activeTender === t.id ? "var(--ink, #18181b)" : "var(--line, #e2e8f0)"};
                    outline:none;
                    cursor:pointer;
                    padding:7px 4px;
                    font-size:11px;
                    font-weight:700;
                    font-family:inherit;
                    border-radius:8px;
                    transition:all 0.15s ease;
                    line-height:1.2;
                    background:${activeTender === t.id ? "var(--ink, #18181b)" : "var(--surface, #ffffff)"};
                    color:${activeTender === t.id ? "#ffffff" : "var(--ink, #1e293b)"};
                    box-shadow:${activeTender === t.id ? "0 2px 5px rgba(0,0,0,0.18)" : "0 1px 2px rgba(0,0,0,0.05)"};
                  "
                  type="button"
                >
                  ${t.label}
                </button>
              `).join("")}
            </div>

            <!-- Cash Assistant Row (§76–§80) -->
            ${activeTender === "CASH" && grandTotal > 0 ? `
              <div style="background:var(--surface-sunken);padding:8px 10px;border-radius:8px;margin-bottom:8px;border:1px solid var(--line);">
                <div style="display:flex;gap:6px;margin-bottom:6px;flex-wrap:wrap;">
                  <button class="pos-service-mode-btn" data-quick-cash="${grandTotal}" style="font-size:11px;padding:3px 8px;">Exact</button>
                  <button class="pos-service-mode-btn" data-quick-cash="500" style="font-size:11px;padding:3px 8px;">₹500</button>
                  <button class="pos-service-mode-btn" data-quick-cash="1000" style="font-size:11px;padding:3px 8px;">₹1,000</button>
                  <button class="pos-service-mode-btn" data-quick-cash="2000" style="font-size:11px;padding:3px 8px;">₹2,000</button>
                </div>
                <div style="display:flex;justify-content:space-between;align-items:center;font-size:12px;">
                  <span>Received: <strong>₹${cashReceivedAmount || grandTotal}</strong></span>
                  <span style="color:var(--success);font-weight:800;">Change: ₹${Math.max(0, (cashReceivedAmount || grandTotal) - grandTotal)}</span>
                </div>
              </div>
            ` : ""}

            <!-- Card type decides the surcharge -->
            ${activeTender === "CARD" && grandTotal > 0 ? `
              <div style="background:var(--surface-sunken);padding:8px 10px;border-radius:8px;margin-bottom:8px;border:1px solid var(--line);">
                <label for="pos-card-type-select" style="font-size:11px;font-weight:700;display:block;margin-bottom:2px;color:var(--ink);">Card type</label>
                <select id="pos-card-type-select" class="z-input z-select" style="width:100%;font-size:11.5px;padding:4px 8px;">
                  <option value="DOMESTIC" ${activeCardType === "DOMESTIC" ? "selected" : ""}>Debit card (no surcharge)</option>
                  <option value="CREDIT" ${activeCardType === "CREDIT" ? "selected" : ""}>Credit card (+1% surcharge)</option>
                  <option value="INTERNATIONAL" ${activeCardType === "INTERNATIONAL" ? "selected" : ""}>International card (+2.5% surcharge)</option>
                </select>
                <div style="font-size:11px;color:var(--muted);margin-top:4px;">Charge ₹${money(grandTotal)} on your card machine, then complete the sale.</div>
              </div>
            ` : ""}

            <!-- Customer Wallet SMS OTP Assistant Row (F234, F236) -->
            ${activeTender === "WALLET" && grandTotal > 0 ? `
              <div style="background:var(--surface-sunken);padding:8px 10px;border-radius:8px;margin-bottom:8px;border:1px solid var(--line);">
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
                  <span style="font-size:11.5px;font-weight:700;color:var(--ink);">👛 Loyalty Wallet Redemption:</span>
                  <span style="font-size:10.5px;color:var(--muted);">4-Digit SMS OTP Challenge</span>
                </div>
                ${!activeCustomer ? `
                  <div style="display:flex;justify-content:space-between;align-items:center;padding:6px 8px;background:var(--surface);border-radius:6px;border:1px dashed var(--line);">
                    <span style="font-size:11px;color:var(--muted);">Attach a customer profile to redeem wallet credits.</span>
                    <button class="z-btn z-btn-sm z-btn-primary" id="pos-wallet-attach-btn" type="button" style="font-size:11px;padding:2px 8px;font-weight:700;">👤 Attach</button>
                  </div>
                ` : `
                  <div style="display:flex;flex-direction:column;gap:6px;">
                    <div style="display:flex;justify-content:space-between;align-items:center;font-size:11.5px;">
                      <span>Available Balance: <strong style="color:var(--success);">₹${((activeCustomer.walletBalancePaise || 0) / 100).toFixed(2)}</strong></span>
                      <span>Deduction: <strong style="color:var(--ink);">₹${grandTotal.toFixed(2)}</strong></span>
                    </div>
                    <div style="display:flex;justify-content:space-between;align-items:center;padding-top:4px;border-top:1px dashed var(--line);">
                      ${isWalletOtpVerified ? `
                        <span style="font-size:11px;color:var(--success);font-weight:800;display:inline-flex;align-items:center;gap:4px;">
                          ✅ SMS OTP Verified & Authorized
                        </span>
                        <span class="z-badge" style="font-size:9.5px;background:var(--success);color:#ffffff;">READY</span>
                      ` : `
                        <span style="font-size:11px;color:var(--muted);">Security Challenge Required</span>
                        <button class="z-btn z-btn-sm z-btn-secondary" id="pos-wallet-otp-challenge-btn" type="button" style="font-size:11px;padding:3px 8px;font-weight:700;color:var(--bronze-600);">
                          🔐 Verify 4-Digit OTP
                        </button>
                      `}
                    </div>
                  </div>
                `}
              </div>
            ` : ""}


            <!-- Action Buttons Grid: Preview, Save, and Save & Print with Duplicate-Lock -->
            <div style="display:grid;grid-template-columns:1fr 1fr 1.6fr;gap:6px;">
              <button class="z-btn z-btn-secondary" id="preview-receipt-btn" ${!cart.length || (grandTotal <= 0 && !isZeroCollectMode) ? "disabled" : ""} style="padding:10px 4px;font-size:12px;font-weight:700;min-height:46px;border-radius:8px;" type="button">
                👁️ Preview
              </button>
              <button class="z-btn z-btn-secondary" id="pos-save-only-btn" ${!cart.length || (grandTotal <= 0 && !isZeroCollectMode) || isPaymentInProgress ? "disabled" : ""} style="padding:10px 4px;font-size:12px;font-weight:700;min-height:46px;border-radius:8px;" type="button">
                💾 Save
              </button>
              <button class="z-btn z-btn-primary" id="process-charge-btn" ${!cart.length || (grandTotal <= 0 && !isZeroCollectMode) || isPaymentInProgress ? "disabled" : ""} style="padding:10px 6px;font-size:12.5px;font-weight:800;min-height:46px;border-radius:8px;box-shadow:0 2px 6px rgba(0,0,0,0.15);" type="button">
                ${isPaymentInProgress ? "Finalizing…" : (isZeroCollectMode ? `🎁 Finalize ${activeServiceMode === 'STAFF_MEAL' ? 'Staff Meal' : 'Complimentary'}` : `⚡ Save & Print ₹${money(grandTotal)}`)}
              </button>
            </div>
          </div>
        </div>
      </div>


      <!-- Mobile Sticky Ticket Summary Bar (§107, §108) -->
      <div id="pos-mobile-ticket-bar" style="display:none;position:fixed;bottom:0;left:0;right:0;background:var(--surface);border-top:2px solid var(--bronze-500);padding:10px 16px;z-index:90;box-shadow:0 -4px 16px rgba(0,0,0,0.15);justify-content:space-between;align-items:center;">
        <div>
          <strong style="font-size:14px;color:var(--ink);display:block;">${totalItemCount} items · ₹${money(grandTotal)}</strong>
          <span style="font-size:11px;color:var(--muted);">${activeServiceMode}</span>
        </div>
        <button class="z-btn z-btn-sm z-btn-primary" id="mobile-view-ticket-btn" style="padding:6px 14px;font-weight:800;font-size:13px;" type="button">
          View Ticket 🛒
        </button>
      </div>
    </div>
  `;
}

// -----------------------------------------------------------------------------
// PAST ORDERS & SALES HISTORY SUBVIEW (§91–§97)
// -----------------------------------------------------------------------------
function renderPastOrdersView() {
  const stats = pastOrdersStats || {
    today: { orderCount: 0, grossSalesPaisa: 0, netSalesPaisa: 0, averageBillPaisa: 0 },
    thisMonth: { orderCount: 0, grossSalesPaisa: 0, netSalesPaisa: 0, averageBillPaisa: 0 },
    thisYear: { orderCount: 0, grossSalesPaisa: 0, netSalesPaisa: 0, averageBillPaisa: 0 },
    currentFY: { label: "FY 2026-27", orderCount: 0, grossSalesPaisa: 0, netSalesPaisa: 0, averageBillPaisa: 0 },
  };

  const isMaster = state.role === ROLES.MASTER || state.role === ROLES.OWNER;

  return `
    <div class="page-enter past-orders-workspace" style="display:flex;flex-direction:column;gap:16px;">
      <!-- Header -->
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
        <div>
          <h1 class="page-title" style="font-size:20px;font-weight:800;margin:0 0 2px;color:var(--ink);">Past Orders & Sales History</h1>
          <p style="font-size:12.5px;color:var(--muted);margin:0;">Authoritative transaction audit, thermal receipt reprint, refunds, and daily close records.</p>
        </div>
        <div style="display:flex;gap:8px;">
          <button class="z-btn z-btn-sm z-btn-primary" id="back-to-pos-btn" style="font-size:12.5px;padding:6px 14px;font-weight:700;" type="button">
            ⬅ Return to Live POS
          </button>
        </div>
      </div>

      <!-- 4 Primary KPI Summary Cards -->
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px;">
        <div class="z-card" style="padding:14px;border-left:4px solid var(--bronze-500);background:var(--surface);">
          <span style="font-size:11px;color:var(--muted);font-weight:700;text-transform:uppercase;">Orders Today</span>
          <div style="display:flex;justify-content:space-between;align-items:baseline;margin-top:4px;">
            <strong style="font-size:22px;font-family:var(--font-mono);color:var(--ink);">${stats.today.orderCount}</strong>
            <span style="font-size:13px;font-weight:700;color:var(--bronze-600);">₹${(stats.today.netSalesPaisa / 100).toLocaleString("en-IN")}</span>
          </div>
          <span style="font-size:10.5px;color:var(--muted);margin-top:2px;display:block;">Avg Bill: ₹${(stats.today.averageBillPaisa / 100).toFixed(0)}</span>
        </div>

        <div class="z-card" style="padding:14px;border-left:4px solid var(--mint-500);background:var(--surface);">
          <span style="font-size:11px;color:var(--muted);font-weight:700;text-transform:uppercase;">Orders This Month</span>
          <div style="display:flex;justify-content:space-between;align-items:baseline;margin-top:4px;">
            <strong style="font-size:22px;font-family:var(--font-mono);color:var(--ink);">${stats.thisMonth.orderCount}</strong>
            <span style="font-size:13px;font-weight:700;color:var(--mint-600);">₹${(stats.thisMonth.netSalesPaisa / 100).toLocaleString("en-IN")}</span>
          </div>
          <span style="font-size:10.5px;color:var(--muted);margin-top:2px;display:block;">Avg Bill: ₹${(stats.thisMonth.averageBillPaisa / 100).toFixed(0)}</span>
        </div>

        <div class="z-card" style="padding:14px;border-left:4px solid var(--lavender-500);background:var(--surface);">
          <span style="font-size:11px;color:var(--muted);font-weight:700;text-transform:uppercase;">Orders This Year</span>
          <div style="display:flex;justify-content:space-between;align-items:baseline;margin-top:4px;">
            <strong style="font-size:22px;font-family:var(--font-mono);color:var(--ink);">${stats.thisYear.orderCount}</strong>
            <span style="font-size:13px;font-weight:700;color:var(--ink-700);">₹${(stats.thisYear.netSalesPaisa / 100).toLocaleString("en-IN")}</span>
          </div>
          <span style="font-size:10.5px;color:var(--muted);margin-top:2px;display:block;">Avg Bill: ₹${(stats.thisYear.averageBillPaisa / 100).toFixed(0)}</span>
        </div>

        <div class="z-card" style="padding:14px;border-left:4px solid var(--amber-500);background:var(--surface);">
          <span style="font-size:11px;color:var(--muted);font-weight:700;text-transform:uppercase;">Current ${stats.currentFY.label}</span>
          <div style="display:flex;justify-content:space-between;align-items:baseline;margin-top:4px;">
            <strong style="font-size:22px;font-family:var(--font-mono);color:var(--ink);">${stats.currentFY.orderCount}</strong>
            <span style="font-size:13px;font-weight:700;color:var(--amber-700);">₹${(stats.currentFY.netSalesPaisa / 100).toLocaleString("en-IN")}</span>
          </div>
          <span style="font-size:10.5px;color:var(--muted);margin-top:2px;display:block;">Avg Bill: ₹${(stats.currentFY.averageBillPaisa / 100).toFixed(0)}</span>
        </div>
      </div>

      <!-- Navigation Tabs for Past Orders -->
      <div style="display:flex;gap:6px;border-bottom:1px solid var(--line);padding-bottom:6px;">
        ${[
          { id: "ORDERS", label: "📜 Orders Register" },
          { id: "CALENDAR", label: "📅 Sales Calendar" },
        ].map((tab) => `
          <button class="z-btn z-btn-sm ${pastOrdersTab === tab.id ? "z-btn-primary" : "z-btn-ghost"}" data-past-tab="${tab.id}" style="font-size:12px;padding:5px 12px;font-weight:600;" type="button">
            ${tab.label}
          </button>
        `).join("")}
      </div>

      ${pastOrdersTab === "CALENDAR" ? renderSalesCalendarSubTab() : renderPastOrdersListSubTab(isMaster)}
    </div>
  `;
}

function renderPastOrdersListSubTab(isMaster) {
  const filtered = pastOrdersList.filter((o) => {
    const matchesSearch = !pastOrdersSearch ||
      (o.billId && o.billId.toLowerCase().includes(pastOrdersSearch.toLowerCase())) ||
      (o.invoiceNumber && o.invoiceNumber.toLowerCase().includes(pastOrdersSearch.toLowerCase())) ||
      (o.customerName && o.customerName.toLowerCase().includes(pastOrdersSearch.toLowerCase())) ||
      (o.tableNumber && o.tableNumber.toLowerCase().includes(pastOrdersSearch.toLowerCase()));
    const matchesStatus = pastOrdersStatus === "ALL" || o.status === pastOrdersStatus;
    return matchesSearch && matchesStatus;
  });

  return `
    <div class="z-card" style="padding:16px;display:flex;flex-direction:column;gap:12px;background:var(--surface);border:1px solid var(--line);">
      <!-- Filter Bar -->
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
        <div style="display:flex;gap:8px;flex:1;min-width:240px;">
          <input type="text" id="past-orders-search" class="z-input" placeholder="Search by Bill #, Invoice #, Table or Customer..." value="${escapeHtml(pastOrdersSearch)}" style="font-size:12.5px;padding:5px 10px;" />
        </div>
        <div style="display:flex;gap:6px;align-items:center;">
          <input type="text" id="pos-barcode-lookup-input" class="z-input" placeholder="Scan Barcode / QR..." style="font-size:12px;padding:5px 8px;width:190px;font-family:var(--font-mono);" />
          <button class="z-btn z-btn-sm z-btn-secondary" id="pos-barcode-lookup-btn" type="button" style="font-size:11.5px;font-weight:700;padding:5px 10px;">
            🔍 Scan
          </button>
        </div>
        <div style="display:flex;gap:6px;">
          <select id="past-orders-status-filter" class="z-input z-select" style="font-size:12px;padding:4px 8px;">
            <option value="ALL" ${pastOrdersStatus === "ALL" ? "selected" : ""}>All Statuses</option>
            <option value="COMPLETED" ${pastOrdersStatus === "COMPLETED" ? "selected" : ""}>Completed</option>
            <option value="PARTIALLY_REFUNDED" ${pastOrdersStatus === "PARTIALLY_REFUNDED" ? "selected" : ""}>Partially Refunded</option>
            <option value="REFUNDED" ${pastOrdersStatus === "REFUNDED" ? "selected" : ""}>Refunded</option>
            <option value="VOIDED" ${pastOrdersStatus === "VOIDED" ? "selected" : ""}>Voided</option>
          </select>
        </div>
      </div>

      <!-- Orders Table -->
      <div style="overflow-x:auto;">
        <table class="z-data-table" style="width:100%;font-size:12px;">
          <thead>
            <tr>
              <th>Bill / Invoice #</th>
              <th>Date & Time</th>
              <th>Service Mode</th>
              <th>Table / Token</th>
              <th>Items</th>
              <th style="text-align:right;">Gross</th>
              <th style="text-align:right;">Net Paid</th>
              <th>Tender</th>
              <th>Status</th>
              <th style="text-align:right;">Actions</th>
            </tr>
          </thead>
          <tbody>
            ${filtered.length ? filtered.map((o) => `
              <tr>
                <td>
                  <strong style="font-family:var(--font-mono);color:var(--ink);">${o.invoiceNumber || o.billId}</strong>
                </td>
                <td style="color:var(--muted);">${new Date(o.createdAt || Date.now()).toLocaleDateString("en-IN", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</td>
                <td><span class="z-badge z-badge-dark" style="font-size:10px;">${o.serviceMode || o.orderType || "QUICK_SALE"}</span></td>
                <td>${o.tableNumber || o.tableToken || "Counter"}</td>
                <td>${o.lineItems?.length || 1} items</td>
                <td style="text-align:right;font-family:var(--font-mono);">₹${((o.subtotalPaisa + (o.taxPaisa || 0)) / 100).toFixed(0)}</td>
                <td style="text-align:right;font-family:var(--font-mono);font-weight:800;color:var(--ink);">₹${(o.totalPaisa / 100).toFixed(0)}</td>
                <td><span class="z-badge" style="font-size:10px;">${o.paymentMethod || "CASH"}</span></td>
                <td>
                  <span class="z-badge ${o.status === "COMPLETED" ? "success" : o.status === "REFUNDED" ? "danger" : o.status === "VOIDED" ? "danger" : "warning"}" style="font-size:9.5px;">
                    ${o.status}
                  </span>
                </td>
                <td style="text-align:right;">
                  <div style="display:flex;gap:3px;justify-content:flex-end;">
                    <button class="z-btn z-btn-sm z-btn-ghost" data-inspect-bill="${o.billId}" style="padding:2px 5px;font-size:11px;" title="View 360 Detail" type="button">👁️</button>
                    <button class="z-btn z-btn-sm z-btn-ghost" data-reprint-bill="${o.billId}" style="padding:2px 5px;font-size:11px;" title="Reprint Receipt" type="button">🖨️</button>
                    ${o.status === "SAVED" ? `
                      <button class="z-btn z-btn-sm z-btn-ghost" data-split-bill="${o.billId}" style="padding:2px 5px;font-size:11px;color:var(--bronze-600);" title="Split Bill" type="button">✂️</button>
                    ` : ""}
                    ${o.status === "COMPLETED" && o.paymentStatus !== "REFUNDED" ? `
                      <button class="z-btn z-btn-sm z-btn-ghost" data-refund-bill="${o.billId}" style="padding:2px 5px;font-size:11px;color:var(--danger);" title="Issue Refund" type="button">↩️</button>
                    ` : ""}
                    ${(isMaster || state.role === ROLES.CAFE_ADMIN) && o.status === "COMPLETED" ? `
                      <button class="z-btn z-btn-sm z-btn-ghost" data-void-bill="${o.billId}" style="padding:2px 5px;font-size:11px;color:var(--danger);" title="Void Bill" type="button">🚫</button>
                    ` : ""}
                  </div>
                </td>
              </tr>
            `).join("") : `
              <tr>
                <td colspan="10" style="text-align:center;padding:30px;color:var(--muted);">No matching past orders found.</td>
              </tr>
            `}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

function renderSalesCalendarSubTab() {
  const days = salesCalendarData?.days || [];
  return `
    <div class="z-card" style="padding:16px;display:flex;flex-direction:column;gap:12px;background:var(--surface);border:1px solid var(--line);">
      <h3 style="font-size:15px;font-weight:700;margin:0;color:var(--ink);">Daily Sales Matrix</h3>
      <p style="font-size:12px;color:var(--muted);margin:0;">Aggregated sales count and revenue per operational business date.</p>

      <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:8px;margin-top:8px;">
        ${days.length ? days.map((d) => `
          <div class="z-card" style="padding:10px;background:var(--surface-sunken);border:1px solid var(--line);text-align:center;">
            <span style="font-size:10.5px;font-weight:700;color:var(--muted);display:block;">${d.date}</span>
            <strong style="font-size:16px;font-family:var(--font-mono);color:var(--ink);display:block;margin:2px 0;">${d.orderCount} orders</strong>
            <span style="font-size:12.5px;font-weight:700;color:var(--bronze-600);">₹${(d.netSalesPaisa / 100).toLocaleString("en-IN")}</span>
          </div>
        `).join("") : `
          <div style="grid-column:1/-1;text-align:center;padding:30px;color:var(--muted);">No sales recorded for this month yet.</div>
        `}
      </div>
    </div>
  `;
}

function renderKdsView() {
  const stations = [
    { id: 'ALL', label: 'All Stations' },
    ...(Array.isArray(kdsStationsList) && kdsStationsList.length > 0
      ? kdsStationsList.map((s) => ({
          id: s.code,
          label: s.isExpediter ? `📋 ${s.name}` : (s.code.includes('HOT') ? `🔥 ${s.name}` : s.code.includes('BEV') ? `☕ ${s.name}` : s.code.includes('BAKE') ? `🥐 ${s.name}` : s.code.includes('DESSERT') ? `🍨 ${s.name}` : `🍳 ${s.name}`),
        }))
      : [
          { id: 'HOT_KITCHEN', label: '🔥 Hot Kitchen' },
          { id: 'BEVERAGE_BAR', label: '☕ Beverage Bar' },
          { id: 'BAKERY_COLD', label: '🥐 Bakery & Cold' },
          { id: 'DESSERT', label: '🍨 Dessert' },
          { id: 'EXPEDITER', label: '📋 Expediter' },
        ]),
  ];

  const tickets = kdsTicketsList || [];
  const activeCount = tickets.filter(t => t.status === 'RECEIVED' || t.status === 'PREPARING').length;
  const readyCount = tickets.filter(t => t.status === 'READY').length;
  const overdueCount = tickets.filter(t => t.isOverdue).length;

  return `
    <div class="page-enter kds-workspace" style="display:flex;flex-direction:column;gap:16px;">
      <!-- KDS Header -->
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
        <div>
          <div style="display:flex;align-items:center;gap:10px;">
            <h1 class="page-title" style="font-size:20px;font-weight:800;margin:0;color:var(--ink);">Kitchen Display System (KDS)</h1>
            <span class="z-badge" style="background:rgba(217,119,6,0.15);color:#d97706;font-weight:700;font-size:11px;padding:3px 8px;border-radius:6px;">Station Line Cook</span>
          </div>
          <p style="font-size:12.5px;color:var(--muted);margin:2px 0 0;">Live order routing, prep timers, allergen alerts & station bump progression.</p>
        </div>
        <div style="display:flex;align-items:center;gap:8px;">
          <button class="z-btn z-btn-sm z-btn-secondary" id="kds-refresh-btn" type="button" style="font-weight:700;">🔄 Refresh</button>
          <button class="z-btn z-btn-sm z-btn-primary" id="back-to-pos-from-kds-btn" style="font-size:12.5px;padding:6px 14px;font-weight:700;" type="button">
            ⬅ Return to Live POS
          </button>
        </div>
      </div>

      <!-- Station Filter Pills & Metrics -->
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;background:var(--surface);padding:10px 14px;border-radius:10px;border:1px solid var(--line);">
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          ${stations.map(st => `
            <button class="z-btn z-btn-sm ${kdsStationFilter === st.id ? 'z-btn-primary' : 'z-btn-ghost'}" data-kds-station="${st.id}" style="font-size:12px;font-weight:700;" type="button">
              ${st.label}
            </button>
          `).join('')}
        </div>
        <div style="display:flex;gap:12px;align-items:center;font-size:12px;font-weight:700;">
          <span style="color:var(--ink);">Active: <strong>${activeCount}</strong></span>
          <span style="color:var(--mint, #10b981);">Ready: <strong>${readyCount}</strong></span>
          ${overdueCount > 0 ? `<span style="color:var(--coral, #ef4444);background:rgba(239,68,68,0.1);padding:2px 8px;border-radius:6px;">⚠️ ${overdueCount} Overdue</span>` : ''}
        </div>
      </div>

      <!-- KDS Ticket Grid -->
      <div style="display:grid;grid-template-columns:repeat(auto-fill, minmax(280px, 1fr));gap:14px;align-items:start;">
        ${tickets.length === 0 ? `
          <div style="grid-column:1/-1;text-align:center;padding:60px 20px;color:var(--muted);background:var(--surface);border-radius:10px;border:1px dashed var(--line);">
            <div style="font-size:36px;margin-bottom:8px;">✅</div>
            <div style="font-size:16px;font-weight:700;color:var(--ink);">All Orders Cleared</div>
            <div style="font-size:13px;margin-top:4px;">No pending kitchen tickets for station <strong>${kdsStationFilter}</strong>.</div>
          </div>
        ` : tickets.map(ticket => {
          const ageMin = Math.floor((ticket.ticketAgeSeconds || 0) / 60);
          const isOverdue = ticket.isOverdue || ageMin > (ticket.targetPrepTimeMinutes || 15);
          const timerColor = isOverdue ? '#ef4444' : ageMin >= 10 ? '#f59e0b' : '#10b981';
          const statusBg = ticket.status === 'READY' ? 'rgba(16,185,129,0.15)' : ticket.status === 'PREPARING' ? 'rgba(245,158,11,0.15)' : 'rgba(59,130,246,0.15)';
          const statusColor = ticket.status === 'READY' ? '#10b981' : ticket.status === 'PREPARING' ? '#d97706' : '#2563eb';

          return `
            <div class="z-card z-card-pad kds-ticket-card" style="padding:14px;background:var(--surface);border:1.5px solid ${isOverdue ? '#ef4444' : 'var(--line)'};border-radius:10px;display:flex;flex-direction:column;gap:10px;">
              <!-- Ticket Header -->
              <div style="display:flex;justify-content:space-between;align-items:flex-start;">
                <div>
                  <div style="font-size:14px;font-weight:800;color:var(--ink);">${escapeHtml(ticket.ticketId)}</div>
                  <div style="font-size:11px;color:var(--muted);font-weight:600;">
                    ${ticket.tableNumber ? `Table: ${escapeHtml(ticket.tableNumber)}` : ticket.orderNumber ? `Order: ${escapeHtml(ticket.orderNumber)}` : 'Takeaway'} · ${ticket.diningOption}
                  </div>
                </div>
                <div style="text-align:right;">
                  <span style="font-size:11.5px;font-weight:800;color:${timerColor};background:rgba(0,0,0,0.05);padding:3px 6px;border-radius:4px;display:inline-block;">
                    ⏱️ ${ageMin}m
                  </span>
                  <div style="margin-top:4px;">
                    <span style="font-size:10px;font-weight:800;color:${statusColor};background:${statusBg};padding:2px 6px;border-radius:4px;text-transform:uppercase;">
                      ${ticket.status}
                    </span>
                  </div>
                </div>
              </div>

              <!-- Station Tag & Rush indicator -->
              <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
                <span style="font-size:10.5px;font-weight:700;padding:2px 6px;border-radius:4px;background:var(--surface-sunken);color:var(--ink);">
                  📍 ${ticket.prepStation}
                </span>
                ${ticket.priority === 'RUSH' || ticket.priority === 'VIP' ? `
                  <span style="font-size:10px;font-weight:800;background:#ef4444;color:#fff;padding:2px 6px;border-radius:4px;">
                    🔥 ${ticket.priority}
                  </span>
                ` : ''}
              </div>

              <!-- Items Checklist -->
              <div style="display:flex;flex-direction:column;gap:6px;border-top:1px solid var(--line);border-bottom:1px solid var(--line);padding:8px 0;">
                ${(ticket.items || []).map((it, idx) => {
                  const isDone = it.status === 'COMPLETED';
                  return `
                    <div style="display:flex;justify-content:space-between;align-items:flex-start;font-size:12.5px;opacity:${it.isVoided ? '0.4' : '1'};text-decoration:${it.isVoided ? 'line-through' : isDone ? 'line-through' : 'none'};">
                      <div style="display:flex;gap:6px;align-items:baseline;">
                        <strong style="color:var(--ink);min-width:20px;">${it.quantity}x</strong>
                        <div>
                          <span style="color:${isDone ? 'var(--muted)' : 'var(--ink)'};font-weight:600;">${escapeHtml(it.name)}</span>
                          ${it.variant ? `<span style="font-size:10.5px;color:var(--muted);display:block;">${escapeHtml(it.variant)}</span>` : ''}
                          ${it.itemNotes ? `<span style="font-size:10.5px;color:#d97706;font-weight:700;display:block;">⚠️ ${escapeHtml(it.itemNotes)}</span>` : ''}
                          ${Array.isArray(it.allergens) && it.allergens.length ? `<span style="font-size:10px;background:rgba(239,68,68,0.12);color:#dc2626;padding:1px 4px;border-radius:3px;font-weight:700;">Allergen: ${it.allergens.join(', ')}</span>` : ''}
                        </div>
                      </div>
                      ${!it.isVoided ? `
                        <button class="z-btn z-btn-xs ${isDone ? 'z-btn-secondary' : 'z-btn-ghost'}" data-bump-item="${ticket.ticketId}" data-item-idx="${idx}" style="font-size:10.5px;padding:2px 6px;" type="button">
                          ${isDone ? '✓ Done' : '○ Mark'}
                        </button>
                      ` : '<span style="font-size:10px;color:#ef4444;font-weight:700;">VOID</span>'}
                    </div>
                  `;
                }).join('')}
              </div>

              <!-- Ticket Bottom Controls -->
              <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                ${ticket.status === 'RECEIVED' ? `
                  <button class="z-btn z-btn-sm z-btn-primary" data-bump-ticket="${ticket.ticketId}" data-next-status="PREPARING" style="flex:1;font-weight:700;" type="button">
                    ▶ Start Prep
                  </button>
                ` : ticket.status === 'PREPARING' ? `
                  <button class="z-btn z-btn-sm z-btn-success" data-bump-ticket="${ticket.ticketId}" data-next-status="READY" style="flex:1;font-weight:700;background:#10b981;color:#fff;" type="button">
                    ✓ Mark Ready
                  </button>
                ` : ticket.status === 'READY' ? `
                  <button class="z-btn z-btn-sm z-btn-secondary" data-bump-ticket="${ticket.ticketId}" data-next-status="COLLECTED" style="flex:1;font-weight:700;" type="button">
                    📦 Collected / Dispatched
                  </button>
                ` : ''}
              </div>
            </div>
          `;
        }).join('')}
      </div>
    </div>
  `;
}

// -----------------------------------------------------------------------------
// EVENT WIRING & INTERACTION LOGIC
// -----------------------------------------------------------------------------
export async function wirePOS(root) {
  // Load menu catalogue first — independent of other API calls so a failure in
  // bills/stats/session endpoints never prevents the product grid from loading.
  try {
    await loadMenuCatalogue();
  } catch (e) {
    console.warn("[POS] Failed to load menu catalogue:", e.message);
  }

  // Restore any draft cart persisted for this café so a page refresh does not
  // lose items the cashier has added but not yet held or committed.
  try {
    const draftCart = loadCartDraft();
    if (draftCart && draftCart.length > 0) {
      cart = draftCart;
    }
  } catch (e) {
    console.warn("[POS] Failed to restore draft cart:", e.message);
  }

  // Load background operational data exactly once per mount
  try {
    const statsRes = await apiGet("/bills/history/stats");
    if (statsRes?.data) pastOrdersStats = statsRes.data;

    const listRes = await apiGet("/bills?limit=50");
    if (listRes?.data?.bills) pastOrdersList = listRes.data.bills;

    const openRes = await apiGet("/bills/tickets/open");
    if (openRes?.data?.tickets) openTicketsList = openRes.data.tickets;

    const sessionRes = await apiGet("/bills/register/session/current");
    if (sessionRes?.data) activeRegisterSession = sessionRes.data;

    // REC-13: Fetch pending offline sales count from IndexedDB
    const cafeId = resolvePosCafeId();
    _offlinePendingCount = await offlineManager.getPendingCount(cafeId);

    // A011, F339: Exit Synchronization Safety Prompt
    if (typeof window !== "undefined" && !window._exitSyncSafetyRegistered) {
      window._exitSyncSafetyRegistered = true;
      window.addEventListener("beforeunload", (e) => {
        if (_offlinePendingCount > 0) {
          e.preventDefault();
          e.returnValue = "You have unsynced sales in local storage. Synchronize before closing the terminal.";
          return e.returnValue;
        }
      });
    }

    // Load this café's real dining tables so table selection, shifts and merges
    // reference persisted tableIds instead of hard-coded labels.
    await loadPosTables();
    const tablePickerEl = root.querySelector("#pos-table-picker");
    if (tablePickerEl) {
      tablePickerEl.innerHTML = posTableOptionsHtml();
      tablePickerEl.value = activeTableId;
    }
  } catch (e) {
    console.warn("POS background data load notice:", e.message);
  }

  // REC-13: Subscribe to offlineManager events for real-time queue badge & connectivity
  offlineManager.subscribe(async ({ pendingCount, isOnline }) => {
    _offlinePendingCount = pendingCount;
    const badge = root.querySelector("#pos-offline-badge");
    const syncBtn = root.querySelector("#pos-sync-queue-btn");
    if (badge) {
      badge.style.background = _offlinePendingCount > 0 ? "rgba(245,158,11,0.15)" : (isOnline ? "rgba(16,185,129,0.12)" : "rgba(239,68,68,0.15)");
      badge.style.color = _offlinePendingCount > 0 ? "#b45309" : (isOnline ? "#059669" : "#dc2626");
      badge.textContent = _offlinePendingCount > 0 ? `⚠️ Offline — ${_offlinePendingCount} waiting to sync` : (isOnline ? "🟢 Online" : "🔴 Offline");
    }
    if (syncBtn) {
      syncBtn.style.display = _offlinePendingCount > 0 ? "inline-flex" : "none";
      syncBtn.textContent = `🔄 Sync Pending (${_offlinePendingCount})`;
    }
  });

  // Re-render now that menu catalogue and tables are loaded so the POS grid
  // displays real products instead of the empty "No Menu Products Configured" state.
  // refreshPOSView also re-wires event listeners on the freshly rendered DOM.
  // Wrapped in try/catch so a render error never crashes the whole page mount.
  try {
    refreshPOSView(root);
  } catch (e) {
    console.warn("[POS] Initial render failed:", e.message);
  }
}

/**
 * Load the POS menu catalogue from the database via /api/v1/menu/items.
 * Replaces the previously empty hardcoded _menuCatalogue array so the
 * POS product grid displays real, live menu items.
 */
async function loadMenuCatalogue() {
  try {
    const cafeId = resolvePosCafeId();
    const res = await apiGet(`/menu/items?limit=500&status=ACTIVE${cafeId ? `&cafeId=${encodeURIComponent(cafeId)}` : ""}`, { bypassCache: true });
    const items = res?.items || res?.data?.items || res?.data || [];
    if (!Array.isArray(items)) return;

    _menuCatalogue = items.map((it) => ({
      id: it.menuItemId || it.id || it.itemCode || "",
      name: it.name || "",
      category: it.subcategory === "COMBO" ? "COMBO" : it.category || "",
      code: it.plu || it.itemCode || it.menuItemId || "",
      price: Number(it.currentPricePaisa ?? it.price * 100 ?? 0) / 100,
      taxRatePercent: it.taxRatePercent ?? 5,
      foodType: it.foodType || "Veg",
      isAvailable: it.isAvailable !== false,
      soldOutReason: it.soldOutReason || "",
      allowDecimalQuantity: Boolean(it.allowDecimalQuantity),
      variants: (it.variants || []).filter((v) => v.isAvailable !== false),
      modifierGroups: it.modifierGroups || [],
      comboGroups: it.comboGroups || [],
      hasModifiers: Boolean(it.hasModifiers),
    }));

    if (_menuCatalogue.length > 0) {
      console.log(`[POS] Loaded ${_menuCatalogue.length} menu items from database`);
    }
  } catch (e) {
    console.warn("[POS] Failed to load menu catalogue:", e.message);
    // _menuCatalogue stays empty; POS renders "No Menu Products Configured"
  }

  // Beforeunload warning: prevent losing draft cart on accidental refresh
  if (typeof window !== "undefined") {
    const handler = (e) => {
      if (cart.length > 0) {
        e.preventDefault();
        e.returnValue = "";
        return e.returnValue;
      }
    };
    window.addEventListener("beforeunload", handler);
    // Clean up listener when page is hidden/navigated away normally
    window.addEventListener("pagehide", () => {
      window.removeEventListener("beforeunload", handler);
    });
  }
}

function wirePOSEventListeners(root) {
  // Keyboard shortcut listener: Ctrl+K or F2 focuses search
  const handleKeydown = (e) => {
    if ((e.ctrlKey && e.key === "k") || e.key === "F2") {
      e.preventDefault();
      const s = root.querySelector("#pos-menu-search");
      if (s) s.focus();
    }
  };
  window.addEventListener("keydown", handleKeydown, { once: true });

  // REC-13 / CTL-08: Sync Pending Offline Sales Button
  const syncQueueBtn = root.querySelector("#pos-sync-queue-btn");
  if (syncQueueBtn) {
    syncQueueBtn.addEventListener("click", async () => {
      const cafeId = resolvePosCafeId();
      if (!cafeId) {
        showToast("Select a café before syncing offline queue.", "danger");
        return;
      }
      syncQueueBtn.disabled = true;
      syncQueueBtn.textContent = "⏳ Syncing…";
      showToast("Syncing offline POS queue…", "info");
      try {
        const res = await offlineManager.syncNow(apiPost, cafeId);
        if (res.syncedCount > 0) {
          showToast(`Synced ${res.syncedCount} offline sale(s) to server. Exactly-once confirmed.`, "mint");
        } else if (res.conflictCount > 0) {
          showToast(`${res.conflictCount} sale(s) require conflict review (pricing / café governance).`, "warning");
        } else if (res.authRequiredCount > 0) {
          showToast("Authentication required to sync queue. Please sign in.", "error");
        } else {
          showToast("No pending offline sales to sync.", "info");
        }
      } catch (err) {
        showToast(err.message || "Failed to sync offline queue.", "error");
      } finally {
        _offlinePendingCount = await offlineManager.getPendingCount(cafeId);
        syncQueueBtn.disabled = false;
        refreshPOSView(root);
      }
    });
  }

  // Subview toggle
  const pastOrdersBtn = root.querySelector("#view-past-orders-btn");
  if (pastOrdersBtn) {
    pastOrdersBtn.addEventListener("click", () => {
      activeMainView = "PAST_ORDERS";
      refreshPOSView(root);
    });
  }

  const backToPosBtn = root.querySelector("#back-to-pos-btn");
  if (backToPosBtn) {
    backToPosBtn.addEventListener("click", () => {
      activeMainView = "POS";
      refreshPOSView(root);
    });
  }


  root.querySelectorAll("[data-bump-ticket]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const ticketId = btn.dataset.bumpTicket;
      const targetStatus = btn.dataset.nextStatus;
      try {
        await apiPost(`/kds/tickets/${ticketId}/bump`, { targetStatus });
        showToast(`Ticket ${ticketId} bumped to ${targetStatus}`, "success");
        const res = await apiGet(`/kds/tickets?prepStation=${kdsStationFilter}`);
        if (res?.data?.tickets) kdsTicketsList = res.data.tickets;
        else if (res?.tickets) kdsTicketsList = res.tickets;
        refreshPOSView(root);
      } catch (err) {
        showToast(err.message || "Failed to bump ticket", "error");
      }
    });
  });

  root.querySelectorAll("[data-bump-item]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const ticketId = btn.dataset.bumpItem;
      const itemIndex = btn.dataset.itemIdx;
      try {
        await apiPost(`/kds/tickets/${ticketId}/items/${itemIndex}/bump`, { itemStatus: "COMPLETED" });
        const res = await apiGet(`/kds/tickets?prepStation=${kdsStationFilter}`);
        if (res?.data?.tickets) kdsTicketsList = res.data.tickets;
        else if (res?.tickets) kdsTicketsList = res.tickets;
        refreshPOSView(root);
      } catch (err) {
        showToast(err.message || "Failed to update item", "error");
      }
    });
  });

  // Offline / Degraded Sync Wiring
  if (typeof window !== "undefined" && window.offlineManager) {
    const updateOfflineBadge = () => {
      const c = root.querySelector("#pos-offline-status-container");
      if (!c) return;
      const pending = window.offlineManager.getPendingCount();
      const online = window.offlineManager.isOnline;
      if (!online || pending > 0) {
        c.innerHTML = `
          <span style="display:inline-flex;align-items:center;gap:4px;padding:3px 8px;border-radius:6px;font-size:11px;font-weight:700;background:rgba(239,68,68,0.12);color:#dc2626;">
            ${online ? "⚠️ Reconnected" : "🔴 Degraded Mode"} (${pending} queued)
          </span>
          ${online && pending > 0 ? `<button class="z-btn z-btn-sm z-btn-primary" id="pos-sync-offline-btn" style="margin-left:4px;padding:2px 8px;font-size:10.5px;" type="button">Sync</button>` : ""}
        `;
        c.querySelector("#pos-sync-offline-btn")?.addEventListener("click", async () => {
          showToast("Replaying queued offline bills...", "info");
          const syncRes = await window.offlineManager.sync({ post: apiPost });
          showToast(`Synced ${syncRes?.syncedCount || 0} offline bills!`, "success");
          updateOfflineBadge();
        });
      } else {
        c.innerHTML = `
          <span style="display:inline-flex;align-items:center;gap:4px;padding:3px 8px;border-radius:6px;font-size:11px;font-weight:700;background:rgba(16,185,129,0.12);color:#059669;">
            🟢 Online
          </span>
        `;
      }
    };
    updateOfflineBadge();
  }

  // Service Mode Selector
  root.querySelectorAll("[data-service-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeServiceMode = btn.dataset.serviceMode;
      if (activeServiceMode === "STAFF_MEAL") {
        activeTender = "STAFF_MEAL";
      } else if (activeServiceMode === "COMPLIMENTARY") {
        activeTender = "COMPLIMENTARY";
      } else if (activeTender === "STAFF_MEAL" || activeTender === "COMPLIMENTARY") {
        activeTender = "UPI";
      }
      refreshPOSView(root);
    });
  });

  // Isolated Training Mode Toggle
  const trainingBtn = root.querySelector("#toggle-training-mode-btn");
  if (trainingBtn) {
    trainingBtn.addEventListener("click", () => {
      state.isTrainingMode = !state.isTrainingMode;
      showToast(state.isTrainingMode ? "🎓 Isolated Training Mode ACTIVE" : "Exited Training Mode", state.isTrainingMode ? "warning" : "info");
      refreshPOSView(root);
    });
  }

  const exitTrainingBtn = root.querySelector("#exit-training-mode-banner-btn");
  if (exitTrainingBtn) {
    exitTrainingBtn.addEventListener("click", () => {
      state.isTrainingMode = false;
      showToast("Exited Training Mode", "info");
      refreshPOSView(root);
    });
  }

  // Table Picker
  const tablePicker = root.querySelector("#pos-table-picker");
  if (tablePicker) {
    tablePicker.addEventListener("change", () => {
      const table = posTables.find((entry) => entry.tableId === tablePicker.value);
      activeTableId = tablePicker.value;
      activeTable = table ? table.tableNumber : tablePicker.value;
    });
  }

  // A022: Shift Table Modal Trigger
  const shiftTableBtn = root.querySelector("#pos-shift-table-btn");
  if (shiftTableBtn) {
    shiftTableBtn.addEventListener("click", () => {
      openShiftTableModal(root);
    });
  }

  // F027: Merge Tables Modal Trigger
  const mergeTablesBtn = root.querySelector("#pos-merge-table-btn");
  if (mergeTablesBtn) {
    mergeTablesBtn.addEventListener("click", () => {
      openMergeTableModal(root);
    });
  }

  // Covers Picker
  const coversPicker = root.querySelector("#pos-covers-picker");
  if (coversPicker) {
    coversPicker.addEventListener("change", () => {
      guestCovers = parseInt(coversPicker.value, 10) || 1;
    });
  }

  // Category Filter Tabs
  root.querySelectorAll("[data-pos-cat]").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeCategory = btn.dataset.posCat;
      refreshPOSView(root);
    });
  });

  // Search input & clear button with Retail Scale Barcode scanning (P30 / EAN-13 20/21/22/23)
  const searchInput = root.querySelector("#pos-menu-search");
  if (searchInput) {
    searchInput.addEventListener("input", (e) => {
      searchQuery = e.target.value;
      refreshPOSView(root);
    });

    searchInput.addEventListener("keydown", async (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        const code = searchInput.value.trim();
        if (!code) return;
        // Benchmark A019, A020, A034: Billing header search for KOT#, Advance slip#, or Bill barcode
        if (/^(KOT|ADV|BILL|ZAM)/i.test(code)) {
          try {
            const cafeId = resolvePosCafeId();
            const res = await apiGet(`/pos/bills/barcode/${encodeURIComponent(code)}?cafeId=${encodeURIComponent(cafeId)}`);
            if (res?.success && res?.data?.bill) {
              const b = res.data.bill;
              showToast(`🧾 Recalled Ticket: ${b.invoiceNumber || b.billId} (${b.serviceMode}, ₹${((b.totalPaisa || 0)/100).toFixed(2)})`, "mint");
              searchQuery = "";
              refreshPOSView(root);
              return;
            }
          } catch (ticketErr) {
            // continue to normal search
          }
        }

        // Retail scale barcode (starts with 20/21/22/23 or 12-14 digits)
        if (/^\d{12,14}$/.test(code) || /^(20|21|22|23)/.test(code)) {
          try {
            const cafeId = resolvePosCafeId();
            const res = await apiPost("/hardware/scan/validate", {
              code,
              menuItems: _menuCatalogue,
              cafeId,
            });
            if (res?.success && res?.item) {
              const matched = res.item;
              const unitPrice = matched.uom === "KG" && matched.quantity > 0
                ? Math.round(matched.linePrice / matched.quantity)
                : (matched.linePrice || matched.price);

              addLineToCart({
                id: matched.itemId || `PLU-${matched.name}`,
                name: matched.name,
                price: unitPrice,
                taxRate: matched.taxRate || 5,
              }, null, matched.uom === "KG" ? `⚖️ Scale: ${matched.quantity}kg @ ₹${unitPrice}/kg` : "⚖️ Scale Weighed", matched.quantity || 1);

              showToast(`⚖️ Scale Item Added: ${matched.name} (${matched.quantity} ${matched.uom || 'units'}, ₹${matched.linePrice || matched.price})`, "mint");
              searchQuery = "";
              refreshPOSView(root);
              return;
            } else if (res?.message) {
              showToast(res.message, "warning");
            }
          } catch (scanErr) {
            console.warn("[POS] Hardware scan validation fallback:", scanErr.message);
          }
        }
      }
    });
  }

  const clearSearchBtn = root.querySelector("#pos-clear-search, #pos-reset-search-btn");
  if (clearSearchBtn) {
    clearSearchBtn.addEventListener("click", () => {
      searchQuery = "";
      refreshPOSView(root);
    });
  }

  // Density Toggle
  const densityBtn = root.querySelector("#toggle-density-btn");
  if (densityBtn) {
    densityBtn.addEventListener("click", () => {
      isCompactMode = !isCompactMode;
      refreshPOSView(root);
    });
  }

  // Touch Numpad Toggle & Input (F002, F009)
  const numpadToggleBtn = root.querySelector("#pos-numpad-toggle-btn");
  if (numpadToggleBtn) {
    numpadToggleBtn.addEventListener("click", () => {
      isNumpadVisible = !isNumpadVisible;
      refreshPOSView(root);
    });
  }

  root.querySelectorAll(".pos-numpad-key").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.numpadKey;
      const searchInput = root.querySelector("#pos-menu-search");
      if (key === "CLR") {
        numpadBuffer = "";
      } else if (key === "⌫") {
        numpadBuffer = numpadBuffer.slice(0, -1);
      } else if (key === "ENT") {
        if (searchInput && numpadBuffer) {
          searchQuery = numpadBuffer;
          searchInput.value = numpadBuffer;
        }
      } else if (key === "+" && cart.length) {
        cart[cart.length - 1].qty += 1;
      } else if (key === "−" && cart.length) {
        cart[cart.length - 1].qty = Math.max(0.1, cart[cart.length - 1].qty - 1);
      } else {
        numpadBuffer += key;
      }
      const display = root.querySelector("#pos-numpad-display");
      if (display) display.textContent = numpadBuffer || "0";
      if (key === "+" || key === "−") { refreshPOSView(root); saveCartDraft(); }
    });
  });

  // Dining Area Pricing Selector (F045)
  const areaPicker = root.querySelector("#pos-dining-area-picker");
  if (areaPicker) {
    areaPicker.addEventListener("change", (e) => {
      activeDiningAreaId = e.target.value;
      cart.forEach((line) => {
        if (line.item?.areaPricing?.length) {
          const customArea = line.item.areaPricing.find((ap) => ap.areaId === activeDiningAreaId);
          if (customArea) {
            line.item.price = customArea.pricePaisa / 100;
          }
        }
      });
      refreshPOSView(root);
      saveCartDraft();
    });
  }

  // Fractional Decimal Quantity Editor (F050)
  root.querySelectorAll("[data-qty-line]").forEach((span) => {
    span.addEventListener("click", () => {
      const lineId = span.dataset.qtyLine;
      const line = cart.find((l) => l.lineId === lineId);
      if (line) {
        const byWeight = Boolean(line.item.allowDecimalQuantity);
        askText({ title: byWeight ? "Weight or quantity" : "Quantity", label: byWeight ? `${line.item.name} (for example 0.450)` : line.item.name, value: String(line.qty), type: "number", min: byWeight ? "0.001" : "1", step: byWeight ? "any" : "1", okLabel: "Set",
          validate: (v) => (!(parseFloat(v) > 0) ? "Enter a number above zero." : !byWeight && !Number.isInteger(Number(v)) ? "This item is sold in whole numbers." : "") }).then((input) => {
          if (input == null) return;
          line.qty = parseFloat(input);
          refreshPOSView(root);
          saveCartDraft();
        });
      }
    });
  });

  // Product Selection & Modifier Selector
  root.querySelectorAll("[data-select-product]").forEach((card) => {

    card.addEventListener("click", () => {
      const productId = card.dataset.selectProduct;
      const product = _menuCatalogue.find((p) => p.id === productId);
      if (!product) return;
      if (product.isAvailable === false) {
        showToast(`${product.name} is sold out${product.soldOutReason && product.soldOutReason !== "Sold out" ? `: ${product.soldOutReason}` : ""}.`, "warning");
        return;
      }

      if (product.hasModifiers) {
        openModifierModal(product, null, root);
      } else {
        addLineToCart(product, null, "", 1);
        refreshPOSView(root);
      }
    });
  });

  // Cart Line Steppers & Actions
  root.querySelectorAll("[data-inc-line]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const lineId = btn.dataset.incLine;
      const line = cart.find((l) => l.lineId === lineId);
      if (line) {
        line.qty += 1;
        refreshPOSView(root);
        saveCartDraft();
      }
    });
  });

  root.querySelectorAll("[data-dec-line]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const lineId = btn.dataset.decLine;
      const idx = cart.findIndex((l) => l.lineId === lineId);
      if (idx !== -1) {
        cart[idx].qty -= 1;
        if (cart[idx].qty <= 0) cart.splice(idx, 1);
        refreshPOSView(root);
        saveCartDraft();
      }
    });
  });

  root.querySelectorAll("[data-dup-line]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const lineId = btn.dataset.dupLine;
      const line = cart.find((l) => l.lineId === lineId);
      if (line) {
        cart.push({
          ...line,
          lineId: `LINE-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
        });
        refreshPOSView(root);
        saveCartDraft();
      }
    });
  });

  // Edit Line Modifiers (§41)
  root.querySelectorAll("[data-edit-line-mods]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const lineId = btn.dataset.editLineMods;
      const line = cart.find((l) => l.lineId === lineId);
      if (line) {
        openModifierModal(line.item, line, root);
      }
    });
  });

  // Clear Ticket with Confirmation (§48)
  const clearBtn = root.querySelector("#clear-ticket-btn");
  if (clearBtn) {
    clearBtn.addEventListener("click", () => {
      if (!cart.length) return;
      confirmAction({
        title: "Clear Current Ticket?",
        message: `${cart.length} item line(s) will be discarded from the active checkout ticket.`,
        confirmLabel: "Clear Ticket",
        confirmVariant: "danger",
        onConfirm: () => {
          cart = [];
          discountPaisa = 0;
          currentSupervisorPin = "";
          discountReason = "";
          cashReceivedAmount = 0;
          clearCartDraft();
          refreshPOSView(root);
        },
      });
    });
  }

  // Held Carts Queue Modal (A014)
  const heldCartsBtn = root.querySelector("#held-carts-btn");
  if (heldCartsBtn) {
    heldCartsBtn.addEventListener("click", () => {
      openHeldCartsModal(root);
    });
  }

  // Customer Attachment & OTP Triggers (F065, F066)
  const attachCustBtn = root.querySelector("#pos-attach-customer-btn");
  if (attachCustBtn) {
    attachCustBtn.addEventListener("click", () => {
      openAttachCustomerModal(root);
    });
  }

  root.querySelector("#pos-gst-buyer-btn")?.addEventListener("click", () => openGstBuyerModal(root));

  const unmaskCustBtn = root.querySelector("#pos-unmask-customer-btn");
  if (unmaskCustBtn) {
    unmaskCustBtn.addEventListener("click", () => {
      if (activeCustomer) openCustomerOtpModal(activeCustomer, root);
    });
  }

  const removeCustBtn = root.querySelector("#pos-remove-customer-btn");
  if (removeCustBtn) {
    removeCustBtn.addEventListener("click", () => {
      activeCustomer = null;
      customerAuthToken = "";
      isWalletOtpVerified = false;
      refreshPOSView(root);
    });
  }

  // Occasion Celebratory Treat Button (F230, A078)
  const occasionTreatBtn = root.querySelector("#pos-occasion-treat-btn");
  if (occasionTreatBtn) {
    occasionTreatBtn.addEventListener("click", () => {
      discountReason = "Occasion / Birthday Celebration Treat";
      showToast("Occasion note added to this bill only. It is not saved to the customer profile.", "info");
      refreshPOSView(root);
    });
  }

  // Wallet Attach & OTP Challenge Triggers (F234, F236)
  const walletAttachBtn = root.querySelector("#pos-wallet-attach-btn");
  if (walletAttachBtn) {
    walletAttachBtn.addEventListener("click", () => {
      openAttachCustomerModal(root);
    });
  }

  const walletOtpChallengeBtn = root.querySelector("#pos-wallet-otp-challenge-btn");
  if (walletOtpChallengeBtn) {
    walletOtpChallengeBtn.addEventListener("click", () => {
      if (activeCustomer) {
        const grandTotal = cartTotals().subtotal - (discountPaisa / 100);
        openWalletOtpChallengeModal(activeCustomer, root, Math.max(0, grandTotal), () => {
          refreshPOSView(root);
        });
      }
    });
  }

  // Negative Feedback Siren Test Trigger (F249)
  const testSirenBtn = root.querySelector("#pos-test-siren-btn");
  if (testSirenBtn) {
    testSirenBtn.addEventListener("click", () => {
      triggerNegativeFeedbackSiren({
        rating: 1,
        tableNumber: activeServiceMode === "DINE_IN" ? activeTable : "",
        comment: "Food arrived cold and iced beverage was melted. Requesting manager.",
        customerName: activeCustomer?.name || "Rahul Sharma",
      });
    });
  }

  // Open-Price Item Entry Modal (A041)
  const openItemBtn = root.querySelector("#open-item-btn");
  if (openItemBtn) {
    openItemBtn.addEventListener("click", () => {
      openOpenItemModal(root);
    });
  }

  // Order Discount Modal (A013)
  const discountBtn = root.querySelector("#discount-btn");
  if (discountBtn) {
    discountBtn.addEventListener("click", () => {
      openDiscountModal(root);
    });
  }

  // F028-F031: Split Bill on Active Order Ticket
  const splitCartBtn = root.querySelector("#pos-split-bill-cart-btn");
  if (splitCartBtn) {
    splitCartBtn.addEventListener("click", () => {
      openSplitActiveCartModal(root);
    });
  }

  const removeDiscountBtn = root.querySelector("#remove-discount-btn");
  if (removeDiscountBtn) {
    removeDiscountBtn.addEventListener("click", () => {
      discountPaisa = 0;
      currentSupervisorPin = "";
      discountReason = "";
      refreshPOSView(root);
    });
  }

  // Hold Ticket (§50, §51, A014)
  const holdBtn = root.querySelector("#hold-ticket-btn");
  if (holdBtn) {
    holdBtn.addEventListener("click", async () => {
      if (!cart.length) return;
      const cafeId = resolvePosCafeId();
      if (!cafeId) {
        showToast("Select a café before completing this sale.", "danger");
        const cafeSelector = document.querySelector("#global-cafe-selector") || document.querySelector("#ctx-cafe-selector");
        if (cafeSelector) cafeSelector.focus();
        return;
      }
      try {
        const holdName = `${activeServiceMode === "DINE_IN" ? activeTable : activeToken} (Hold)`;
        
        // A014: Persist in local held carts queue
        const existingHeld = getLocalHeldCarts(cafeId);
        const { subtotal: subtotalVal, discount: discountVal, gst: gstVal, grandTotal: grandTotalVal } = cartTotals();

        const localEntry = {
          id: `HOLD-${Date.now()}`,
          timestamp: Date.now(),
          holdName,
          serviceMode: activeServiceMode,
          tableNumber: activeServiceMode === "DINE_IN" ? activeTable : "",
          tableToken: activeServiceMode === "TAKEAWAY" ? activeToken : "",
          guestCovers,
          cart: [...cart],
          discountPaisa,
          discountReason,
          totalPaisa: Math.round(grandTotalVal * 100),
        };

        let savedOnServer = true;
        const res = await apiPost("/bills", {
          cafeId,
          replacesHeldBillId: getHeldSource() || undefined,
          orderType: activeServiceMode,
          serviceMode: activeServiceMode,
          tableNumber: activeServiceMode === "DINE_IN" ? activeTable : "",
          tableToken: activeServiceMode === "TAKEAWAY" ? activeToken : "",
          guestCovers,
          lineItems: cart.map((l) => ({
            menuItemId: l.item.id,
            itemNameSnapshot: lineName(l),
            unitPricePaisa: Math.round(Math.round(l.item.price * 100)),
            quantity: l.qty,
            modifiers: l.modifiers || {},
            itemNotes: l.notes || "",
            isOpenItem: Boolean(l.isOpenItem || l.item?.isOpenItem),
            kitchenStation: l.kitchenStation || l.item?.kitchenStation || "Kitchen",
            taxRate: l.taxRate || l.item?.taxRate || 5,
          })),
          isImmediateCompletion: false,
        }).catch((err) => {
          // With no connection the order waits on this till only. Anything else is a real refusal.
          if (err?.status && err.status < 500) throw err;
          savedOnServer = false;
          return null;
        });

        if (res?.data?.billId) {
          localEntry.billId = res.data.billId;
          await apiPost("/bills/tickets/hold", {
            billId: res.data.billId,
            holdName,
          });
        }
        existingHeld.unshift(localEntry);
        saveLocalHeldCarts(cafeId, existingHeld);
        showToast(savedOnServer ? "Order is on hold." : "No connection. The order is on hold on this till only.", savedOnServer ? "mint" : "warning");
        cart = [];
        discountPaisa = 0;
        currentSupervisorPin = "";
        discountReason = "";
        clearCartDraft();
        await refreshOpenTickets();
        refreshPOSView(root);
      } catch (err) {
        showToast(err.message || "Failed to hold ticket", "error");
      }
    });
  }

  // Open Tickets Modal (§52–§57)
  const openTicketsBtn = root.querySelector("#open-tickets-btn");
  if (openTicketsBtn) {
    openTicketsBtn.addEventListener("click", () => {
      openOpenTicketsModal(root);
    });
  }

  // Register Session Management Modal (§98–§104)
  const regBtn = root.querySelector("#register-session-btn");
  if (regBtn) {
    regBtn.addEventListener("click", () => {
      openRegisterModal(root);
    });
  }

  // REC-04 CTL-05: Reprint Last Finalized Bill (browser-refresh resilient)
  // Fetches the most recent COMPLETED bill from the server and opens the receipt modal
  // in reprint mode — works even after a full page reload since state is server-side.
  const reprintLastBtn = root.querySelector("#pos-reprint-last-btn");
  if (reprintLastBtn) {
    reprintLastBtn.addEventListener("click", async () => {
      const cafeId = resolvePosCafeId();
      if (!cafeId) {
        showToast("Select a café before reprinting.", "danger");
        return;
      }
      reprintLastBtn.disabled = true;
      reprintLastBtn.textContent = "⏳ Fetching...";
      try {
        const res = await apiGet(`/pos/orders/last/${cafeId}`);
        const bill = res?.data || res?.bill;
        if (!bill) throw new Error("No recent bill found.");
        closeModal();
        openReceiptModal(bill, true);
      } catch (err) {
        showToast(err.message || "No recent finalized bill found for this outlet.", "warning");
      } finally {
        reprintLastBtn.disabled = false;
        reprintLastBtn.textContent = "🔁 Reprint Last";
      }
    });
  }

  // Tender selection
  root.querySelectorAll("[data-select-tender]").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeTender = btn.dataset.selectTender;
      if (activeTender === "SPLIT") {
        openSplitPaymentModal(root);
      } else {
        refreshPOSView(root);
      }
    });
  });

  // Quick cash buttons
  root.querySelectorAll("[data-quick-cash]").forEach((btn) => {
    btn.addEventListener("click", () => {
      cashReceivedAmount = Number(btn.dataset.quickCash) || 0;
      refreshPOSView(root);
    });
  });

  // Preview Receipt Action before Settlement
  const previewBtn = root.querySelector("#preview-receipt-btn");
  if (previewBtn) {
    previewBtn.addEventListener("click", () => {
      if (!cart.length) return;

      const { subtotal, discount, gst, grandTotal } = cartTotals();

      const previewBill = {
        billId: `PREVIEW-${Date.now()}`,
        invoiceNumber: `PREVIEW (NOT ISSUED)`,
        subtotalPaisa: Math.round(subtotal * 100),
        taxPaisa: Math.round(gst * 100),
        totalPaisa: Math.round(grandTotal * 100),
        paymentMethod: activeTender,
        businessDate: new Date().toISOString().substring(0, 10),
        status: "PREVIEW",
        lineItems: cart.map((l) => ({
          itemNameSnapshot: lineName(l),
          quantity: l.qty,
          unitPricePaisa: Math.round(l.item.price * 100) + (Number(l.modifiers?.modifierPricePaisa) || 0),
          modifiers: l.modifiers,
        })),
      };

      openReceiptModal(previewBill, false);
    });
  }

  // Save Only Action (Case A: SAVE without PRINT)
  const saveOnlyBtn = root.querySelector("#pos-save-only-btn");
  if (saveOnlyBtn) {
    saveOnlyBtn.addEventListener("click", async () => {
      if (!cart.length || isPaymentInProgress) return;

      const isZeroMode = (activeServiceMode === "STAFF_MEAL" || activeServiceMode === "COMPLIMENTARY" || activeTender === "COMPLIMENTARY" || activeTender === "STAFF_MEAL");
      if (isZeroMode) {
        const tenderType = activeServiceMode === "STAFF_MEAL" ? "STAFF_MEAL" : "COMPLIMENTARY";
        await executeFinalSale(0, tenderType, root, tenderType === "STAFF_MEAL" ? "Staff Meal" : "Complimentary Item", null, "SAVE");
        return;
      }

      const { subtotal, discount, gst, grandTotal } = cartTotals();

      if (activeTender === "UPI") {
        takeOnlinePayment("UPI", grandTotal, root, "SAVE");
      } else if (activeTender === "CARD") {
        takeOnlinePayment("CARD", grandTotal, root, "SAVE");
      } else if (activeTender === "SPLIT") {
        openSplitPaymentModal(root, "SAVE");
      } else {
        await executeFinalSale(grandTotal, "CASH", root, "", null, "SAVE");
      }
    });
  }

  // Charge / Payment Processing (§73–§85) - Save & Print
  const chargeBtn = root.querySelector("#process-charge-btn");
  if (chargeBtn) {
    chargeBtn.addEventListener("click", async () => {
      if (!cart.length || isPaymentInProgress) return;

      const isZeroMode = (activeServiceMode === "STAFF_MEAL" || activeServiceMode === "COMPLIMENTARY" || activeTender === "COMPLIMENTARY" || activeTender === "STAFF_MEAL");
      if (isZeroMode) {
        const tenderType = activeServiceMode === "STAFF_MEAL" ? "STAFF_MEAL" : "COMPLIMENTARY";
        await executeFinalSale(0, tenderType, root, tenderType === "STAFF_MEAL" ? "Staff Meal" : "Complimentary Item", null, "SAVE_AND_PRINT");
        return;
      }

      const { subtotal, discount, gst, grandTotal } = cartTotals();

      if (activeTender === "UPI") {
        takeOnlinePayment("UPI", grandTotal, root, "SAVE_AND_PRINT");
      } else if (activeTender === "CARD") {
        takeOnlinePayment("CARD", grandTotal, root, "SAVE_AND_PRINT");
      } else if (activeTender === "SPLIT") {
        openSplitPaymentModal(root, "SAVE_AND_PRINT");
      } else {
        await executeFinalSale(grandTotal, "CASH", root, "", null, "SAVE_AND_PRINT");
      }
    });
  }

  // Past Orders Tab Switching
  root.querySelectorAll("[data-past-tab]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      pastOrdersTab = btn.dataset.pastTab;
      if (pastOrdersTab === "CALENDAR") {
        try {
          const calRes = await apiGet("/bills/history/calendar");
          if (calRes?.data) salesCalendarData = calRes.data;
        } catch {}
      }
      refreshPOSView(root);
    });
  });

  // Past Orders Actions
  root.querySelectorAll("[data-inspect-bill]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const bId = btn.dataset.inspectBill;
      const order = pastOrdersList.find((o) => o.billId === bId);
      if (order) openInspectBillModal(order);
    });
  });

  root.querySelectorAll("[data-reprint-bill]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const bId = btn.dataset.reprintBill;
      try {
        await apiPost(`/bills/${bId}/reprint`, { reason: "Customer Request" });
        const order = pastOrdersList.find((o) => o.billId === bId);
        if (order) {
          openReceiptModal(order, true);
        }
      } catch (err) {
        showToast(err.message || "Failed to reprint", "error");
      }
    });
  });

  root.querySelectorAll("[data-refund-bill]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const bId = btn.dataset.refundBill;
      const order = pastOrdersList.find((o) => o.billId === bId);
      if (order) openRefundModal(order, root);
    });
  });

  root.querySelectorAll("[data-split-bill]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const bId = btn.dataset.splitBill;
      const order = pastOrdersList.find((o) => o.billId === bId);
      if (order) openSplitBillModal(order, root);
    });
  });

  root.querySelectorAll("[data-void-bill]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const bId = btn.dataset.voidBill;
      const order = pastOrdersList.find((o) => o.billId === bId);
      if (order) openVoidModal(order, root);
    });
  });

  // A034: Barcode Scanner / 1-Scan Receipt Lookup
  const barcodeInput = root.querySelector("#pos-barcode-lookup-input");
  const barcodeBtn = root.querySelector("#pos-barcode-lookup-btn");
  const triggerBarcodeLookup = async () => {
    const rawVal = barcodeInput?.value?.trim();
    if (!rawVal) {
      showToast("Please enter or scan a barcode.", "warning");
      return;
    }
    const cafeId = resolvePosCafeId();
    try {
      const res = await apiGet(`/pos/orders/lookup-barcode/${encodeURIComponent(rawVal)}?cafeId=${encodeURIComponent(cafeId)}`);
      const bill = res?.data?.bill || res?.bill;
      if (!bill) throw new Error("No bill found matching scanned barcode.");
      showToast(`Bill found (Reprints: ${res.data?.reprintCount || 0}, Refundable: ${res.data?.refundable ? 'Yes' : 'No'})`, "mint");
      openReceiptModal(bill, true);
    } catch (err) {
      showToast(err.message || "Failed to lookup barcode", "error");
    }
  };
  barcodeBtn?.addEventListener("click", triggerBarcodeLookup);
  // A081: 30-Minute Kitchen Snooze
  root.querySelector("#pos-kitchen-snooze-btn")?.addEventListener("click", async () => {
    try {
      await apiPost("/channels/pause", { cafeId: resolvePosCafeId(), durationMinutes: 30, reason: "Kitchen peak overload snooze" });
      showToast("Web orders are paused for 30 minutes.", "mint");
    } catch (err) {
      showToast(err.message || "Failed to snooze kitchen", "error");
    }
  });

  // A058/A059: Partner Dining Voucher Verification Modal
  root.querySelector("#pos-partner-voucher-btn")?.addEventListener("click", () => {
    openPartnerVoucherModal(root);
  });

  // A131: Floor Captain Handheld QR Pairing Modal
  root.querySelector("#pos-captain-pairing-btn")?.addEventListener("click", () => {
    openCaptainPairingModal(root);
  });

  // A132: Peripheral Health Diagnostics Matrix
  root.querySelector("#pos-hardware-diag-btn")?.addEventListener("click", () => {
    openHardwareDiagnosticsModal(root);
  });

  // A009: Cashier Inactivity Terminal Lock
  root.querySelector("#pos-lock-terminal-btn")?.addEventListener("click", () => {
    lockTerminalScreen(root);
  });

  // A060 / F015: Customer Dual-Screen Mirror Launcher
  root.querySelector("#pos-dual-screen-btn")?.addEventListener("click", () => {
    window.open("#dual-screen", "CustomerDualScreen", "width=1024,height=768,menubar=no,toolbar=no");
    showToast("Customer Dual-Screen mirror launched.", "info");
  });

  // F309-F316: Retail & Wholesale CPG Barcode Billing
  root.querySelector("#pos-cpg-billing-btn")?.addEventListener("click", () => {
    window.location.hash = "#retail-cpg";
  });

  // A057: Multilingual Soundbox Audio Receipts Modal
  root.querySelector("#pos-soundbox-settings-btn")?.addEventListener("click", () => {
    openSoundboxSettingsModal(root);
  });

  // A119: Card Tender Type Selector with Surcharge
  root.querySelector("#pos-card-type-select")?.addEventListener("change", (e) => {
    activeCardType = e.target.value;
    refreshPOSView(root);
  });
}

function openSoundboxSettingsModal(root) {
  openModal({
    title: "🔊 Spoken Soundbox Audio Settings",
    maxWidth: "440px",
    body: `
      <div style="display:flex;flex-direction:column;gap:12px;font-size:12.5px;">
        <div style="font-size:12px;color:var(--muted);">Configure regional voice announcements for payment receipt confirmation (Web Speech API / Connected Soundbox).</div>
        <div>
          <label style="font-weight:700;display:block;margin-bottom:3px;">Speech Language</label>
          <select id="soundbox-lang-select" class="z-input z-select" style="width:100%;">
            <option value="en" ${soundboxLanguage === "en" ? "selected" : ""}>English ("Received X rupees on BHIM UPI")</option>
            <option value="ml" ${soundboxLanguage === "ml" ? "selected" : ""}>Malayalam ("ഭീം യുപിഐ വഴി X രൂപ ലഭിച്ചു")</option>
            <option value="hi" ${soundboxLanguage === "hi" ? "selected" : ""}>Hindi ("भीम यूपीआई पर X रुपये प्राप्त हुए")</option>
            <option value="ta" ${soundboxLanguage === "ta" ? "selected" : ""}>Tamil ("பீம் யுபிஐ மூலம் X ரூபாய் பெறப்பட்டது")</option>
          </select>
        </div>
        <div style="padding:10px;background:var(--surface-sunken);border-radius:6px;border:1px solid var(--line);">
          <div style="font-size:11.5px;color:var(--ink);font-weight:700;margin-bottom:6px;">Audio Diagnostic Test</div>
          <button class="z-btn z-btn-sm z-btn-secondary" id="soundbox-test-speech-btn" type="button" style="width:100%;">
            📢 Test Soundbox Announcement (₹150)
          </button>
        </div>
      </div>
    `,
    saveLabel: "Save Preference",
    onSave: () => {
      const selected = document.querySelector("#soundbox-lang-select")?.value;
      if (selected) {
        soundboxLanguage = selected;
        showToast(`Soundbox language set to ${selected.toUpperCase()}`, "success");
        refreshPOSView(root);
      }
    },
  });

  setTimeout(() => {
    document.querySelector("#soundbox-test-speech-btn")?.addEventListener("click", () => {
      const selected = document.querySelector("#soundbox-lang-select")?.value || "en";
      speakSoundboxReceipt(150, selected);
      showToast("Triggered spoken soundbox speech preview.", "info");
    });
  }, 50);
}

/** Dining apps are not connected, so the cashier checks the voucher in the partner's app and types the amount. */
function openPartnerVoucherModal(root) {
  if (!cart.length) {
    showToast("Add items to the order first.", "warning");
    return;
  }
  openModal({
    title: "Dining app voucher",
    maxWidth: "440px",
    body: `
      <div style="display:flex;flex-direction:column;gap:12px;font-size:13px;">
        <p style="margin:0;color:var(--muted);">Check the voucher in the partner's own app first. This app is not connected to them and cannot confirm a code.</p>
        <label>Dining app
          <select id="voucher-platform-select" class="z-input z-select" style="width:100%;">
            <option>EazyDiner</option><option>Hubb Pay</option><option>Uengage</option><option>Other</option>
          </select></label>
        <label>Voucher code
          <input type="text" id="voucher-code-input" class="z-input" maxlength="20" autocomplete="off" style="width:100%;" /></label>
        <label>Discount shown in the partner's app (₹)
          <input type="number" id="voucher-amount-input" class="z-input" min="1" step="0.01" inputmode="decimal" style="width:100%;" /></label>
      </div>`,
    saveLabel: "Apply discount",
    onSave: (modal) => {
      const code = modal.querySelector("#voucher-code-input").value.trim();
      const amount = Number(modal.querySelector("#voucher-amount-input").value);
      const subtotal = cart.reduce((acc, l) => acc + (l.item?.price || 0) * l.qty, 0);
      if (!code || !(amount > 0)) {
        showToast("Enter the voucher code and the discount amount.", "warning");
        return false;
      }
      if (amount > subtotal) {
        showToast("The discount is more than the order.", "warning");
        return false;
      }
      discountPaisa = Math.round(amount * 100);
      discountReason = `${modal.querySelector("#voucher-platform-select").value} voucher ${code}`;
      refreshPOSView(root);
      return true;
    },
  });
}

function openCaptainPairingModal(root) {
  const cafeId = resolvePosCafeId() || "";
  const pairingUri = `${window.location.origin}/#captain/${encodeURIComponent(cafeId)}`;

  openModal({
    title: "Floor Captain handheld link",
    maxWidth: "440px",
    body: `
      <div style="display:flex;flex-direction:column;gap:12px;padding:8px;">
        <div style="font-size:12px;color:var(--muted);">Open this address on the waiter's phone and sign in. There is no local bridge or automatic pairing; the handheld talks to the same server as this till.</div>
        <input class="z-input" readonly value="${escapeHtml(pairingUri)}" onclick="this.select()" style="width:100%;font-size:12px;" />
        <div style="font-size:12px;">Outlet: <strong>${escapeHtml(cafeId || "not selected")}</strong></div>
      </div>
    `,
    cancelLabel: "Close",
  });
}

function openHardwareDiagnosticsModal(root) {
  const online = typeof navigator === "undefined" || navigator.onLine !== false;
  openModal({
    title: "Connection check",
    maxWidth: "480px",
    body: `
      <div style="display:flex;flex-direction:column;gap:10px;font-size:12.5px;">
        <div style="display:flex;justify-content:space-between;align-items:center;padding:8px 12px;background:var(--surface-sunken);border-radius:6px;">
          <strong>This device's network</strong>
          <span style="font-weight:800;color:${online ? "var(--success)" : "var(--err)"};">${online ? "ONLINE" : "OFFLINE"}</span>
        </div>
        <div style="color:var(--muted);line-height:1.6;">
          Printers, kitchen screens, token boards and handhelds do not report their health to the server,
          so their status cannot be shown here. Use <strong>Kitchen tools → Printer check</strong> to send a real test print.
        </div>
      </div>
    `,
    cancelLabel: "Close",
  });
}

async function lockTerminalScreen() {
  try {
    const res = await apiGet("/auth/app-pin/status");
    if (!res?.data?.appPinEnabled) {
      showToast("Set your 6-digit app PIN in Settings first. The till needs it to unlock.", "warning");
      return;
    }
  } catch (err) {
    showToast(err.message || "The till could not be locked.", "error");
    return;
  }
  openApplicationLockModal();
}

function addLineToCart(product, modifiers, notes, qty = 1) {
  const lineId = `LINE-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`;
  cart.push({
    lineId,
    item: product,
    qty,
    modifiers: modifiers || {},
    notes: notes || "",
  });
  saveCartDraft();
}

/** Item name as printed: "Latte (Large, Oat milk)". */
function lineName(line) {
  const choices = describeChoices(line.modifiers);
  return choices ? `${line.item.name} (${choices})` : line.item.name;
}

/** "Large, Oat milk, Extra shot" for a ticket line. */
function describeChoices(modifiers) {
  if (!modifiers) return "";
  return [
    modifiers.variantName,
    ...(modifiers.options || []).map((option) => option.name),
    ...(modifiers.comboSelections || []).map((choice) => choice.name),
  ].filter(Boolean).join(", ");
}

/** Sizes, options and combo choices, exactly as set up in Menu & Recipes. */
function openModifierModal(product, existingLine = null, root) {
  const chosen = existingLine?.modifiers || {};
  const variants = product.variants || [];
  const extra = (paisa) => (paisa ? ` (${paisa > 0 ? "+" : "−"}₹${money(Math.abs(paisa) / 100)})` : "");
  const choice = (type, name, value, label, checked) => `
    <label style="display:flex;align-items:center;gap:6px;background:var(--surface-sunken);padding:7px 10px;border-radius:6px;cursor:pointer;">
      <input type="${type}" name="${escapeHtml(name)}" value="${escapeHtml(value)}" ${checked ? "checked" : ""} /> ${escapeHtml(label)}
    </label>`;
  const section = (title, hint, options) => `
    <div>
      <div style="font-weight:700;color:var(--ink);margin-bottom:5px;">${escapeHtml(title)} ${hint ? `<span style="font-weight:500;color:var(--muted);">${escapeHtml(hint)}</span>` : ""}</div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;">${options}</div>
    </div>`;
  const limits = (group) => {
    const max = group.isMultiSelect ? Math.max(1, group.maxSelections || 1) : 1;
    return { min: Math.min(max, Math.max(group.minSelections || 0, group.isRequired ? 1 : 0)), max };
  };

  const dialog = openModal({
    title: `${product.name}`,
    maxWidth: "520px",
    body: `
      <div style="display:flex;flex-direction:column;gap:14px;font-size:13px;">
        ${variants.length ? section("Size", "", variants.map((v, i) =>
          choice("radio", "variant", v.variantId, `${v.name} ₹${money(v.pricePaisa / 100)}`, chosen.variantId ? chosen.variantId === v.variantId : i === 0)).join("")) : ""}
        ${product.modifierGroups.map((group, g) => {
          const { min, max } = limits(group);
          return section(group.name, max === 1 ? (min ? "Choose one" : "Optional") : `Choose ${min ? `${min} to ` : "up to "}${max}`,
            (min === 0 && max === 1 ? choice("radio", `group-${g}`, "", "None", !(chosen.options || []).some((o) => o.modifierGroupId === group.modifierGroupId)) : "") +
            (group.modifiers || []).filter((o) => o.isAvailable !== false).map((option) =>
              choice(max === 1 ? "radio" : "checkbox", `group-${g}`, option.modifierId, `${option.name}${extra(option.pricePaisaDelta)}`,
                existingLine ? (chosen.options || []).some((o) => o.modifierId === option.modifierId) : option.isDefault)).join(""));
        }).join("")}
        ${product.comboGroups.map((group, g) => section(group.groupName, `Choose ${group.requiredCount}`,
          group.choices.map((c) => choice(group.requiredCount === 1 ? "radio" : "checkbox", `combo-${g}`, c.menuItemId, `${c.choiceName}${extra(c.surchargePaisa)}`,
            existingLine ? (chosen.comboSelections || []).some((s) => s.groupName === group.groupName && s.menuItemId === c.menuItemId) : c.isDefault)).join(""))).join("")}
        <div>
          <label style="font-weight:700;color:var(--ink);display:block;margin-bottom:4px;" for="mod-notes-input">Note for the kitchen</label>
          <input type="text" id="mod-notes-input" class="z-input" placeholder="e.g. Extra hot" value="${escapeHtml(existingLine?.notes || "")}" />
        </div>
      </div>
    `,
    saveLabel: existingLine ? "Update" : "Add to order",
    cancelLabel: "Cancel",
    onSave: () => {
      const host = dialog || document;
      const picked = (name) => [...host.querySelectorAll(`input[name="${name}"]:checked`)].map((el) => el.value).filter(Boolean);
      const variant = variants.find((v) => v.variantId === picked("variant")[0]) || null;
      const options = [];
      for (const [g, group] of product.modifierGroups.entries()) {
        const ids = picked(`group-${g}`);
        const { min, max } = limits(group);
        if (ids.length < min || ids.length > max) {
          showToast(ids.length < min ? `Choose ${min} for "${group.name}".` : `Choose at most ${max} for "${group.name}".`, "warning");
          return false;
        }
        ids.forEach((id) => {
          const option = group.modifiers.find((o) => o.modifierId === id);
          options.push({ modifierGroupId: group.modifierGroupId, modifierId: id, name: option.name, pricePaisaDelta: option.pricePaisaDelta || 0 });
        });
      }
      const comboSelections = [];
      for (const [g, group] of product.comboGroups.entries()) {
        const ids = picked(`combo-${g}`);
        if (ids.length !== group.requiredCount) {
          showToast(`Choose ${group.requiredCount} for "${group.groupName}".`, "warning");
          return false;
        }
        ids.forEach((id) => {
          const item = group.choices.find((c) => c.menuItemId === id);
          comboSelections.push({ groupName: group.groupName, menuItemId: id, name: item.choiceName, surchargePaisa: item.surchargePaisa || 0 });
        });
      }
      const basePaisa = Math.round(product.price * 100);
      const modifiers = {
        ...(variant ? { variantId: variant.variantId, variantName: variant.name } : {}),
        options,
        ...(comboSelections.length ? { comboSelections } : {}),
        modifierPricePaisa: (variant ? variant.pricePaisa - basePaisa : 0) +
          options.reduce((sum, o) => sum + o.pricePaisaDelta, 0) +
          comboSelections.reduce((sum, c) => sum + c.surchargePaisa, 0),
      };
      const notes = host.querySelector("#mod-notes-input")?.value || "";
      if (existingLine) Object.assign(existingLine, { modifiers, notes });
      else addLineToCart(product, modifiers, notes, 1);
      refreshPOSView(root);
      saveCartDraft();
    },
  });
}

function openGstBuyerModal(root) {
  const field = (name, label, attributes = "") => `
    <div>
      <label for="gst-${name}" style="font-weight:700;display:block;margin-bottom:4px;">${label}</label>
      <input id="gst-${name}" class="z-input" style="width:100%;" value="${escapeHtml(gstBuyer?.[name] || "")}" ${attributes} />
    </div>`;
  const dialog = openModal({
    title: "GST bill for a business",
    maxWidth: "440px",
    body: `
      <div style="display:grid;gap:12px;font-size:13px;">
        ${field("b2bCustomerGstin", "GST number", 'maxlength="15" autocapitalize="characters"')}
        ${field("b2bCustomerLegalName", "Registered business name", 'maxlength="100"')}
        ${field("b2bCustomerAddress", "Address", 'maxlength="100"')}
        ${field("b2bCustomerCity", "City", 'maxlength="50"')}
        ${field("b2bCustomerPin", "PIN code", 'maxlength="6" inputmode="numeric"')}
        ${gstBuyer ? '<button type="button" class="z-btn z-btn-ghost z-btn-sm" data-remove-buyer>Remove the GST number</button>' : ""}
      </div>`,
    saveLabel: "Use on this bill",
    onSave: () => {
      const value = (name) => dialog.querySelector(`#gst-${name}`).value.trim();
      const gstin = value("b2bCustomerGstin").toUpperCase();
      if (!/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(gstin)) {
        showToast("Check the GST number. It has 15 letters and digits, like 32ABCDE1234F1Z5.", "warning");
        return false;
      }
      if (!value("b2bCustomerLegalName")) {
        showToast("Enter the registered business name.", "warning");
        return false;
      }
      if (value("b2bCustomerPin") && !/^[1-9]\d{5}$/.test(value("b2bCustomerPin"))) {
        showToast("The PIN code has 6 digits.", "warning");
        return false;
      }
      gstBuyer = {
        b2bCustomerGstin: gstin,
        b2bCustomerLegalName: value("b2bCustomerLegalName"),
        b2bCustomerAddress: value("b2bCustomerAddress"),
        b2bCustomerCity: value("b2bCustomerCity"),
        b2bCustomerPin: value("b2bCustomerPin"),
      };
      refreshPOSView(root);
      return true;
    },
  });
  dialog.querySelector("[data-remove-buyer]")?.addEventListener("click", () => {
    gstBuyer = null;
    closeModal(dialog);
    refreshPOSView(root);
  });
}

// With Razorpay connected, UPI confirms itself. Without it, or if the cashier prefers,
// the counter QR or the card machine is used and the cashier confirms by hand.
async function takeOnlinePayment(method, grandTotal, root, posAction) {
  const byHand = () => (method === "UPI" ? openUpiQrAssistantModal : openCardReaderModal)(grandTotal, root, posAction);
  const cafeId = resolvePosCafeId();
  const shown = cafeId && await openOnlinePaymentModal({
    cafeId,
    amountPaisa: Math.round(grandTotal * 100),
    method,
    onByHand: byHand,
    onPaid: (payment) => executeFinalSale(grandTotal, payment.paymentMethod, root, payment.paymentId, [{
      paymentMethod: payment.paymentMethod,
      amountPaisa: payment.amountPaisa,
      provider: "RAZORPAY_ONLINE",
      paymentReference: payment.paymentId,
      paymentRequestId: payment.id,
    }], posAction),
  });
  if (!shown) byHand();
}

function openUpiQrAssistantModal(grandTotal, root, posAction = "SAVE_AND_PRINT") {
  const txnRef = `UPI-${Date.now()}`;
  const cafeId = resolvePosCafeId();
  const cafe = cafeId ? (state.cafes || []).find((c) => (c.cafeId || c.id) === cafeId) : null;
  const upiId = cafe?.upiId || "";
  const upiConfigured = Boolean(upiId && upiId.trim());

  openModal({
    title: `Dynamic UPI Payment · ₹${money(grandTotal)}`,
    maxWidth: "520px",
    body: `
      <div style="text-align:center;padding:12px 4px 8px;">
        <div style="font-size:13px;color:var(--muted);margin-bottom:10px;">Scan with Google Pay, PhonePe, Paytm or BHIM UPI</div>

        <div style="font-size:15px;font-weight:800;color:var(--ink);margin-bottom:14px;">Amount to pay: ₹${money(grandTotal)}</div>

        <div style="background:var(--surface-sunken);border:1px solid var(--line);border-radius:8px;padding:10px 14px;margin:0 auto 12px;max-width:340px;">
          ${upiConfigured ? `
          <div style="display:flex;justify-content:space-between;align-items:center;font-size:11.5px;margin-bottom:2px;">
            <span style="color:var(--muted);">UPI ID:</span>
            <strong style="font-family:var(--font-mono);color:var(--ink);">${upiId}</strong>
          </div>
          ` : ""}
          <div style="display:flex;justify-content:space-between;align-items:center;font-size:11.5px;">
            <span style="color:var(--muted);">Ref:</span>
            <strong style="font-family:var(--font-mono);color:var(--bronze-600);">${txnRef}</strong>
          </div>
        </div>

        <div style="font-size:12px;color:var(--muted);margin-bottom:12px;">
          Scan the Paytm/UPI box QR at the counter, then confirm below.
        </div>
      </div>
    `,
    saveLabel: "Confirm Payment Received",
    cancelLabel: "Cancel Payment",
    onSave: async () => {
      await executeFinalSale(grandTotal, "UPI", root, txnRef, null, posAction);
    },
  });
}

function openCardReaderModal(grandTotal, root, posAction = "SAVE_AND_PRINT") {
  const dialog = openModal({
    title: `Card payment · ₹${money(grandTotal)}`,
    maxWidth: "420px",
    body: `
      <div style="display:flex;flex-direction:column;gap:12px;font-size:13px;">
        <p style="margin:0;">Charge <strong>₹${money(grandTotal)}</strong> on your card machine. Press the button below only after the machine says approved.</p>
        <div>
          <label for="card-approval-code" style="font-weight:700;display:block;margin-bottom:4px;">Approval code from the slip (optional)</label>
          <input type="text" id="card-approval-code" class="z-input" maxlength="30" autocomplete="off" />
        </div>
      </div>
    `,
    saveLabel: "Card payment approved",
    cancelLabel: "Cancel",
    onSave: async () => {
      const code = dialog?.querySelector("#card-approval-code")?.value.trim();
      await executeFinalSale(grandTotal, "CARD", root, code || `CARD-${Date.now()}`, null, posAction);
    },
  });
}

function openSplitPaymentModal(root, posAction = "SAVE_AND_PRINT") {
  const { subtotal, discount, gst, grandTotal } = cartTotals();

  const totalPaisa = Math.round(grandTotal * 100);
  const halfPaisa = Math.floor(grandTotal / 2) * 100;
  const parts = [
    { id: "cash", label: "Cash", method: "CASH", provider: "CASH_REGISTER", paisa: halfPaisa },
    { id: "upi", label: "UPI", method: "UPI", provider: "BHIM_UPI", paisa: totalPaisa - halfPaisa },
    { id: "card", label: "Card", method: "CARD", provider: "CARD_MACHINE", paisa: 0 },
  ];
  const readPaisa = (id) => Math.max(0, Math.round((Number(document.querySelector(`#split-${id}-input`)?.value) || 0) * 100));
  const allocated = () => parts.reduce((sum, part) => sum + readPaisa(part.id), 0);

  const dialog = openModal({
    title: `Split payment · ₹${money(grandTotal)}`,
    maxWidth: "460px",
    body: `
      <div style="display:flex;flex-direction:column;gap:12px;font-size:12.5px;">
        <p style="margin:0;color:var(--muted);">Enter how much was paid each way. Check that the UPI or card money has arrived before you finish.</p>
        ${parts.map((part) => `
          <div style="display:flex;justify-content:space-between;align-items:center;background:var(--surface-sunken);padding:8px 12px;border-radius:var(--radius-sm);">
            <label for="split-${part.id}-input" style="font-weight:700;">${part.label} (₹)</label>
            <input type="number" id="split-${part.id}-input" class="z-input" value="${part.paisa / 100}" min="0" step="0.01" max="${grandTotal}" style="width:120px;font-weight:800;font-family:var(--font-mono);font-size:14px;" />
          </div>`).join("")}
        <div style="border-top:1px dashed var(--line);padding-top:8px;display:flex;justify-content:space-between;font-weight:800;font-size:14px;">
          <span id="split-left-label">Left to pay</span>
          <span id="split-allocated-total" style="font-family:var(--font-mono);color:var(--bronze-600);">₹0.00</span>
        </div>
      </div>
    `,
    saveLabel: "Finish payment",
    cancelLabel: "Cancel",
    onSave: async () => {
      const left = totalPaisa - allocated();
      if (left !== 0) {
        showToast(`The parts are ₹${(Math.abs(left) / 100).toFixed(2)} ${left > 0 ? "less" : "more"} than the bill.`, "error");
        return false;
      }
      const used = parts.map((part) => ({ ...part, paisa: readPaisa(part.id) })).filter((part) => part.paisa > 0);
      const tenders = used.map((part) => ({
        paymentMethod: part.method,
        amountPaisa: part.paisa,
        provider: part.provider,
        paymentReference: `${part.method}-${Date.now()}`,
      }));
      await executeFinalSale(grandTotal, used.length === 1 ? used[0].method : "SPLIT", root, "", tenders, posAction);
    },
  });

  const showLeft = () => {
    const left = totalPaisa - allocated();
    const amount = document.querySelector("#split-allocated-total");
    const label = document.querySelector("#split-left-label");
    if (label) label.textContent = left < 0 ? "Too much" : "Left to pay";
    if (amount) amount.textContent = `₹${(Math.abs(left) / 100).toFixed(2)}`;
  };
  (dialog || document).querySelectorAll("#split-cash-input, #split-upi-input, #split-card-input").forEach((input) => {
    input.addEventListener("input", showLeft);
  });
  showLeft();
}

async function executeFinalSale(grandTotal, tender, root, paymentRef = "", customTenders = null, posAction = "SAVE_AND_PRINT") {
  try {
    if (tender === "WALLET") {
      if (!activeCustomer) {
        showToast("Attach a customer profile to redeem customer wallet credits.", "warning");
        openAttachCustomerModal(root);
        return;
      }
      const walletBalancePaise = activeCustomer.walletBalancePaise || 0;
      if (walletBalancePaise < grandTotal * 100) {
        showToast(`Insufficient customer wallet credits (₹${(walletBalancePaise / 100).toFixed(2)} available, bill is ₹${grandTotal.toFixed(2)}).`, "danger");
        return;
      }
      if (!isWalletOtpVerified) {
        openWalletOtpChallengeModal(activeCustomer, root, grandTotal, () => {
          executeFinalSale(grandTotal, tender, root, paymentRef, customTenders, posAction);
        });
        return;
      }
    }

    isPaymentInProgress = true;
    const idempotencyKey = `IDEM-SALE-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`;
    const saleAttemptId = `ATT-${idempotencyKey}`;
    const cartEntries = [...cart];
    const isZeroCollectMode = isZeroCollect(tender);
    const { subtotal, gst, surchargePercent } = cartTotals(cartEntries, { tender });
    const effectiveDiscountPaisa = isZeroCollectMode ? Math.round(Math.round(subtotal * 100)) : discountPaisa;

    const tendersList = customTenders || [
      {
        paymentMethod: tender,
        amountPaisa: Math.round(grandTotal * 100),
        provider: tender === "UPI" ? "BHIM_UPI" : tender === "CARD" ? "CARD_MACHINE" : tender === "WALLET" ? "CUSTOMER_WALLET" : isZeroCollectMode ? "SPECIAL_ALLOWANCE" : "CASH_REGISTER",
        paymentReference: paymentRef || `TXN-${Date.now()}`,
      },
    ];

    const cafeId = resolvePosCafeId();
    if (!cafeId) {
      isPaymentInProgress = false;
      showToast("Select a café before completing this sale.", "danger");
      const cafeSelector = document.querySelector("#global-cafe-selector") || document.querySelector("#ctx-cafe-selector");
      if (cafeSelector) cafeSelector.focus();
      return;
    }

    // REC-04: Route all POS commits through the idempotent /pos/orders/commit endpoint.
    // This ensures: idempotency deduplication, GST invoice allocation (Rule 46(b)),
    // atomic BOM depletion, print-job tracking, and IDOR protection — all in one commit.
    const payload = {
      action: posAction,           // SAVE | SAVE_AND_PRINT
      cafeId,
      heldBillId: getHeldSource() || undefined,
      orderType: activeServiceMode,
      serviceMode: activeServiceMode,
      tableNumber: activeServiceMode === "DINE_IN" ? activeTable : "",
      tableToken: activeServiceMode === "TAKEAWAY" ? activeToken : "",
      guestCovers,
      customerId: activeCustomer?.customerId || undefined,
      customerName: activeCustomer?.name || undefined,
      customerPhone: activeCustomer?.phone || undefined,
      ...(gstBuyer || {}),
      otpAuthorizationToken: customerAuthToken || undefined,
      discountPaisa: effectiveDiscountPaisa,
      discountReason: discountReason || undefined,
      supervisorPin: currentSupervisorPin || undefined,
      tenderSurchargePercent: surchargePercent || undefined,
      paymentMethod: tender,
      registerId: "REG-01",
      registerSessionId: activeRegisterSession?.registerSessionId || "",
      idempotencyKey,
      saleAttemptId,
      isTraining: Boolean(state.isTrainingMode),
      lineItems: cartEntries.map((l) => ({
        menuItemId: l.item.id,
        itemNameSnapshot: lineName(l),
        unitPricePaisa: Math.round(Math.round(l.item.price * 100)),
        quantity: l.qty,
        modifiers: l.modifiers || {},
        itemNotes: l.notes || "",
        isOpenItem: Boolean(l.isOpenItem || l.item?.isOpenItem),
        kitchenStation: l.kitchenStation || l.item?.kitchenStation || "Kitchen",
        taxRate: l.taxRate || l.item?.taxRate || 5,
        supervisorAuthorized: Boolean(l.supervisorAuthorized),
        supervisorUserId: l.supervisorUserId || undefined,
      })),
      tenders: tendersList,
      isImmediateCompletion: true,
    };

    // REC-13: Upfront offline detection — tender policy enforcement
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      if (tender !== "CASH" && !isZeroCollectMode) {
        isPaymentInProgress = false;
        showToast(`Network connection required for ${tender}. Offline capture permitted for CASH / Zero-collect only.`, "error");
        return;
      }

      // A manager PIN can only be checked by the server, and must never be stored on the till.
      if (currentSupervisorPin) {
        isPaymentInProgress = false;
        showToast("This sale needs a manager's approval, so it can only be completed online.", "error");
        return;
      }

      // Offline CASH capture into IndexedDB of record (REC-13)
      try {
        const queued = await offlineManager.enqueueSale({
          ...payload,
          totalPaisa: Math.round(grandTotal * 100),
          subtotalPaisa: Math.round(subtotal * 100),
          taxPaisa: Math.round(Math.round(gst * 100)),
        });

        showToast("Saved Offline — sale queued in terminal IndexedDB.", "mint");
        cart = [];
        discountPaisa = 0;
        currentSupervisorPin = "";
        discountReason = "";
        cashReceivedAmount = 0;
        isPaymentInProgress = false;
        clearCartDraft();
        _offlinePendingCount = await offlineManager.getPendingCount(cafeId);
        openOfflineReceiptModal(queued);
        refreshPOSView(root);
        return;
      } catch (storageErr) {
        isPaymentInProgress = false;
        showToast("Storage error: offline sale could not be persisted. Quota exceeded or IndexedDB blocked. Sale NOT saved.", "error");
        return;
      }
    }

    // Primary: idempotent POS commit endpoint (REC-04)
    // REC-04A: fallback is ONLY permitted for HTTP 404/405 (route not found = rolling deployment).
    // ALL other failures (timeout, 500, 502-504, network loss, unknown) must surface to the user.
    // Retrying via /bills after an ambiguous failure risks creating a DUPLICATE SALE.
    let res;
    try {
      res = await apiPost("/pos/orders/commit", payload);
    } catch (commitErr) {
      const status = commitErr?.status || commitErr?.statusCode || commitErr?.httpStatus;
      // The server refused and saved nothing. Ask a manager for their PIN and try the same sale again.
      if (status === 403 && APPROVAL_NEEDED_CODES.includes(commitErr?.code)) {
        isPaymentInProgress = false;
        currentSupervisorPin = "";
        openManagerApprovalModal(isZeroCollectMode, commitErr.message, () =>
          executeFinalSale(grandTotal, tender, root, paymentRef, customTenders, posAction));
        return;
      }
      const isRouteNotFound = status === 404 || status === 405;
      if (!isRouteNotFound) {
        // REC-04B: Unknown outcome (timeout, connection drop, 502-504).
        // Check transaction status using the EXACT transaction identity (idempotencyKey / saleAttemptId).
        // NEVER guess using "Reprint Last" (which could return a previous customer's bill).
        showToast("Checking transaction status\u2026", "info");
        try {
          const statusRes = await apiGet(`/pos/orders/status/${encodeURIComponent(idempotencyKey)}?cafeId=${encodeURIComponent(cafeId)}`);
          if (statusRes?.status === "COMPLETED" && (statusRes?.bill || statusRes?.data)) {
            res = statusRes;
            showToast(`Transaction verified: Bill ${statusRes.invoiceNumber || statusRes.billId}`, "mint");
          } else if (statusRes?.status === "PROCESSING") {
            throw new Error("Transaction is currently processing on server. Please wait a moment and verify again with this transaction identity.");
          } else {
            throw new Error(
              commitErr?.message ||
              "Sale commit outcome unconfirmed. Transaction not found on server; safe to retry with same transaction."
            );
          }
        } catch (statusErr) {
          if (res) {
            // Already recovered
          } else {
            // REC-13: Network unreachable during request — queue offline if CASH
            const isNetworkFailure = !status || status >= 500 || commitErr.name === "TypeError" || String(commitErr.message).includes("fetch");
            if (isNetworkFailure && tender === "CASH") {
              try {
                const queued = await offlineManager.enqueueSale({
                  ...payload,
                  totalPaisa: Math.round(grandTotal * 100),
                  subtotalPaisa: Math.round(subtotal * 100),
                  taxPaisa: Math.round(Math.round(gst * 100)),
                });
                showToast("Network unreachable. Saved Offline — queued in terminal IndexedDB.", "warning");
                cart = [];
                discountPaisa = 0;
                currentSupervisorPin = "";
                discountReason = "";
                cashReceivedAmount = 0;
                isPaymentInProgress = false;
                clearCartDraft();
                _offlinePendingCount = await offlineManager.getPendingCount(cafeId);
                openOfflineReceiptModal(queued);
                refreshPOSView(root);
                return;
              } catch (storageErr) {
                isPaymentInProgress = false;
                showToast("Storage error: offline sale could not be persisted. Sale NOT saved.", "error");
                return;
              }
            }
            throw statusErr;
          }
        }
      } else {
        // Route definitively absent (rolling deployment) — safe to use legacy endpoint
        console.warn("[POS] /pos/orders/commit not found on this server version (HTTP " + status + "), using /bills fallback");
        res = await apiPost("/bills", payload);
      }
    }

    const billData = res?.data || res?.bill || {
      billId: `BILL-${Date.now()}`,
      invoiceNumber: `ZAM-BILL-${Math.floor(100000 + Math.random() * 900000)}`,
      totalPaisa: Math.round(grandTotal * 100),
      subtotalPaisa: Math.round(subtotal * 100),
      taxPaisa: Math.round(Math.round(gst * 100)),
      lineItems: cartEntries.map((l) => ({
        itemNameSnapshot: lineName(l),
        quantity: l.qty,
        unitPricePaisa: Math.round(l.item.price * 100),
        modifiers: l.modifiers,
      })),
      paymentMethod: tender,
      tenders: tendersList,
    };

    // Surface any printer warning from the backend (non-fatal — DB commit is already done)
    if (res?.printerWarning || res?.printStatus === "FAILED") {
      showToast(
        `⚠️ Bill saved (${billData.invoiceNumber || billData.billId}). Printer offline — use Reprint when ready.`,
        "warning"
      );
    } else {
      showToast(
        posAction === "SAVE" ? `Bill saved: ${billData.invoiceNumber || billData.billId}` : `Payment of ₹${grandTotal} confirmed — receipt issued.`,
        "mint"
      );
    }

    // A057: Multilingual Soundbox spoken receipt announcement upon settlement
    if (posAction !== "SAVE" && grandTotal > 0) {
      speakSoundboxReceipt(grandTotal, soundboxLanguage || "en");
    }

    if (res?.unmappedPrinterWarnings?.length > 0) {
      showToast(
        `⚠️ KOT Alert: ${res.unmappedPrinterWarnings.length} item(s) unmapped to station printers routed to Expediter (${res.unmappedPrinterWarnings.map(w => w.itemName).join(", ")}).`,
        "warning"
      );
    }

    cart = [];
    discountPaisa = 0;
    currentSupervisorPin = "";
    discountReason = "";
    cashReceivedAmount = 0;
    activeCustomer = null;
    gstBuyer = null;
    customerAuthToken = "";
    isWalletOtpVerified = false;
    isPaymentInProgress = false;
    const cameFromHold = Boolean(getHeldSource());
    clearCartDraft();
    if (cameFromHold) await refreshOpenTickets();

    openReceiptModal(billData, false);
    refreshPOSView(root);
  } catch (err) {
    isPaymentInProgress = false;
    showToast(err.message || "Sale failed. Check network and try again.", "error");
    refreshPOSView(root);
  }
}

// REC-13: Canonical Offline Receipt (Pending Synchronization)
function openOfflineReceiptModal(queued) {
  const grandTotal = (queued.totalPaisa || 0) / 100;
  const cafeName = state.user?.primaryCafeName || (state.cafes?.find((c) => c.cafeId === queued.cafeId)?.name) || "Zamorin Outlet";

  openModal({
    title: `OFFLINE SALE — PENDING SYNCHRONIZATION`,
    maxWidth: "480px",
    body: `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">
        <div style="font-size:12px;"><span style="background:#fef3c7;color:#b45309;border:1px solid #fcd34d;padding:2px 8px;border-radius:4px;font-weight:700;font-size:11px;">OFFLINE CAPTURE (PENDING SYNC)</span></div>
        <div style="font-size:11px;font-family:monospace;color:var(--ink);">Ref: ${queued.localQueueId}</div>
      </div>

      <div class="pos-thermal-receipt" style="background:#fff;color:#000;padding:16px;border-radius:6px;border:1px solid #e2e8f0;font-family:'Courier New',Courier,monospace;">
        <div class="receipt-header" style="text-align:center;margin-bottom:12px;">
          <div class="receipt-title" style="font-size:16px;font-weight:bold;letter-spacing:1px;">ZAMORIN CAFE ESTATE</div>
          <div class="receipt-subtitle" style="font-size:11px;margin-top:2px;">${cafeName} · TERMINAL OFFLINE MODE</div>
          <div class="receipt-doc-type" style="font-size:11px;font-weight:bold;margin-top:4px;color:#b45309;">
            OFFLINE SALE — PENDING SYNCHRONIZATION
          </div>
        </div>
        <div class="receipt-row" style="display:flex;justify-content:space-between;font-size:11px;">
          <span>QUEUE ID: <strong>${queued.localQueueId}</strong></span>
          <span>${new Date(queued.capturedAtClient || Date.now()).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
        </div>
        <div class="receipt-row" style="display:flex;justify-content:space-between;font-size:11px;color:#64748b;">
          <span>CAPTURE DATE: ${(queued.capturedAtClient || new Date().toISOString()).substring(0, 10)}</span>
          <span>TENDER: CASH</span>
        </div>
        <div class="receipt-row" style="display:flex;justify-content:space-between;font-size:11px;color:#64748b;">
          <span>ATTEMPT ID: ${queued.saleAttemptId}</span>
        </div>
        <hr class="receipt-divider" style="border-top:1px dashed #94a3b8;margin:8px 0;" />

        <div style="display:flex;font-size:10px;font-weight:bold;color:#475569;border-bottom:1px solid #cbd5e1;padding-bottom:3px;margin-bottom:4px;">
          <span style="width:24px;">Sl.</span>
          <span style="flex:1;">Item</span>
          <span style="width:30px;text-align:center;">Qty</span>
          <span style="width:60px;text-align:right;">Amount</span>
        </div>

        ${queued.lineItems?.map((li, idx) => `
          <div style="display:flex;font-size:11px;padding:2px 0;">
            <span style="width:24px;color:#64748b;">${idx + 1}</span>
            <span style="flex:1;">${escapeHtml(li.itemNameSnapshot || li.name || 'Item')}</span>
            <span style="width:30px;text-align:center;">${li.quantity}</span>
            <span style="width:60px;text-align:right;font-weight:600;">₹${((li.unitPricePaisa * li.quantity) / 100).toFixed(0)}</span>
          </div>
        `).join("") || ""}

        <hr class="receipt-divider" style="border-top:1px dashed #94a3b8;margin:8px 0;" />
        <div style="display:flex;justify-content:space-between;font-weight:bold;font-size:13px;margin-top:4px;">
          <span>TOTAL CASH PAID:</span>
          <span>₹${money(grandTotal)}</span>
        </div>

        <div style="margin-top:12px;padding:8px;background:#fef3c7;border:1px dashed #d97706;border-radius:4px;font-size:10px;text-align:center;color:#92400e;line-height:1.4;">
          ⚠️ NOTICE: Captured during network outage. Stored durably in terminal IndexedDB. Official statutory GST invoice will be allocated upon server synchronization.
        </div>
      </div>
    `,
    saveLabel: "Print Offline Receipt",
    cancelLabel: "Close",
    onSave: () => {
      window.print();
    },
  });
}


// Café address, phone and the customer's link are added by the server when a saved bill is opened.
let receiptIdentity = null;
async function openReceiptModal(bill, isReprint = false) {
  const saved = bill.billId && !String(bill.billId).startsWith("PREVIEW") && navigator.onLine !== false;
  if (saved && !bill.publicInvoiceRef) {
    try {
      const res = await apiGet(`/bills/${encodeURIComponent(bill.billId)}`);
      const full = res?.data?.bill;
      if (full) {
        receiptIdentity = { cafeId: full.cafeId };
        for (const key of ["cafeName", "cafeLegalName", "cafeAddress", "cafePhone", "cafeEmail", "cafeFssai"]) receiptIdentity[key] = full[key];
        bill = { ...bill, ...full };
      }
    } catch {
      // The receipt still opens with what the till already has.
    }
  }
  if (!bill.cafeAddress && receiptIdentity?.cafeId === (bill.cafeId || resolvePosCafeId())) bill = { ...receiptIdentity, ...bill };
  const subtotal = bill.subtotalPaisa ? bill.subtotalPaisa / 100 : bill.totalPaisa ? bill.totalPaisa / 100 : 0;
  const gst = (bill.taxPaisa || 0) / 100;
  const grandTotal = bill.totalPaisa ? bill.totalPaisa / 100 : subtotal + gst;
  const cafeName = bill.cafeName || state.user?.primaryCafeName || (state.cafes?.find((c) => c.cafeId === bill.cafeId)?.name) || "Zamorin Outlet";
  const reprintCount = bill.reprints?.length || (isReprint ? 1 : 0);
  const isVoid = bill.status === "VOID" || bill.status === "CANCELLED";

  // Persistent paper width preference (80mm vs 58mm)
  let currentPaperWidth = (typeof localStorage !== "undefined" && localStorage.getItem("zamorin_pos_paper_width")) || "80";
  if (currentPaperWidth !== "58" && currentPaperWidth !== "80") currentPaperWidth = "80";

  const statusBadge = isVoid
    ? `<span style="background:#fee2e2;color:#b91c1c;border:1px solid #f87171;padding:2px 8px;border-radius:4px;font-weight:700;font-size:11px;">VOID — CANCELLED (NOT VALID)</span>`
    : (reprintCount > 0
      ? `<span style="background:#fef3c7;color:#b45309;border:1px solid #fcd34d;padding:2px 8px;border-radius:4px;font-weight:700;font-size:11px;">REPRINT #${reprintCount}</span>`
      : `<span style="background:#dcfce7;color:#15803d;border:1px solid #86efac;padding:2px 8px;border-radius:4px;font-weight:700;font-size:11px;">ORIGINAL</span>`);

  const savePdf = () => {
    const { blob, filename } = generateInvoicePdf(bill, { tradeName: cafeName });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    showToast(`Official Tax Invoice PDF saved: ${filename}`, "mint");
  };

  let isPrintingActive = false;
  const printThermal = async () => {
    if (isPrintingActive) return;
    isPrintingActive = true;
    const printBtn = document.getElementById("posReceiptPrintBtn");
    if (printBtn) {
      printBtn.disabled = true;
      printBtn.textContent = "⏳ Printing...";
    }

    // REC-04: Send print command to backend (logs PrintJob, generates thermal buffer)
    // then invoke browser print as the local rendering fallback.
    if (bill.billId && !bill.billId.startsWith("PREVIEW")) {
      try {
        await apiPost(`/pos/orders/${bill.billId}/print`, {
          reason: isReprint ? "Terminal duplicate receipt reprint" : "Terminal thermal print",
          paperWidth: currentPaperWidth,
        });
        showToast("Thermal print job queued on POS printer.", "mint");
      } catch (printErr) {
        // Non-fatal: log and fall through to browser print
        console.warn("[POS] Backend print endpoint error:", printErr.message);
        showToast("Printer bridge unavailable — printing via browser fallback.", "warning");
      }
    }
    window.print();
    setTimeout(() => {
      isPrintingActive = false;
      if (printBtn) {
        printBtn.disabled = false;
        printBtn.textContent = "🖨️ Thermal Print";
      }
    }, 800);
  };

  openModal({
    title: `Tax Invoice Receipt · ${bill.invoiceNumber || bill.billId}`,
    maxWidth: "500px",
    body: `
      <!-- Paper Width / Corporate View Selector -->
      <div class="receipt-profile-toggle-bar" style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;padding:6px 12px;background:var(--surface-sunken);border-radius:6px;border:1px solid var(--line);">
        <span style="font-size:11.5px;font-weight:700;color:var(--ink);">Format / Paper Profile:</span>
        <div style="display:inline-flex;gap:6px;">
          <button type="button" class="z-btn z-btn-ghost z-btn-sm" id="posViewToggleA4" style="padding:3px 10px;font-size:11px;font-weight:700;">📄 A4 Corporate</button>
          <button type="button" class="z-btn z-btn-sm ${currentPaperWidth === '80' ? 'z-btn-primary' : 'z-btn-ghost'}" id="posPaperToggle80" data-width="80" style="padding:3px 10px;font-size:11px;font-weight:700;">80mm Thermal</button>
          <button type="button" class="z-btn z-btn-sm ${currentPaperWidth === '58' ? 'z-btn-primary' : 'z-btn-ghost'}" id="posPaperToggle58" data-width="58" style="padding:3px 10px;font-size:11px;font-weight:700;">58mm Compact</button>
        </div>
      </div>

      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">
        <div style="font-size:12px;color:var(--muted);">Status: ${statusBadge}</div>
        <div style="font-size:11px;font-family:monospace;color:var(--ink);">Official ID: ${bill.invoiceNumber || bill.billId}</div>
      </div>

      <div id="pos-receipt-display-frame">
        ${renderPosThermalReceiptHtml(bill, { paperWidth: currentPaperWidth, tradeName: cafeName, isReprint })}
      </div>


      <!-- Action Panel -->
      <div class="receipt-action-panel" style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:16px;">
        <button type="button" class="z-btn z-btn-sm z-btn-secondary" id="posReceiptSaveBtn" style="justify-content:center;">
          💾 Save A4 PDF
        </button>
        <button type="button" class="z-btn z-btn-sm z-btn-secondary" id="posReceiptPrintBtn" style="justify-content:center;">
          🖨️ Thermal Print
        </button>
        <button type="button" class="z-btn z-btn-sm z-btn-primary" id="posReceiptSaveAndPrintBtn" style="justify-content:center;">
          ⚡ Save & Print
        </button>
        <button type="button" class="z-btn z-btn-ghost z-btn-sm" id="posReceiptReprintBtn" style="justify-content:center;">
          🔁 Reprint Receipt
        </button>
      </div>
    `,
    cancelLabel: "Close",
    saveLabel: "",
  });

  // Attach interactive button listeners & width toggle
  setTimeout(() => {
    const modalEl = document.getElementById("zamorin-global-modal");
    if (!modalEl) return;

    const receiptEl = modalEl.querySelector("#pos-thermal-receipt");
    const toggle80 = modalEl.querySelector("#posPaperToggle80");
    const toggle58 = modalEl.querySelector("#posPaperToggle58");

    const toggleA4 = modalEl.querySelector("#posViewToggleA4");
    const displayFrame = modalEl.querySelector("#pos-receipt-display-frame");
    const originalThermalHtml = displayFrame ? displayFrame.innerHTML : "";

    const setViewA4 = () => {
      if (displayFrame) {
        displayFrame.innerHTML = renderCorporateInvoiceHtml(bill, { tradeName: cafeName });
      }
      const modalCard = modalEl.querySelector(".modal-card");
      if (modalCard) modalCard.style.maxWidth = "820px";
      if (toggleA4) toggleA4.className = "z-btn z-btn-sm z-btn-primary";
      if (toggle80) toggle80.className = "z-btn z-btn-sm z-btn-outline";
      if (toggle58) toggle58.className = "z-btn z-btn-sm z-btn-outline";
    };

    const setPaperWidth = (w) => {
      currentPaperWidth = w;
      if (typeof localStorage !== "undefined") {
        localStorage.setItem("zamorin_pos_paper_width", w);
      }
      if (displayFrame) {
        displayFrame.innerHTML = renderPosThermalReceiptHtml(bill, { paperWidth: w, tradeName: cafeName, isReprint });
      }
      const modalCard = modalEl.querySelector(".modal-card");
      if (modalCard) modalCard.style.maxWidth = "500px";
      if (toggleA4) toggleA4.className = "z-btn z-btn-sm z-btn-outline";
      if (toggle80 && toggle58) {
        if (w === "80") {
          toggle80.className = "z-btn z-btn-sm z-btn-primary";
          toggle58.className = "z-btn z-btn-sm z-btn-outline";
        } else {
          toggle58.className = "z-btn z-btn-sm z-btn-primary";
          toggle80.className = "z-btn z-btn-sm z-btn-outline";
        }
      }
    };

    toggleA4?.addEventListener("click", () => setViewA4());
    toggle80?.addEventListener("click", () => setPaperWidth("80"));
    toggle58?.addEventListener("click", () => setPaperWidth("58"));

    modalEl.querySelector("#posReceiptSaveBtn")?.addEventListener("click", () => {
      savePdf();
    });

    modalEl.querySelector("#posReceiptPrintBtn")?.addEventListener("click", () => {
      printThermal();
    });

    // Atomic Save & Print (Section 51)
    modalEl.querySelector("#posReceiptSaveAndPrintBtn")?.addEventListener("click", () => {
      savePdf();
      printThermal();
    });

    // Audit-tracked Reprint (Section 52)
    modalEl.querySelector("#posReceiptReprintBtn")?.addEventListener("click", async () => {
      const confirmReprint = await confirmAction({
        title: "Confirm Receipt Reprint",
        message: `Generate duplicate receipt reprint for invoice ${bill.invoiceNumber || bill.billId}? This action is recorded in the operational audit log.`,
        confirmText: "Reprint Receipt",
        cancelText: "Cancel",
      });

      if (!confirmReprint) return;

      try {
        const res = await apiPost(`/bills/${bill.billId}/reprint`, { reason: "Customer request / terminal reprint" });
        showToast("Reprint logged to operational audit register.", "mint");
        closeModal();
        const updatedBill = { ...bill, reprints: res?.data?.reprints || [...(bill.reprints || []), { reprintedAt: new Date() }] };
        openReceiptModal(updatedBill, true);
      } catch (err) {
        showToast(err?.message || "Failed to log reprint", "coral");
      }
    });
  }, 50);
}

function openOpenTicketsModal(root) {
  openModal({
    title: "Open & Held Tickets",
    maxWidth: "520px",
    body: `
      <div style="display:flex;flex-direction:column;gap:10px;">
        ${openTicketsList.length ? openTicketsList.map((t) => `
          <div class="z-card" style="padding:10px;display:flex;justify-content:space-between;align-items:center;background:var(--surface-sunken);border:1px solid var(--line);">
            <div>
              <strong style="font-size:13px;color:var(--ink);">${t.holdName || t.tableNumber || t.tableToken || t.billId}</strong>
              <div style="font-size:10.5px;color:var(--muted);margin-top:2px;">${t.lineItems?.length || 0} items · ₹${(t.totalPaisa / 100).toFixed(0)}</div>
            </div>
            <div style="display:flex;gap:6px;">
              <button class="z-btn z-btn-sm z-btn-ghost" data-split-ticket="${t.billId}" style="font-size:11px;padding:3px 8px;color:var(--bronze-600);" type="button" title="Split Bill">
                ✂️ Split
              </button>
              <button class="z-btn z-btn-sm z-btn-primary" data-resume-ticket="${t.billId}" style="font-size:11px;padding:3px 8px;" type="button">
                Resume Ticket
              </button>
            </div>
          </div>
        `).join("") : `
          <p style="text-align:center;padding:24px;color:var(--muted);font-size:12.5px;">No open or held tickets at the moment.</p>
        `}
      </div>
    `,
    cancelLabel: "Close",
  });

  document.querySelectorAll("[data-split-ticket]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const bId = btn.dataset.splitTicket;
      const ticket = openTicketsList.find((t) => t.billId === bId);
      if (ticket) openSplitBillModal(ticket, root);
    });
  });

  document.querySelectorAll("[data-resume-ticket]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const bId = btn.dataset.resumeTicket;
      const ticket = openTicketsList.find((t) => t.billId === bId);
      if (ticket) {
        if (cart.length > 0) {
          confirmAction({
            title: "Replace Active Cart?",
            message: "Resuming this ticket will overwrite your current unsaved cart items.",
            confirmLabel: "Resume & Overwrite",
            onConfirm: () => {
              loadTicketIntoCart(ticket, root);
              closeModal();
            },
          });
        } else {
          loadTicketIntoCart(ticket, root);
          closeModal();
        }
      }
    });
  });
}

/** Rebuilds a ticket line with its size, options and combo choices from a saved bill line. */
function restoreLine(li) {
  const product = _menuCatalogue.find((p) => p.id === li.menuItemId);
  if (!product) {
    return { item: { id: li.menuItemId, name: li.itemNameSnapshot, price: li.unitPricePaisa / 100, taxRatePercent: li.taxRatePercent }, isOpenItem: Boolean(li.isOpenItem), modifiers: {} };
  }
  return {
    item: product,
    modifiers: {
      ...(li.variantSnapshot ? { variantId: li.variantSnapshot.variantId, variantName: li.variantSnapshot.name } : {}),
      options: li.modifierSnapshot || [],
      ...(li.comboSnapshot?.selections?.length ? { comboSelections: li.comboSnapshot.selections } : {}),
      modifierPricePaisa: li.unitPricePaisa - Math.round(product.price * 100),
    },
  };
}

function loadTicketIntoCart(ticket, root) {
  cart = ticket.lineItems.map((li) => ({
    lineId: `LINE-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
    ...restoreLine(li),
    qty: li.quantity,
    notes: li.itemNotes,
  }));
  activeServiceMode = ticket.serviceMode || "DINE_IN";
  setActiveTableNumber(ticket.tableNumber || activeTable);
  const cafeId = resolvePosCafeId();
  saveLocalHeldCarts(cafeId, getLocalHeldCarts(cafeId).filter((held) => held.billId !== ticket.billId));
  setHeldSource(ticket.billId);
  saveCartDraft();
  refreshPOSView(root);
}

function openInspectBillModal(order) {
  openModal({
    title: `Order 360 Inspection · ${order.invoiceNumber || order.billId}`,
    maxWidth: "500px",
    body: `
      <div style="display:flex;flex-direction:column;gap:10px;font-size:12.5px;">
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;background:var(--surface-sunken);padding:10px;border-radius:var(--radius-sm);">
          <div><span style="color:var(--muted);">Bill ID:</span> <strong>${order.billId}</strong></div>
          <div><span style="color:var(--muted);">Invoice:</span> <strong>${order.invoiceNumber}</strong></div>
          <div><span style="color:var(--muted);">Service Mode:</span> <strong>${order.serviceMode || order.orderType}</strong></div>
          <div><span style="color:var(--muted);">Table:</span> <strong>${order.tableNumber || "Counter"}</strong></div>
          <div><span style="color:var(--muted);">Business Date:</span> <strong>${order.businessDate}</strong></div>
          <div><span style="color:var(--muted);">Status:</span> <strong>${order.status}</strong></div>
        </div>

        <strong style="color:var(--ink);margin-top:2px;">Line Items & Modifiers</strong>
        <div style="max-height:180px;overflow-y:auto;display:flex;flex-direction:column;gap:5px;">
          ${order.lineItems?.map((li) => `
            <div style="display:flex;justify-content:space-between;padding:5px 7px;background:var(--surface-sunken);border-radius:4px;">
              <div>
                <strong>${li.quantity}× ${li.itemNameSnapshot}</strong>
                ${li.modifiers?.size ? `<div style="font-size:10.5px;color:var(--bronze-600);">${li.modifiers.size}, ${li.modifiers.milk}</div>` : ""}
              </div>
              <span style="font-family:var(--font-mono);font-weight:700;">₹${((li.unitPricePaisa * li.quantity) / 100).toFixed(0)}</span>
            </div>
          `).join("") || ""}
        </div>

        <div style="border-top:1px dashed var(--line);padding-top:6px;display:flex;justify-content:space-between;font-weight:800;font-size:14px;">
          <span>Net Total</span>
          <span style="font-family:var(--font-mono);color:var(--bronze-600);">₹${(order.totalPaisa / 100).toFixed(0)}</span>
        </div>
      </div>
    `,
    cancelLabel: "Close",
  });
}

function openRefundModal(order, root) {
  openModal({
    title: `Issue Controlled Refund · ${order.invoiceNumber || order.billId}`,
    maxWidth: "440px",
    body: `
      <div style="display:flex;flex-direction:column;gap:10px;font-size:12.5px;">
        <div style="background:var(--surface-sunken);padding:8px;border-radius:var(--radius-sm);">
          <div>Original Sale Total: <strong>₹${(order.totalPaisa / 100).toFixed(0)}</strong></div>
          <div>Original Tender: <strong>${order.paymentMethod}</strong></div>
        </div>

        <div>
          <label style="font-weight:700;display:block;margin-bottom:3px;">Refund Amount (₹)</label>
          <input type="number" id="refund-amount-input" class="z-input" value="${(order.totalPaisa / 100).toFixed(0)}" max="${(order.totalPaisa / 100).toFixed(0)}" min="1" style="font-size:13px;font-weight:700;" />
        </div>

        <div>
          <label style="font-weight:700;display:block;margin-bottom:3px;">Mandatory Reason</label>
          <select id="refund-reason-select" class="z-input z-select" style="font-size:12px;width:100%;">
            <option value="Customer Complaint">Customer Complaint / Quality Issue</option>
            <option value="Incorrect Item">Incorrect Item Prepared</option>
            <option value="Order Entry Error">Order Entry Error</option>
            <option value="Customer Changed Mind">Customer Changed Mind</option>
          </select>
        </div>
      </div>
    `,
    saveLabel: "Confirm & Process Refund",
    cancelLabel: "Cancel",
    onSave: async () => {
      const amountVal = Number(document.querySelector("#refund-amount-input")?.value) || 0;
      const reasonVal = document.querySelector("#refund-reason-select")?.value || "Customer Complaint";
      try {
        await apiPost(`/bills/${order.billId}/refund`, {
          refundType: amountVal >= order.totalPaisa / 100 ? "FULL" : "PARTIAL",
          amountPaisa: amountVal * 100,
          reason: reasonVal,
        });
        showToast("Refund processed successfully.", "mint");
        const listRes = await apiGet("/bills?limit=50");
        if (listRes?.data?.bills) pastOrdersList = listRes.data.bills;
        refreshPOSView(root);
      } catch (err) {
        showToast(err.message || "Failed to process refund", "error");
        return false;
      }
    },
  });
}

// Asks the server whether the PIN belongs to another manager of this café, and keeps it
// for this sale only. Masters do not need anyone else's approval.
async function confirmManagerApproval(pin, neededMessage) {
  if (state.role === ROLES.MASTER) return true;
  if (!pin) {
    showToast(neededMessage, "error");
    return false;
  }
  try {
    const res = await apiPost("/pos/supervisor/verify", { cafeId: resolvePosCafeId(), pin });
    currentSupervisorPin = pin;
    showToast(`Approved by ${res?.data?.approvedBy || "manager"}.`, "mint");
    return true;
  } catch (err) {
    showToast(err.message || "That PIN was not accepted.", "error");
    return false;
  }
}

const APPROVAL_NEEDED_CODES = ["FREE_BILL_APPROVAL_REQUIRED", "DISCOUNT_CEILING_EXCEEDED", "OPEN_ITEM_SUPERVISOR_REQUIRED", "CHARGE_EDIT_RESTRICTED"];

// Staff meals, free bills and large discounts need another manager's PIN.
function openManagerApprovalModal(isFreeBill, reason, onApproved) {
  const text = isFreeBill ? "A staff meal or free bill needs a manager's approval." : reason;
  openModal({
    title: "Manager approval needed",
    maxWidth: "420px",
    body: `
      <div style="display:flex;flex-direction:column;gap:10px;font-size:12.5px;">
        <p style="margin:0;">${escapeHtml(text || "This sale needs a manager's approval.")}</p>
        <div>
          <label for="sale-approval-pin" style="font-weight:700;display:block;margin-bottom:3px;">Manager PIN</label>
          <input type="password" id="sale-approval-pin" class="z-input" placeholder="Another manager's 6-digit PIN" inputmode="numeric" maxlength="6" autocomplete="off" />
        </div>
      </div>
    `,
    saveLabel: "Approve",
    cancelLabel: "Cancel",
    onSave: async () => {
      const pin = document.querySelector("#sale-approval-pin")?.value?.trim() || "";
      if (!(await confirmManagerApproval(pin, "Enter the manager's PIN."))) return false;
      // Let this window close before the receipt opens.
      setTimeout(onApproved, 0);
      return true;
    },
  });
  setTimeout(() => document.querySelector("#sale-approval-pin")?.focus(), 50);
}

function openVoidModal(order, root) {
  openModal({
    title: `Void Authorization · ${order.invoiceNumber || order.billId}`,
    maxWidth: "460px",
    body: `
      <div style="display:flex;flex-direction:column;gap:10px;font-size:12.5px;">
        <p style="color:var(--danger);font-weight:700;margin:0;">⚠️ Voiding will cancel this transaction and log an auditable event.</p>
        
        <div>
          <label style="font-weight:700;display:block;margin-bottom:3px;">Reason *</label>
          <select id="void-reason-select" class="z-input z-select" style="font-size:12.5px;width:100%;">
            <option value="MISTAKE_ENTRY">Mistake / Duplicate Order Entry</option>
            <option value="CUSTOMER_WALKOUT">Customer Left / Walkout</option>
            <option value="FOOD_QUALITY_ISSUE">Food / Drink Quality Issue</option>
            <option value="CHANGE_OF_MIND">Customer Changed Mind</option>
            <option value="TEST_BILL">Test / Training Bill</option>
            <option value="OTHER">Other Operational Reason</option>
          </select>
        </div>

        <div>
          <label for="void-stock-select" style="font-weight:700;display:block;margin-bottom:3px;">Was the order already made? *</label>
          <select id="void-stock-select" class="z-input z-select" style="font-size:12.5px;width:100%;">
            <option value="RESTOCK">No. Put the ingredients back in stock</option>
            <option value="NONE">Yes. Keep the ingredients as used</option>
          </select>
        </div>

        <div>
          <label style="font-weight:700;display:block;margin-bottom:3px;">Notes</label>
          <input type="text" id="void-reason-notes" class="z-input" placeholder="e.g. Guest canceled after 2 min, table switched" style="font-size:12px;" />
        </div>

        <div style="background:var(--surface-sunken);border:1px solid var(--line);border-radius:8px;padding:10px;">
          <div style="font-weight:700;margin-bottom:6px;color:var(--ink);">Manager approval</div>
          <div style="display:grid;grid-template-columns:1fr auto;gap:6px;align-items:center;">
            <input type="password" id="void-supervisor-pin" class="z-input" placeholder="Another manager's 6-digit PIN" inputmode="numeric" maxlength="6" autocomplete="off" style="font-size:12px;" />
            <button class="z-btn z-btn-sm z-btn-secondary" id="void-request-otp-btn" type="button" style="font-weight:700;font-size:11px;">
              📲 Request OTP
            </button>
          </div>
          <div id="void-otp-box" style="display:none;margin-top:8px;">
            <label style="font-size:11px;color:var(--muted);display:block;margin-bottom:2px;">Code emailed to the managers:</label>
            <input type="text" id="void-otp-input" class="z-input" placeholder="Enter 6-digit OTP" style="font-size:12px;font-family:var(--font-mono);font-weight:800;" />
          </div>
        </div>
      </div>
    `,
    saveLabel: "Authorize Void",
    saveVariant: "danger",
    cancelLabel: "Cancel",
    onSave: async () => {
      const reasonCode = document.querySelector("#void-reason-select")?.value || "OTHER";
      const notes = document.querySelector("#void-reason-notes")?.value?.trim() || "";
      const reason = notes ? `${reasonCode}: ${notes}` : reasonCode;
      const inventoryDisposition = document.querySelector("#void-stock-select")?.value || "NONE";
      const supervisorPin = document.querySelector("#void-supervisor-pin")?.value?.trim() || "";
      const otp = document.querySelector("#void-otp-input")?.value?.trim() || "";

      try {
        let cancelRes;
        try {
          cancelRes = await apiPost(`/bills/${encodeURIComponent(order.billId)}/confirm-cancel`, {
            reason,
            inventoryDisposition,
            supervisorPin,
            otp,
          });
        } catch (apiErr) {
          if (apiErr?.status !== 404 && apiErr?.status !== 405) throw apiErr;
          // Backward compatibility fallback to /void
          cancelRes = await apiPost(`/bills/${encodeURIComponent(order.billId)}/void`, {
            reason,
            inventoryDisposition,
            supervisorPin,
            otp,
          });
        }
        showToast("Bill voided.", "mint");
        closeModal();
        const listRes = await apiGet("/bills?limit=50");
        if (listRes?.data?.bills) pastOrdersList = listRes.data.bills;
        refreshPOSView(root);
      } catch (err) {
        showToast(err.message || "Cancellation authorization denied", "error");
        return false;
      }
    },
  });

  const otpBtn = document.querySelector("#void-request-otp-btn");
  if (otpBtn) {
    otpBtn.addEventListener("click", async () => {
      otpBtn.disabled = true;
      otpBtn.textContent = "⏳ Sending…";
      try {
        let res;
        try {
          res = await apiPost(`/bills/${encodeURIComponent(order.billId)}/request-cancel-otp`, { billId: order.billId });
        } catch (errFallback) {
          if (errFallback?.status !== 404 && errFallback?.status !== 405) throw errFallback;
          res = await apiPost("/pos/orders/request-void-otp", { billId: order.billId });
        }
        showToast(res?.data?.message || "A code was emailed to the managers.", "mint");
        const otpBox = document.querySelector("#void-otp-box");
        if (otpBox) {
          otpBox.style.display = "block";
        }
      } catch (err) {
        showToast(err.message || "Failed to dispatch OTP", "error");
      } finally {
        otpBtn.disabled = false;
        otpBtn.textContent = "📲 Request OTP";
      }
    });
  }
}

// A014: Persistent Held Carts Modal
function openHeldCartsModal(root) {
  const cafeId = resolvePosCafeId();
  const heldCarts = getLocalHeldCarts(cafeId);

  openModal({
    title: `Held Carts Queue · ${heldCarts.length} Active`,
    maxWidth: "540px",
    body: `
      <div style="display:flex;flex-direction:column;gap:10px;">
        ${heldCarts.length ? heldCarts.map((h, idx) => {
          const ageMin = Math.max(0, Math.floor((Date.now() - (h.timestamp || Date.now())) / 60000));
          const totalAmt = (h.totalPaisa || 0) / 100;
          return `
            <div class="z-card" style="padding:12px;display:flex;justify-content:space-between;align-items:center;background:var(--surface-sunken);border:1px solid var(--line);border-radius:8px;">
              <div style="flex:1;padding-right:10px;">
                <div style="display:flex;align-items:center;gap:6px;">
                  <strong style="font-size:13px;color:var(--ink);">${escapeHtml(h.holdName || `Held Cart #${idx + 1}`)}</strong>
                  <span style="font-size:10px;font-weight:700;color:var(--muted);background:var(--line);padding:2px 6px;border-radius:4px;">⏱️ ${ageMin}m ago</span>
                </div>
                <div style="font-size:11.5px;color:var(--muted);margin-top:3px;">
                  ${h.serviceMode} · ${h.cart?.length || 0} items (${(h.cart || []).map(l => `${l.qty}x ${l.item?.name}`).slice(0, 3).join(", ")}${h.cart?.length > 3 ? "..." : ""})
                </div>
                <div style="font-size:12.5px;font-weight:800;color:var(--bronze-600);margin-top:2px;">₹${totalAmt.toLocaleString("en-IN")}</div>
              </div>
              <div style="display:flex;gap:6px;">
                <button class="z-btn z-btn-sm z-btn-primary" data-resume-held="${h.id}" style="font-size:11.5px;padding:4px 10px;font-weight:700;" type="button">
                  Resume
                </button>
                <button class="z-btn z-btn-sm z-btn-ghost" data-discard-held="${h.id}" style="font-size:11.5px;padding:4px 8px;color:var(--danger);" type="button" title="Discard">
                  ✕
                </button>
              </div>
            </div>
          `;
        }).join("") : `
          <div style="text-align:center;padding:32px 10px;color:var(--muted);font-size:13px;">
            <div style="font-size:32px;margin-bottom:6px;">📦</div>
            No held carts parked locally. Active orders parked with ⏸️ Hold will appear here.
          </div>
        `}
      </div>
    `,
    cancelLabel: "Close",
  });

  document.querySelectorAll("[data-resume-held]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const heldId = btn.dataset.resumeHeld;
      const targetCart = heldCarts.find((c) => c.id === heldId);
      if (!targetCart) return;

      const performResume = () => {
        cart = (targetCart.cart || []).map(li => ({
          ...li,
          lineId: li.lineId || `LINE-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
        }));
        activeServiceMode = targetCart.serviceMode || activeServiceMode;
        if (targetCart.tableNumber) setActiveTableNumber(targetCart.tableNumber);
        if (targetCart.tableToken) activeToken = targetCart.tableToken;
        if (targetCart.guestCovers) guestCovers = targetCart.guestCovers;
        discountPaisa = targetCart.discountPaisa || 0;
        discountReason = targetCart.discountReason || "";

        // Remove resumed cart from storage
        const updated = heldCarts.filter((c) => c.id !== heldId);
        saveLocalHeldCarts(cafeId, updated);
        setHeldSource(targetCart.billId || "");
        saveCartDraft();
        closeModal();
        showToast("Held cart restored to active ticket.", "mint");
        refreshPOSView(root);
      };

      if (cart.length > 0) {
        confirmAction({
          title: "Overwrite Current Ticket?",
          message: "Resuming this held cart will replace your current unsaved ticket items.",
          confirmLabel: "Resume & Replace",
          onConfirm: performResume,
        });
      } else {
        performResume();
      }
    });
  });

  document.querySelectorAll("[data-discard-held]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const heldId = btn.dataset.discardHeld;
      confirmAction({
        title: "Discard Held Cart?",
        message: "This held order will be thrown away. It stays in the records as cancelled.",
        confirmLabel: "Discard",
        confirmVariant: "danger",
        onConfirm: async () => {
          const held = heldCarts.find((c) => c.id === heldId);
          if (held?.billId) {
            try {
              await apiPost(`/bills/tickets/${encodeURIComponent(held.billId)}/discard`, {});
            } catch (err) {
              // Already paid or discarded elsewhere: only this till's copy is left to remove.
              if (![404, 409].includes(err?.status)) { showToast(err.message || "The order was not discarded.", "error"); return; }
            }
            await refreshOpenTickets();
          }
          const updated = heldCarts.filter((c) => c.id !== heldId);
          saveLocalHeldCarts(cafeId, updated);
          closeModal();
          showToast("Held cart discarded.", "warning");
          refreshPOSView(root);
        },
      });
    });
  });
}

// A041: Open-Price Custom Item Entry Modal
function openOpenItemModal(root) {
  openModal({
    title: "Add Open-Price Custom Item",
    maxWidth: "460px",
    body: `
      <div style="display:flex;flex-direction:column;gap:12px;font-size:12.5px;">
        <div style="background:var(--surface-sunken);padding:8px 10px;border-radius:6px;border:1px solid var(--line);font-size:11.5px;color:var(--muted);">
          ℹ️ Open-Price items allow on-the-fly custom orders. Amounts above ₹5,000 strictly require manager PIN approval.
        </div>

        <div>
          <label style="font-weight:700;display:block;margin-bottom:3px;color:var(--ink);">Item Name / Description *</label>
          <input type="text" id="open-item-name" class="z-input" placeholder="e.g. Special Chef Platter / Customized Brew" style="font-size:12.5px;" />
        </div>

        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
          <div>
            <label style="font-weight:700;display:block;margin-bottom:3px;color:var(--ink);">Price in ₹ *</label>
            <input type="number" id="open-item-price" class="z-input" placeholder="e.g. 250" min="1" step="1" style="font-size:13px;font-weight:700;font-family:var(--font-mono);" />
          </div>
          <div>
            <label style="font-weight:700;display:block;margin-bottom:3px;color:var(--ink);">GST Slab</label>
            <select id="open-item-tax" class="z-input z-select" style="font-size:12.5px;width:100%;">
              <option value="5" selected>5% (Food & Bev)</option>
              <option value="0">0% (Exempt)</option>
              <option value="12">12% (Packaged)</option>
              <option value="18">18% (Merchandise)</option>
            </select>
          </div>
        </div>

        <div>
          <label style="font-weight:700;display:block;margin-bottom:3px;color:var(--ink);">Kitchen Station</label>
          <select id="open-item-station" class="z-input z-select" style="font-size:12.5px;width:100%;">
            <option value="Kitchen" selected>Main Kitchen</option>
            <option value="Bar">Coffee & Beverage Bar</option>
            <option value="Bakery">Bakery & Pastry Station</option>
          </select>
        </div>

        <div>
          <label style="font-weight:700;display:block;margin-bottom:3px;color:var(--ink);">Special Instructions / Preparation Note</label>
          <input type="text" id="open-item-notes" class="z-input" placeholder="e.g. Less sugar, extra crispy, gluten sensitive" style="font-size:12px;" />
        </div>

        <div id="open-item-supervisor-box" style="display:none;background:rgba(239,68,68,0.08);border:1px solid var(--danger);padding:10px;border-radius:8px;">
          <div style="font-size:11.5px;font-weight:800;color:var(--danger);margin-bottom:4px;">⚠️ Supervisor Authorization Required (> ₹5,000)</div>
          <label style="font-size:11px;color:var(--muted);display:block;margin-bottom:3px;">Manager PIN / Passcode</label>
          <input type="password" id="open-item-supervisor-pin" class="z-input" placeholder="Another manager's 6-digit PIN" inputmode="numeric" maxlength="6" autocomplete="off" style="font-size:12px;" />
        </div>
      </div>
    `,
    saveLabel: "Add to Ticket",
    cancelLabel: "Cancel",
    onSave: async () => {
      const name = document.querySelector("#open-item-name")?.value?.trim();
      const priceVal = Number(document.querySelector("#open-item-price")?.value) || 0;
      const taxRate = Number(document.querySelector("#open-item-tax")?.value) || 5;
      const station = document.querySelector("#open-item-station")?.value || "Kitchen";
      const notes = document.querySelector("#open-item-notes")?.value?.trim() || "";
      const pinVal = document.querySelector("#open-item-supervisor-pin")?.value?.trim() || "";

      if (!name) {
        showToast("Item name is required for open items.", "error");
        return false;
      }
      if (priceVal <= 0) {
        showToast("Please enter a valid price greater than ₹0.", "error");
        return false;
      }

      const isHighValue = priceVal > 5000;
      if (isHighValue) {
        if (!(await confirmManagerApproval(pinVal, "Open items above ₹5,000 need another manager's PIN."))) {
          const sBox = document.querySelector("#open-item-supervisor-box");
          if (sBox) sBox.style.display = "block";
          document.querySelector("#open-item-supervisor-pin")?.focus();
          return false;
        }
      }

      const lineId = `OPEN-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`;
      cart.push({
        lineId,
        item: {
          id: `OPEN-${Date.now()}`,
          name,
          price: priceVal,
          hasModifiers: false,
          isOpenItem: true,
          kitchenStation: station,
          taxRate,
        },
        qty: 1,
        isOpenItem: true,
        kitchenStation: station,
        taxRate,
        notes,
        supervisorAuthorized: isHighValue,
        supervisorUserId: isHighValue ? (state.user?.employeeId || "SUPERVISOR-9999") : undefined,
      });

      closeModal();
      showToast(`Added open item "${name}" (₹${priceVal}) to ticket.`, "mint");
      refreshPOSView(root);
    },
  });

  const priceInput = document.querySelector("#open-item-price");
  if (priceInput) {
    priceInput.addEventListener("input", () => {
      const val = Number(priceInput.value) || 0;
      const sBox = document.querySelector("#open-item-supervisor-box");
      if (sBox) {
        sBox.style.display = val > 5000 ? "block" : "none";
      }
    });
  }
}

// A013: Manual Order Discount Modal with 10% Cashier Guardrail
function openDiscountModal(root) {
  const subtotal = cartTotals().subtotal;

  if (subtotal <= 0) {
    showToast("Add items to the ticket before applying discounts.", "warning");
    return;
  }

  let discountType = "PERCENT"; // PERCENT | FLAT
  let currentPct = 10;

  openModal({
    title: "Apply Order Discount",
    maxWidth: "460px",
    body: `
      <div style="display:flex;flex-direction:column;gap:12px;font-size:12.5px;">
        <div style="display:flex;justify-content:space-between;align-items:center;background:var(--surface-sunken);padding:8px 12px;border-radius:6px;">
          <span>Ticket Subtotal:</span>
          <strong style="font-family:var(--font-mono);font-size:14px;color:var(--ink);">₹${money(subtotal)}</strong>
        </div>

        <div>
          <label style="font-weight:700;display:block;margin-bottom:4px;color:var(--ink);">Discount Mode</label>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;">
            <button class="z-btn z-btn-sm z-btn-primary" id="disc-mode-pct" type="button">Percentage (%)</button>
            <button class="z-btn z-btn-sm z-btn-ghost" id="disc-mode-flat" type="button">Flat Amount (₹)</button>
          </div>
        </div>

        <div id="disc-presets-row" style="display:flex;gap:6px;">
          ${[5, 10, 15, 20].map(pct => `
            <button class="z-btn z-btn-sm ${pct === 10 ? 'z-btn-primary' : 'z-btn-ghost'} disc-preset-btn" data-pct="${pct}" type="button" style="flex:1;font-weight:700;">
              ${pct}%
            </button>
          `).join("")}
        </div>

        <div>
          <label style="font-weight:700;display:block;margin-bottom:3px;color:var(--ink);" id="disc-input-label">Discount Percentage (%)</label>
          <input type="number" id="disc-value-input" class="z-input" value="${currentPct}" min="0" max="100" style="font-size:14px;font-weight:700;font-family:var(--font-mono);" />
          <div style="font-size:11px;color:var(--muted);margin-top:2px;" id="disc-calc-preview">
            Discount Amount: ₹${Math.round(subtotal * 0.1)}
          </div>
        </div>

        <div>
          <label style="font-weight:700;display:block;margin-bottom:3px;color:var(--ink);">Mandatory Reason *</label>
          <select id="disc-reason-select" class="z-input z-select" style="font-size:12.5px;width:100%;margin-bottom:4px;">
            <option value="Customer Goodwill">Customer Goodwill / Hospitality</option>
            <option value="Staff Meal Discount">Staff Meal / Partner Allowance</option>
            <option value="Manager Discretion">Manager Discretion</option>
            <option value="Happy Hour Promotion">Happy Hour / Promotional Campaign</option>
            <option value="Quality Concern">Food / Service Quality Goodwill</option>
            <option value="Other">Other (Audit Specified)</option>
          </select>
          <input type="text" id="disc-reason-custom" class="z-input" placeholder="Additional audit remarks (optional)" style="font-size:12px;" />
        </div>

        <div id="disc-supervisor-box" style="display:none;background:rgba(239,68,68,0.08);border:1px solid var(--danger);padding:10px;border-radius:8px;">
          <div style="font-size:11.5px;font-weight:800;color:var(--danger);margin-bottom:4px;">⚠️ Supervisor Authorization Required (> 10% ceiling)</div>
          <p style="font-size:11px;color:var(--muted);margin:0 0 4px;">Cashier discounts above 10% strictly require supervisor PIN override.</p>
          <input type="password" id="disc-supervisor-pin" class="z-input" placeholder="Another manager's 6-digit PIN" inputmode="numeric" maxlength="6" autocomplete="off" style="font-size:12px;" />
        </div>
      </div>
    `,
    saveLabel: "Apply Discount",
    cancelLabel: "Cancel",
    onSave: async () => {
      const val = Number(document.querySelector("#disc-value-input")?.value) || 0;
      const reasonSelect = document.querySelector("#disc-reason-select")?.value || "Manager Discretion";
      const customNotes = document.querySelector("#disc-reason-custom")?.value?.trim() || "";
      const reason = customNotes ? `${reasonSelect}: ${customNotes}` : reasonSelect;
      const pinVal = document.querySelector("#disc-supervisor-pin")?.value?.trim() || "";

      let calculatedDiscount = 0;
      let effectivePct = 0;
      if (discountType === "PERCENT") {
        effectivePct = val;
        calculatedDiscount = Math.floor(Math.min(subtotal, (subtotal * val) / 100) * 100) / 100;
      } else {
        calculatedDiscount = Math.min(subtotal, Math.round(val * 100) / 100);
        effectivePct = subtotal > 0 ? (calculatedDiscount / subtotal) * 100 : 0;
      }

      if (effectivePct > 10) {
        if (!(await confirmManagerApproval(pinVal, "Discounts above 10% need another manager's PIN."))) {
          const sBox = document.querySelector("#disc-supervisor-box");
          if (sBox) sBox.style.display = "block";
          document.querySelector("#disc-supervisor-pin")?.focus();
          return false;
        }
      }

      discountPaisa = Math.round(calculatedDiscount * 100);
      discountReason = reason;
      closeModal();
      showToast(`Applied ₹${calculatedDiscount} discount (${effectivePct.toFixed(0)}%).`, "mint");
      refreshPOSView(root);
    },
  });

  const updatePreview = () => {
    const val = Number(document.querySelector("#disc-value-input")?.value) || 0;
    const previewEl = document.querySelector("#disc-calc-preview");
    const sBox = document.querySelector("#disc-supervisor-box");
    let amt = 0;
    let pct = 0;
    if (discountType === "PERCENT") {
      pct = val;
      amt = Math.round((subtotal * val) / 100);
      if (previewEl) previewEl.textContent = `Discount Amount: ₹${amt.toLocaleString("en-IN")}`;
    } else {
      amt = Math.min(subtotal, val);
      pct = subtotal > 0 ? (amt / subtotal) * 100 : 0;
      if (previewEl) previewEl.textContent = `Effective Percentage: ${pct.toFixed(1)}% (₹${amt})`;
    }
    if (sBox) {
      sBox.style.display = pct > 10 ? "block" : "none";
    }
  };

  document.querySelector("#disc-mode-pct")?.addEventListener("click", () => {
    discountType = "PERCENT";
    document.querySelector("#disc-mode-pct").className = "z-btn z-btn-sm z-btn-primary";
    document.querySelector("#disc-mode-flat").className = "z-btn z-btn-sm z-btn-ghost";
    document.querySelector("#disc-presets-row").style.display = "flex";
    document.querySelector("#disc-input-label").textContent = "Discount Percentage (%)";
    document.querySelector("#disc-value-input").value = "10";
    document.querySelector("#disc-value-input").max = "100";
    updatePreview();
  });

  document.querySelector("#disc-mode-flat")?.addEventListener("click", () => {
    discountType = "FLAT";
    document.querySelector("#disc-mode-pct").className = "z-btn z-btn-sm z-btn-ghost";
    document.querySelector("#disc-mode-flat").className = "z-btn z-btn-sm z-btn-primary";
    document.querySelector("#disc-presets-row").style.display = "none";
    document.querySelector("#disc-input-label").textContent = "Discount Flat Amount (₹)";
    document.querySelector("#disc-value-input").value = Math.round(subtotal * 0.1);
    document.querySelector("#disc-value-input").max = subtotal;
    updatePreview();
  });

  document.querySelectorAll(".disc-preset-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const pct = Number(btn.dataset.pct);
      document.querySelector("#disc-value-input").value = pct;
      document.querySelectorAll(".disc-preset-btn").forEach(b => b.className = b === btn ? "z-btn z-btn-sm z-btn-primary disc-preset-btn" : "z-btn z-btn-sm z-btn-ghost disc-preset-btn");
      updatePreview();
    });
  });

  document.querySelector("#disc-value-input")?.addEventListener("input", updatePreview);
}

// F028–F031: Split Bill Modal (Even, Food & Beverage, By-Item)
function openSplitBillModal(bill, root) {
  let splitMode = "EVEN"; // EVEN | FOOD_BEV | ITEMS
  let evenCount = 2;
  const billTotal = (bill.totalPaisa || 0) / 100;
  const lines = bill.lineItems || [];

  openModal({
    title: `Split Bill · ${bill.invoiceNumber || bill.billId}`,
    maxWidth: "520px",
    body: `
      <div style="display:flex;flex-direction:column;gap:12px;font-size:12.5px;">
        <div style="display:flex;justify-content:space-between;align-items:center;background:var(--surface-sunken);padding:8px 12px;border-radius:6px;">
          <span>Original Bill Net:</span>
          <strong style="font-family:var(--font-mono);font-size:14px;color:var(--bronze-600);">₹${billTotal.toLocaleString("en-IN")}</strong>
        </div>

        <!-- Split Mode Navigation -->
        <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:6px;">
          <button class="z-btn z-btn-sm z-btn-primary" id="split-tab-even" type="button" style="font-weight:700;">Even Split</button>
          <button class="z-btn z-btn-sm z-btn-ghost" id="split-tab-foodbev" type="button" style="font-weight:700;">Food & Bev</button>
          <button class="z-btn z-btn-sm z-btn-ghost" id="split-tab-items" type="button" style="font-weight:700;">By-Item</button>
        </div>

        <!-- Tab 1: Even Split Content -->
        <div id="split-content-even" style="display:flex;flex-direction:column;gap:10px;">
          <div>
            <label style="font-weight:700;display:block;margin-bottom:4px;">Split Count (Guests)</label>
            <div style="display:flex;gap:6px;">
              ${[2, 3, 4, 5, 6].map(num => `
                <button class="z-btn z-btn-sm ${num === 2 ? 'z-btn-primary' : 'z-btn-ghost'} split-count-btn" data-count="${num}" type="button" style="flex:1;font-weight:800;">
                  ${num}
                </button>
              `).join("")}
            </div>
          </div>
          <div id="even-split-preview" style="background:var(--surface-sunken);padding:10px;border-radius:8px;border:1px solid var(--line);">
            <!-- Rendered by updateEvenPreview() -->
          </div>
        </div>

        <!-- Tab 2: Food & Bev Content -->
        <div id="split-content-foodbev" style="display:none;flex-direction:column;gap:10px;">
          <p style="margin:0;color:var(--muted);font-size:12px;">Automatically segregates Food / Bakery items from Hot / Cold Beverages into two separate parent/child bills.</p>
          <div style="background:var(--surface-sunken);padding:10px;border-radius:8px;border:1px solid var(--line);font-size:11.5px;">
            <div style="font-weight:700;color:var(--ink);margin-bottom:4px;">Detected Categorization:</div>
            ${lines.map(l => {
              const name = l.itemNameSnapshot || l.item?.name || "Item";
              const isBev = /coffee|tea|brew|latte|shake|beverage|smoothie|soda|water|juice|mojito/i.test(name);
              return `
                <div style="display:flex;justify-content:space-between;padding:2px 0;">
                  <span>${l.quantity}x ${name}</span>
                  <span class="z-badge" style="font-size:9.5px;padding:1px 6px;background:${isBev ? 'rgba(59,130,246,0.15);color:#2563eb' : 'rgba(217,119,6,0.15);color:#d97706'};">
                    ${isBev ? "🥤 Beverage" : "🍽️ Food"}
                  </span>
                </div>
              `;
            }).join("")}
          </div>
        </div>

        <!-- Tab 3: By-Item Content -->
        <div id="split-content-items" style="display:none;flex-direction:column;gap:10px;">
          <p style="margin:0;color:var(--muted);font-size:12px;">Assign line items across Share A and Share B:</p>
          <div style="max-height:180px;overflow-y:auto;display:flex;flex-direction:column;gap:6px;">
            ${lines.map((l, idx) => `
              <div style="display:flex;justify-content:space-between;align-items:center;padding:6px;background:var(--surface-sunken);border-radius:6px;border:1px solid var(--line);">
                <div>
                  <strong style="color:var(--ink);font-size:12px;">${l.quantity}x ${l.itemNameSnapshot || l.item?.name || "Item"}</strong>
                  <div style="font-size:11px;color:var(--muted);font-family:var(--font-mono);">₹${(((l.unitPricePaisa || 0) * l.quantity) / 100).toFixed(0)}</div>
                </div>
                <select class="z-input z-select item-split-assign" data-line-idx="${idx}" style="font-size:11px;padding:2px 6px;">
                  <option value="A" selected>Bill A</option>
                  <option value="B">Bill B</option>
                </select>
              </div>
            `).join("")}
          </div>
        </div>
      </div>
    `,
    saveLabel: "Execute Bill Split",
    cancelLabel: "Cancel",
    onSave: async () => {
      try {
        if (bill.isActiveCart) {
          const cafeId = resolvePosCafeId();
          const existingHeld = getLocalHeldCarts(cafeId);

          if (splitMode === "EVEN") {
            const totalP = bill.totalPaisa || 0;
            const basePaisa = Math.floor(totalP / evenCount);
            const remPaisa = totalP % evenCount;
            for (let i = 1; i < evenCount; i++) {
              const shareAmt = basePaisa + (i < remPaisa ? 1 : 0);
              existingHeld.unshift({
                id: `HOLD-SPLIT-${Date.now()}-${i}`,
                timestamp: Date.now(),
                holdName: `${activeTable || 'Order'} (Share ${i + 1} of ${evenCount})`,
                serviceMode: activeServiceMode,
                tableNumber: activeServiceMode === "DINE_IN" ? activeTable : "",
                tableToken: activeServiceMode === "TAKEAWAY" ? activeToken : "",
                guestCovers: 1,
                cart: [{
                  lineId: `SPLIT-${Date.now()}-${i}`,
                  item: { id: `SPLIT-${i}`, name: `Share ${i + 1} of ${evenCount}`, price: shareAmt / 100, isOpenItem: true, taxRate: 5 },
                  qty: 1,
                  isOpenItem: true,
                  taxRate: 5,
                }],
                discountPaisa: 0,
                totalPaisa: shareAmt,
              });
            }
            saveLocalHeldCarts(cafeId, existingHeld);
            const share1Amt = basePaisa + (0 < remPaisa ? 1 : 0);
            cart = [{
              lineId: `SPLIT-${Date.now()}-0`,
              item: { id: `SPLIT-0`, name: `Share 1 of ${evenCount}`, price: share1Amt / 100, isOpenItem: true, taxRate: 5 },
              qty: 1,
              isOpenItem: true,
              taxRate: 5,
            }];
            discountPaisa = 0;
            currentSupervisorPin = "";
            closeModal();
            showToast(`Active order split into ${evenCount} equal shares. Share 1 on ticket; remaining parked in Held Carts.`, "mint");
            refreshPOSView(root);
            return;
          } else if (splitMode === "FOOD_BEV") {
            const bevLines = [];
            const foodLines = [];
            cart.forEach((l) => {
              const isBev = /coffee|tea|brew|latte|shake|beverage|smoothie|soda|water|juice|mojito/i.test(l.item?.name || "");
              if (isBev) bevLines.push(l);
              else foodLines.push(l);
            });
            if (!bevLines.length || !foodLines.length) {
              showToast("Cart needs both Food and Beverage items to split by category.", "warning");
              return false;
            }
            existingHeld.unshift({
              id: `HOLD-FOOD-${Date.now()}`,
              timestamp: Date.now(),
              holdName: `${activeTable || 'Order'} (Food Items)`,
              serviceMode: activeServiceMode,
              tableNumber: activeServiceMode === "DINE_IN" ? activeTable : "",
              tableToken: activeServiceMode === "TAKEAWAY" ? activeToken : "",
              guestCovers,
              cart: foodLines,
              discountPaisa: 0,
              totalPaisa: foodLines.reduce((acc, l) => acc + l.item.price * l.qty * 100, 0),
            });
            saveLocalHeldCarts(cafeId, existingHeld);
            cart = bevLines;
            closeModal();
            showToast("Beverages retained on ticket; Food lines parked in Held Carts queue.", "mint");
            refreshPOSView(root);
            return;
          } else {
            const assigns = Array.from(document.querySelectorAll(".item-split-assign"));
            const shareALines = [];
            const shareBLines = [];
            assigns.forEach((sel) => {
              const idx = Number(sel.dataset.lineIdx);
              const line = cart[idx];
              if (!line) return;
              if (sel.value === "A") shareALines.push(line);
              else shareBLines.push(line);
            });
            if (!shareALines.length || !shareBLines.length) {
              showToast("Both Bill A and Bill B must contain at least 1 item line.", "warning");
              return false;
            }
            existingHeld.unshift({
              id: `HOLD-SHAREB-${Date.now()}`,
              timestamp: Date.now(),
              holdName: `${activeTable || 'Order'} (Share B)`,
              serviceMode: activeServiceMode,
              tableNumber: activeServiceMode === "DINE_IN" ? activeTable : "",
              tableToken: activeServiceMode === "TAKEAWAY" ? activeToken : "",
              guestCovers,
              cart: shareBLines,
              discountPaisa: 0,
              totalPaisa: shareBLines.reduce((acc, l) => acc + l.item.price * l.qty * 100, 0),
            });
            saveLocalHeldCarts(cafeId, existingHeld);
            cart = shareALines;
            closeModal();
            showToast("Share A retained on ticket; Share B parked in Held Carts queue.", "mint");
            refreshPOSView(root);
            return;
          }
        }

        if (splitMode === "EVEN") {
          await apiPost("/pos/orders/split-evenly", {
            originalBillId: bill.billId,
            splitCount: evenCount,
          });
          showToast(`Successfully split bill evenly into ${evenCount} parts.`, "mint");
          closeModal();
          const listRes = await apiGet("/bills?limit=50");
          if (listRes?.data?.bills) pastOrdersList = listRes.data.bills;
          refreshPOSView(root);
        } else if (splitMode === "FOOD_BEV") {
          await apiPost("/pos/orders/split-food-beverage", {
            originalBillId: bill.billId,
          });
          showToast("Successfully split into Food & Beverage bills.", "mint");
          closeModal();
          const listRes = await apiGet("/bills?limit=50");
          if (listRes?.data?.bills) pastOrdersList = listRes.data.bills;
          refreshPOSView(root);
        } else {
          const assigns = Array.from(document.querySelectorAll(".item-split-assign"));
          const splitAItems = [];
          const splitBItems = [];
          assigns.forEach((sel) => {
            const idx = Number(sel.dataset.lineIdx);
            const line = lines[idx];
            if (!line) return;
            const entry = {
              menuItemId: line.menuItemId || line.item?.id,
              itemNameSnapshot: line.itemNameSnapshot || line.item?.name,
              unitPricePaisa: line.unitPricePaisa || Math.round((line.item?.price || 0) * 100),
              quantity: line.quantity,
              modifiers: line.modifiers || {},
              itemNotes: line.itemNotes || "",
            };
            if (sel.value === "A") splitAItems.push(entry);
            else splitBItems.push(entry);
          });

          if (!splitAItems.length || !splitBItems.length) {
            showToast("Both Bill A and Bill B must have at least 1 item line.", "error");
            return false;
          }

          await apiPost("/pos/orders/split-items", {
            originalBillId: bill.billId,
            splitGroups: [
              { label: "Share A", lineItems: splitAItems },
              { label: "Share B", lineItems: splitBItems },
            ],
          });
          showToast("Successfully split bill by assigned items.", "mint");
          closeModal();
          const listRes = await apiGet("/bills?limit=50");
          if (listRes?.data?.bills) pastOrdersList = listRes.data.bills;
          refreshPOSView(root);
        }
      } catch (err) {
        showToast(err.message || "Split bill failed", "error");
        return false;
      }
    },
  });

  const updateEvenPreview = () => {
    const previewEl = document.querySelector("#even-split-preview");
    if (!previewEl) return;
    const totalP = bill.totalPaisa || 0;
    const basePaisa = Math.floor(totalP / evenCount);
    const remPaisa = totalP % evenCount;
    const shares = Array.from({ length: evenCount }, (_, i) => (basePaisa + (i < remPaisa ? 1 : 0)) / 100);

    previewEl.innerHTML = `
      <div style="font-weight:700;color:var(--ink);margin-bottom:6px;">Calculated Even Portions (Minor-Unit Exact):</div>
      <div style="display:flex;flex-direction:column;gap:4px;">
        ${shares.map((s, idx) => `
          <div style="display:flex;justify-content:space-between;font-size:12px;">
            <span>Share ${idx + 1} of ${evenCount}:</span>
            <strong style="font-family:var(--font-mono);color:var(--ink);">₹${s.toFixed(2)}</strong>
          </div>
        `).join("")}
      </div>
      <div style="margin-top:6px;padding-top:4px;border-top:1px dashed var(--line);font-size:11px;color:var(--muted);text-align:right;">
        Sum: ₹${(shares.reduce((a, b) => a + b, 0)).toFixed(2)} (100% paise conserved)
      </div>
    `;
  };

  updateEvenPreview();

  document.querySelector("#split-tab-even")?.addEventListener("click", () => {
    splitMode = "EVEN";
    document.querySelector("#split-tab-even").className = "z-btn z-btn-sm z-btn-primary";
    document.querySelector("#split-tab-foodbev").className = "z-btn z-btn-sm z-btn-ghost";
    document.querySelector("#split-tab-items").className = "z-btn z-btn-sm z-btn-ghost";
    document.querySelector("#split-content-even").style.display = "flex";
    document.querySelector("#split-content-foodbev").style.display = "none";
    document.querySelector("#split-content-items").style.display = "none";
  });

  document.querySelector("#split-tab-foodbev")?.addEventListener("click", () => {
    splitMode = "FOOD_BEV";
    document.querySelector("#split-tab-even").className = "z-btn z-btn-sm z-btn-ghost";
    document.querySelector("#split-tab-foodbev").className = "z-btn z-btn-sm z-btn-primary";
    document.querySelector("#split-tab-items").className = "z-btn z-btn-sm z-btn-ghost";
    document.querySelector("#split-content-even").style.display = "none";
    document.querySelector("#split-content-foodbev").style.display = "flex";
    document.querySelector("#split-content-items").style.display = "none";
  });

  document.querySelector("#split-tab-items")?.addEventListener("click", () => {
    splitMode = "ITEMS";
    document.querySelector("#split-tab-even").className = "z-btn z-btn-sm z-btn-ghost";
    document.querySelector("#split-tab-foodbev").className = "z-btn z-btn-sm z-btn-ghost";
    document.querySelector("#split-tab-items").className = "z-btn z-btn-sm z-btn-primary";
    document.querySelector("#split-content-even").style.display = "none";
    document.querySelector("#split-content-foodbev").style.display = "none";
    document.querySelector("#split-content-items").style.display = "flex";
  });

  document.querySelectorAll(".split-count-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      evenCount = Number(btn.dataset.count);
      document.querySelectorAll(".split-count-btn").forEach(b => b.className = b === btn ? "z-btn z-btn-sm z-btn-primary split-count-btn" : "z-btn z-btn-sm z-btn-ghost split-count-btn");
      updateEvenPreview();
    });
  });
}

// F028-F031: Split Bill for Active Unpaid Cart
function openSplitActiveCartModal(root) {
  if (!cart.length) {
    showToast("Cart is empty. Add menu items before splitting bill.", "warning");
    return;
  }
  const { grandTotal } = cartTotals();

  const mockCartBill = {
    billId: `CART-${Date.now()}`,
    invoiceNumber: `Active Ticket · ${activeTable || activeServiceMode}`,
    totalPaisa: Math.round(grandTotal * 100),
    lineItems: cart.map((l) => ({
      menuItemId: l.item?.id,
      itemNameSnapshot: l.item?.name || "Item",
      unitPricePaisa: Math.round((l.item?.price || 0) * 100),
      quantity: l.qty,
      modifiers: l.modifiers || {},
      itemNotes: l.notes || "",
      item: l.item,
    })),
    isActiveCart: true,
  };
  openSplitBillModal(mockCartBill, root);
}

// F065 & F066: Attach Customer to POS Ticket
function openAttachCustomerModal(root) {
  openModal({
    title: "Attach Customer & Loyalty Profile",
    maxWidth: "480px",
    body: `
      <div style="display:flex;flex-direction:column;gap:12px;font-size:12.5px;">
        <div style="display:flex;gap:6px;">
          <input type="text" id="cust-search-input" class="z-input" placeholder="Search customer by mobile or name..." style="font-size:12.5px;flex:1;" />
          <button class="z-btn z-btn-sm z-btn-primary" id="cust-search-btn" type="button" style="font-weight:700;">🔍 Search</button>
        </div>

        <div id="cust-search-results" style="max-height:220px;overflow-y:auto;display:flex;flex-direction:column;gap:6px;">
          <div style="text-align:center;padding:24px 10px;color:var(--muted);font-size:12px;">
            Enter mobile number or name to search directory.
          </div>
        </div>

        <div style="border-top:1px dashed var(--line);padding-top:10px;display:flex;justify-content:space-between;align-items:center;">
          <span style="font-size:11.5px;color:var(--muted);">New customer?</span>
          <button class="z-btn z-btn-sm z-btn-ghost" id="cust-quick-create-btn" type="button" style="font-size:11.5px;font-weight:700;color:var(--bronze-600);">
            ➕ Quick Enrol Member
          </button>
        </div>
      </div>
    `,
    cancelLabel: "Close",
  });

  const searchInput = document.querySelector("#cust-search-input");
  const searchBtn = document.querySelector("#cust-search-btn");
  const resultsContainer = document.querySelector("#cust-search-results");

  const runSearch = async () => {
    const q = searchInput?.value?.trim();
    if (!q) return;
    resultsContainer.innerHTML = '<div style="text-align:center;padding:16px;color:var(--muted);">Searching...</div>';
    try {
      const res = await apiGet(`/customers?search=${encodeURIComponent(q)}&limit=10`);
      const list = res?.data?.customers || [];
      if (!list.length) {
        resultsContainer.innerHTML = '<div style="text-align:center;padding:16px;color:var(--muted);">No matching customers found.</div>';
        return;
      }
      resultsContainer.innerHTML = list.map((c) => `
        <div class="z-card" style="padding:10px;display:flex;justify-content:space-between;align-items:center;background:var(--surface-sunken);border:1px solid var(--line);border-radius:6px;">
          <div>
            <div style="display:flex;align-items:center;gap:6px;">
              <strong style="color:var(--ink);">${escapeHtml(c.name)}</strong>
              <span class="z-badge" style="font-size:9.5px;padding:1px 5px;background:var(--bronze-500);color:#ffffff;">${c.tier || 'BRONZE'}</span>
            </div>
            <div style="font-size:11px;color:var(--muted);font-family:var(--font-mono);margin-top:2px;">
              ${escapeHtml(c.phone)} · ${c.pointsBalance || 0} pts · ₹${((c.walletBalancePaise || 0) / 100).toFixed(0)} wallet
            </div>
          </div>
          <button class="z-btn z-btn-sm z-btn-primary select-cust-attach-btn" data-cust-id="${c.customerId}" type="button" style="font-size:11px;padding:3px 10px;font-weight:700;">
            Attach
          </button>
        </div>
      `).join("");

      resultsContainer.querySelectorAll(".select-cust-attach-btn").forEach((b) => {
        b.addEventListener("click", () => {
          const cId = b.dataset.custId;
          const found = list.find((item) => item.customerId === cId);
          if (found) {
            activeCustomer = found;
            customerAuthToken = "";
            closeModal();
            showToast(`Customer ${found.name} attached to ticket.`, "mint");
            refreshPOSView(root);
          }
        });
      });
    } catch (err) {
      resultsContainer.innerHTML = `<div style="text-align:center;padding:16px;color:var(--danger);font-size:12px;">${err.message || 'Search failed'}</div>`;
    }
  };

  searchBtn?.addEventListener("click", runSearch);
  searchInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      runSearch();
    }
  });

  document.querySelector("#cust-quick-create-btn")?.addEventListener("click", () => {
    openQuickEnrolModal(root);
  });
}

// Quick Customer Enrolment Modal
function openQuickEnrolModal(root) {
  openModal({
    title: "Quick Member Enrolment",
    maxWidth: "440px",
    body: `
      <div style="display:flex;flex-direction:column;gap:10px;font-size:12.5px;">
        <div>
          <label style="font-weight:700;display:block;margin-bottom:3px;color:var(--ink);">Customer Name *</label>
          <input type="text" id="quick-cust-name" class="z-input" placeholder="e.g. Rahul Sharma" style="font-size:12.5px;" />
        </div>
        <div>
          <label style="font-weight:700;display:block;margin-bottom:3px;color:var(--ink);">Mobile Number *</label>
          <input type="tel" id="quick-cust-phone" class="z-input" placeholder="e.g. 9876543210" style="font-size:12.5px;font-family:var(--font-mono);" />
        </div>
        <div>
          <label style="font-weight:700;display:block;margin-bottom:3px;color:var(--ink);">Email (Optional)</label>
          <input type="email" id="quick-cust-email" class="z-input" placeholder="e.g. rahul@example.com" style="font-size:12.5px;" />
        </div>
      </div>
    `,
    saveLabel: "Enrol & Attach",
    cancelLabel: "Cancel",
    onSave: async () => {
      const name = document.querySelector("#quick-cust-name")?.value?.trim();
      const phone = document.querySelector("#quick-cust-phone")?.value?.trim();
      const email = document.querySelector("#quick-cust-email")?.value?.trim();
      if (!name || !phone) {
        showToast("Name and mobile number are required.", "error");
        return false;
      }
      try {
        const res = await apiPost("/customers", { name, phone, email });
        const created = res?.data?.customer || res?.data;
        if (created) {
          activeCustomer = created;
          customerAuthToken = "";
          closeModal();
          showToast(`Customer ${name} enrolled & attached.`, "mint");
          refreshPOSView(root);
        }
      } catch (err) {
        showToast(err.message || "Failed to enrol member", "error");
        return false;
      }
    },
  });
}

// F066: Customer OTP Challenge & Unmasking Modal
function openCustomerOtpModal(customer, root) {
  let challengeId = "";

  openModal({
    title: `Customer OTP Verification · ${customer.name}`,
    maxWidth: "440px",
    body: `
      <div style="display:flex;flex-direction:column;gap:12px;font-size:12.5px;">
        <div style="background:var(--surface-sunken);padding:8px 10px;border-radius:6px;border:1px solid var(--line);font-size:11.5px;color:var(--muted);">
          🔒 Customer mobile number is masked (${escapeHtml(customer.phone)}). Send an OTP to customer's mobile to authorize profile unmasking and high-value redemptions.
        </div>

        <div style="display:flex;justify-content:space-between;align-items:center;">
          <span style="font-weight:700;color:var(--ink);">Send 6-Digit Challenge</span>
          <button class="z-btn z-btn-sm z-btn-secondary" id="pos-send-otp-btn" type="button" style="font-weight:700;font-size:11.5px;">
            📲 Send OTP
          </button>
        </div>

        <div id="pos-otp-entry-section" style="display:none;flex-direction:column;gap:8px;">
          <label style="font-weight:700;color:var(--ink);display:block;">Enter 6-Digit Verification OTP *</label>
          <input type="text" id="pos-customer-otp-input" class="z-input" placeholder="e.g. 123456" maxlength="6" style="font-size:14px;font-family:var(--font-mono);font-weight:800;letter-spacing:4px;text-align:center;" />
        </div>
      </div>
    `,
    saveLabel: "Verify OTP",
    cancelLabel: "Cancel",
    onSave: async () => {
      const otpVal = document.querySelector("#pos-customer-otp-input")?.value?.trim();
      if (!challengeId || !otpVal) {
        showToast("Please request and enter the 6-digit OTP.", "error");
        return false;
      }
      try {
        const res = await apiPost("/customers/otp/verify", {
          challengeId,
          otp: otpVal,
          customerId: customer.customerId,
        });
        if (res?.data?.verified) {
          customerAuthToken = res.data.authorizationToken;
          if (activeCustomer) {
            activeCustomer.phone = res.data.unmaskedPhone || activeCustomer.phone;
            activeCustomer.isPhoneMasked = false;
          }
          closeModal();
          showToast("Customer verified via OTP. Mobile unmasked.", "mint");
          refreshPOSView(root);
        }
      } catch (err) {
        showToast(err.message || "OTP verification failed", "error");
        return false;
      }
    },
  });

  const sendBtn = document.querySelector("#pos-send-otp-btn");
  sendBtn?.addEventListener("click", async () => {
    sendBtn.disabled = true;
    sendBtn.textContent = "⏳ Sending...";
    try {
      const res = await apiPost("/customers/otp/request", {
        customerId: customer.customerId,
      });
      challengeId = res?.data?.challengeId;
      showToast(res?.data?.otp ? "Code requested, but no SMS service is connected. The customer cannot receive it." : (res?.data?.message || "Code requested."), res?.data?.otp ? "error" : "success");
      const entrySection = document.querySelector("#pos-otp-entry-section");
      if (entrySection) entrySection.style.display = "flex";
      const input = document.querySelector("#pos-customer-otp-input");
      if (input) input.value = "";
    } catch (err) {
      showToast(err.message || "Failed to dispatch OTP", "error");
    } finally {
      sendBtn.disabled = false;
      sendBtn.textContent = "📲 Resend OTP";
    }
  });
}

// F230 & A078: Customer Milestone & Occasion Detection
function getCustomerOccasion(customer) {
  if (!customer) return null;
  const now = new Date();
  const currentMonth = now.getMonth() + 1;
  const currentDay = now.getDate();

  // Check Birthday
  if (customer.dateOfBirth) {
    const dob = new Date(customer.dateOfBirth);
    if (!isNaN(dob.getTime()) && dob.getMonth() + 1 === currentMonth && dob.getDate() === currentDay) {
      return {
        type: "BIRTHDAY",
        icon: "🎂",
        title: "Customer Birthday Today!",
        message: `Today is ${customer.name}'s birthday! Offer complimentary dessert or celebratory beverage.`,
        suggestedAction: "Birthday Treat",
      };
    }
  }

  // Check Anniversary
  if (customer.anniversary) {
    const anniv = new Date(customer.anniversary);
    if (!isNaN(anniv.getTime()) && anniv.getMonth() + 1 === currentMonth && anniv.getDate() === currentDay) {
      return {
        type: "ANNIVERSARY",
        icon: "💍",
        title: "Anniversary Celebration Today!",
        message: `Today is ${customer.name}'s wedding anniversary! Greet customer & extend café congratulations.`,
        suggestedAction: "Anniversary Treat",
      };
    }
  }

  // Check Regular Patron Milestone Visits
  const visits = Number(customer.totalVisits || customer.visitCount || 0);
  if (visits > 0 && visits % 5 === 0) {
    return {
      type: "MILESTONE",
      icon: "⭐",
      title: `${visits}th Visit Milestone!`,
      message: `${customer.name} has reached ${visits} lifetime visits. Acknowledge patron loyalty.`,
      suggestedAction: "Patron Milestone",
    };
  }

  return null;
}

// F249: Real-Time Negative Feedback Alert Siren
function playSirenBeep() {
  try {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return;
    const audioCtx = new AudioContextClass();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = "sawtooth";
    osc.frequency.setValueAtTime(880, audioCtx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(440, audioCtx.currentTime + 0.35);
    gain.gain.setValueAtTime(0.2, audioCtx.currentTime);
    gain.gain.linearRampToValueAtTime(0.01, audioCtx.currentTime + 0.35);
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start();
    osc.stop(audioCtx.currentTime + 0.4);
  } catch (_) {}
}

export function triggerNegativeFeedbackSiren(feedbackData = {}) {
  const rating = feedbackData?.rating || 1;
  const table = feedbackData?.tableNumber || feedbackData?.table || "Table 04";
  const comment = feedbackData?.comment || "Food served cold and iced beverage was melted.";
  const customerName = feedbackData?.customerName || "Seated Guest";

  if (!activeSirenAudioInterval) {
    playSirenBeep();
    activeSirenAudioInterval = setInterval(playSirenBeep, 900);
  }

  let sirenBanner = document.querySelector("#pos-siren-banner");
  if (!sirenBanner) {
    sirenBanner = document.createElement("div");
    sirenBanner.id = "pos-siren-banner";
    sirenBanner.style.cssText = `
      position: fixed;
      top: 0;
      left: 0;
      right: 0;
      z-index: 99999;
      background: linear-gradient(90deg, #dc2626, #991b1b, #dc2626);
      color: #ffffff;
      padding: 12px 20px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      box-shadow: 0 4px 20px rgba(220,38,38,0.6);
      font-family: inherit;
    `;
    document.body.appendChild(sirenBanner);
  }

  sirenBanner.innerHTML = `
    <div style="display:flex;align-items:center;gap:12px;">
      <span style="font-size:24px;">🚨</span>
      <div>
        <div style="font-weight:900;font-size:13.5px;letter-spacing:0.5px;text-transform:uppercase;">
          CRITICAL SERVICE RECOVERY ALERT — ${rating}-STAR RATING AT ${escapeHtml(table)}
        </div>
        <div style="font-size:12px;opacity:0.95;margin-top:2px;">
          Guest: <strong>${escapeHtml(customerName)}</strong> · Feedback: "<em>${escapeHtml(comment)}</em>"
        </div>
      </div>
    </div>
    <div style="display:flex;gap:8px;">
      <button class="z-btn z-btn-sm" id="pos-siren-recover-btn" style="background:#ffffff;color:#dc2626;font-weight:800;border:none;padding:6px 14px;cursor:pointer;border-radius:6px;">
        🏃 Dispatch Manager Tableside
      </button>
      <button class="z-btn z-btn-sm" id="pos-siren-silence-btn" style="background:rgba(0,0,0,0.3);color:#ffffff;border:1px solid rgba(255,255,255,0.4);padding:6px 12px;cursor:pointer;border-radius:6px;">
        🔇 Silence Siren
      </button>
    </div>
  `;

  document.querySelector("#pos-siren-silence-btn")?.addEventListener("click", () => {
    if (activeSirenAudioInterval) {
      clearInterval(activeSirenAudioInterval);
      activeSirenAudioInterval = null;
    }
    sirenBanner?.remove();
  });

  document.querySelector("#pos-siren-recover-btn")?.addEventListener("click", () => {
    if (activeSirenAudioInterval) {
      clearInterval(activeSirenAudioInterval);
      activeSirenAudioInterval = null;
    }
    sirenBanner?.remove();
    showToast(`Floor Captain & Manager alerted for immediate service recovery at ${table}!`, "warning");
  });
}

// F234 & F236: Customer Wallet 4-Digit SMS OTP Challenge Dialog
function openWalletOtpChallengeModal(customer, root, amount, onVerified) {
  // The code is created and checked by the server only. It is never generated, shown or pre-filled here.
  let challengeId = "";
  let isSending = false;

  openModal({
    title: `Customer wallet OTP · ₹${amount.toFixed(2)}`,
    maxWidth: "440px",
    body: `
      <div style="display:flex;flex-direction:column;gap:12px;font-size:12.5px;">
        <div style="background:var(--surface-sunken);padding:10px 12px;border-radius:6px;border:1px solid var(--line);">
          <div style="display:flex;justify-content:space-between;margin-bottom:4px;">
            <span style="color:var(--muted);">Customer:</span>
            <strong>${escapeHtml(customer.name)} (${escapeHtml(customer.phone)})</strong>
          </div>
          <div style="display:flex;justify-content:space-between;margin-bottom:4px;">
            <span style="color:var(--muted);">Available wallet:</span>
            <strong style="color:var(--success);">₹${((customer.walletBalancePaise || 0) / 100).toFixed(2)}</strong>
          </div>
          <div style="display:flex;justify-content:space-between;">
            <span style="color:var(--muted);">Amount to deduct:</span>
            <strong style="color:var(--ink);font-size:13px;">₹${amount.toFixed(2)}</strong>
          </div>
        </div>
        <div style="font-size:11.5px;color:var(--muted);line-height:1.4;">Using wallet money needs a one-time code that the customer receives. The server checks the code.</div>
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <span style="font-weight:700;color:var(--ink);">Send code to customer:</span>
          <button class="z-btn z-btn-sm z-btn-secondary" id="pos-send-wallet-otp-btn" type="button" style="font-weight:700;font-size:11.5px;">Send code</button>
        </div>
        <div id="pos-wallet-otp-status" role="status" aria-live="polite" style="display:none;font-size:11.5px;padding:6px 8px;border-radius:4px;"></div>
        <div>
          <label style="font-weight:700;display:block;margin-bottom:4px;color:var(--ink);" for="pos-wallet-otp-input">Enter the 6-digit code *</label>
          <input type="text" inputmode="numeric" autocomplete="one-time-code" id="pos-wallet-otp-input" class="z-input" maxlength="6"
            style="font-size:18px;letter-spacing:6px;text-align:center;font-weight:800;font-family:var(--font-mono);" />
        </div>
      </div>
    `,
    saveLabel: "Verify and use wallet",
    cancelLabel: "Cancel",
    onSave: async () => {
      const enteredOtp = document.querySelector("#pos-wallet-otp-input")?.value?.trim();
      if (!challengeId) { showToast("Send the code first.", "error"); return false; }
      if (!/^\d{6}$/.test(enteredOtp || "")) { showToast("Enter the 6-digit code.", "error"); return false; }
      try {
        const res = await apiPost("/customers/otp/verify", { challengeId, otp: enteredOtp, customerId: customer.customerId });
        if (!res?.data?.verified) { showToast("The code was not accepted.", "error"); return false; }
        if (res.data.authorizationToken) customerAuthToken = res.data.authorizationToken;
      } catch (err) {
        showToast(err?.message || "The code could not be verified.", "error");
        return false;
      }
      isWalletOtpVerified = true;
      showToast("Code verified.", "success");
      if (typeof onVerified === "function") onVerified(); else refreshPOSView(root);
      return true;
    },
  });

  const sendBtn = document.querySelector("#pos-send-wallet-otp-btn");
  const statusDiv = document.querySelector("#pos-wallet-otp-status");
  const note = (msg, ok) => {
    if (!statusDiv) return;
    statusDiv.style.display = "block";
    statusDiv.style.background = "var(--surface-raised)";
    statusDiv.style.color = ok ? "var(--success)" : "var(--danger)";
    statusDiv.textContent = msg;
  };

  sendBtn?.addEventListener("click", async () => {
    if (isSending) return;
    isSending = true;
    sendBtn.disabled = true;
    sendBtn.textContent = "Sending…";
    try {
      const res = await apiPost("/customers/otp/request", { customerId: customer.customerId, purpose: "WALLET_DEBIT" });
      challengeId = res?.data?.challengeId || "";
      if (!challengeId) throw new Error("The server did not return a challenge.");
      if (res?.data?.otp) {
        // Server is in test mode: it returned the code instead of sending it. Never reveal it here.
        note("No SMS service is connected, so the customer cannot receive this code. Ask the owner to connect a delivery service.", false);
      } else {
        note(res?.data?.message || "Code requested.", true);
      }
    } catch (err) {
      challengeId = "";
      note(err?.message || "The code could not be sent.", false);
    } finally {
      sendBtn.disabled = false;
      sendBtn.textContent = "Send again";
      isSending = false;
    }
  });
}

if (typeof window !== "undefined") {
  window.triggerNegativeFeedbackSiren = triggerNegativeFeedbackSiren;
}

// A022: Shift Table Modal
function openShiftTableModal(root) {
  const cafeId = resolvePosCafeId();
  if (!cafeId) {
    showToast("Select a café before shifting a table.", "warning");
    return;
  }
  if (!activeTableId) {
    showToast("Select an origin table first.", "warning");
    return;
  }
  const availableTables = posTables.filter(
    (table) => table.tableId !== activeTableId && table.status !== "BLOCKED" && !table.activeSessionId
  );
  if (!availableTables.length) {
    showToast("No free destination tables are available.", "warning");
    return;
  }

  openModal({
    title: `Shift Dining Table · From ${activeTable}`,
    maxWidth: "460px",
    body: `
      <div style="display:flex;flex-direction:column;gap:12px;font-size:12.5px;">
        <div style="background:var(--surface-sunken);padding:8px 10px;border-radius:6px;border:1px solid var(--line);font-size:11.5px;color:var(--muted);">
          ℹ️ Relocating an active table session transfers covers, items, and prints a Shifted KOT notification to kitchen stations.
        </div>
        <div>
          <label style="font-weight:700;display:block;margin-bottom:3px;color:var(--ink);">Origin Table</label>
          <input type="text" class="z-input" value="${escapeHtml(activeTable)}" disabled style="font-size:12.5px;background:var(--surface-sunken);" />
        </div>
        <div>
          <label style="font-weight:700;display:block;margin-bottom:3px;color:var(--ink);">Destination Table *</label>
          <select id="shift-destination-table" class="z-input z-select" style="font-size:12.5px;width:100%;">
            ${availableTables.map((table) => `<option value="${escapeHtml(table.tableId)}">${escapeHtml(table.tableNumber)}${table.section ? ` · ${escapeHtml(table.section)}` : ""}</option>`).join("")}
          </select>
        </div>
        <div>
          <label style="font-weight:700;display:block;margin-bottom:3px;color:var(--ink);">Reason for Shift</label>
          <select id="shift-reason-select" class="z-input z-select" style="font-size:12px;width:100%;">
            <option value="Guest requested patio / window table">Guest requested patio / window table</option>
            <option value="Larger party joined — table size upgrade">Larger party joined — table size upgrade</option>
            <option value="Air conditioning / comfort adjustment">Air conditioning / comfort adjustment</option>
            <option value="Table maintenance / cleaning">Table maintenance / cleaning</option>
            <option value="Cashier operational reallocation">Cashier operational reallocation</option>
          </select>
        </div>
      </div>
    `,
    saveLabel: "Execute Table Shift",
    cancelLabel: "Cancel",
    onSave: async () => {
      const toTableId = document.querySelector("#shift-destination-table")?.value;
      const reason = document.querySelector("#shift-reason-select")?.value || "Guest requested change";
      if (!toTableId) {
        showToast("Please choose a destination table.", "error");
        return false;
      }
      try {
        const res = await apiPost("/pos/tables/shift", {
          cafeId,
          fromTableId: activeTableId,
          toTableId,
          reason,
        });
        const destination = posTables.find((table) => table.tableId === toTableId);
        if (destination) {
          activeTableId = destination.tableId;
          activeTable = destination.tableNumber;
        }
        await loadPosTables();
        closeModal();
        showToast(res?.message || `Table shifted to ${destination?.tableNumber || toTableId} — KOT shift notification emitted.`, "mint");
        refreshPOSView(root);
      } catch (err) {
        showToast(err.message || "Failed to shift table", "error");
        return false;
      }
    },
  });
}

// F027: Merge Tables Modal
function openMergeTableModal(root) {
  const cafeId = resolvePosCafeId();
  if (!cafeId) {
    showToast("Select a café before merging tables.", "warning");
    return;
  }
  if (!activeTableId) {
    showToast("Select a target table first.", "warning");
    return;
  }
  const otherTables = posTables.filter(
    (table) => table.tableId !== activeTableId && table.status !== "BLOCKED"
  );
  if (!otherTables.length) {
    showToast("No other tables are available to merge.", "warning");
    return;
  }

  openModal({
    title: `Merge Dining Tables · Target: ${activeTable}`,
    maxWidth: "480px",
    body: `
      <div style="display:flex;flex-direction:column;gap:12px;font-size:12.5px;">
        <div style="background:var(--surface-sunken);padding:8px 10px;border-radius:6px;border:1px solid var(--line);font-size:11.5px;color:var(--muted);">
          ℹ️ Merging consolidates multiple table sessions, orders, and guest covers into the target table, releasing merged tables.
        </div>
        <div>
          <label style="font-weight:700;display:block;margin-bottom:3px;color:var(--ink);">Target Table (Retains Consolidated Bill)</label>
          <input type="text" class="z-input" value="${escapeHtml(activeTable)}" disabled style="font-size:12.5px;background:var(--surface-sunken);" />
        </div>
        <div>
          <label style="font-weight:700;display:block;margin-bottom:4px;color:var(--ink);">Select Source Table(s) to Merge In *</label>
          <div style="display:flex;flex-direction:column;gap:6px;max-height:160px;overflow-y:auto;background:var(--surface-sunken);padding:8px;border-radius:6px;border:1px solid var(--line);">
            ${otherTables.map((table, idx) => `
              <label style="display:flex;align-items:center;gap:6px;font-size:12px;cursor:pointer;">
                <input type="checkbox" class="merge-source-table-cb" value="${escapeHtml(table.tableId)}" ${idx === 0 ? "checked" : ""} />
                <span>${escapeHtml(table.tableNumber)}${table.section ? ` · ${escapeHtml(table.section)}` : ""}${table.activeSessionId ? " (Occupied)" : ""}</span>
              </label>
            `).join("")}
          </div>
        </div>
      </div>
    `,
    saveLabel: "Merge Tables",
    cancelLabel: "Cancel",
    onSave: async () => {
      const selectedSources = Array.from(document.querySelectorAll(".merge-source-table-cb:checked")).map((cb) => cb.value);
      if (!selectedSources.length) {
        showToast("Select at least one source table to merge.", "error");
        return false;
      }
      try {
        const res = await apiPost("/pos/tables/merge", {
          cafeId,
          targetTableId: activeTableId,
          sourceTableIds: selectedSources,
        });
        await loadPosTables();
        closeModal();
        showToast(res?.message || `Tables merged into ${activeTable} — consolidated KOT emitted.`, "mint");
        refreshPOSView(root);
      } catch (err) {
        showToast(err.message || "Failed to merge tables", "error");
        return false;
      }
    },
  });
}

function openRegisterModal(root) {
  openModal({
    title: "Cash Register & Shift Controls",
    maxWidth: "460px",
    body: `
      <div style="display:flex;flex-direction:column;gap:12px;font-size:12.5px;">
        ${activeRegisterSession ? `
          <div style="background:var(--surface-sunken);padding:10px;border-radius:var(--radius-sm);border:1px solid var(--line);">
            <div style="display:flex;justify-content:space-between;margin-bottom:3px;">
              <span>Session: <strong>${activeRegisterSession.registerSessionId}</strong></span>
              <span class="z-badge success">ACTIVE</span>
            </div>
            <div>Opening Float: <strong>₹${(activeRegisterSession.openingFloatPaisa / 100).toFixed(0)}</strong></div>
            <div>Cash Sales: <strong>₹${(activeRegisterSession.totalCashSalesPaisa / 100).toFixed(0)}</strong></div>
            <div>Expected Cash: <strong>₹${(activeRegisterSession.expectedCashPaisa / 100).toFixed(0)}</strong></div>
          </div>

          <div>
            <label style="font-weight:700;display:block;margin-bottom:3px;">Blind Cash Close (Counted Cash in Drawer)</label>
            <input type="number" id="counted-cash-input" class="z-input" placeholder="Enter physical cash count in ₹..." style="font-size:13px;font-weight:700;" />
          </div>
        ` : `
          <div style="text-align:center;padding:16px 0;">
            <p style="color:var(--muted);margin-bottom:10px;">No register currently open for this terminal.</p>
            <div>
              <label style="font-weight:700;display:block;margin-bottom:3px;text-align:left;">Opening Float (₹)</label>
              <input placeholder="e.g. 2000" type="number" id="opening-float-input" class="z-input" style="font-size:13px;font-weight:700;margin-bottom:10px;" />
            </div>
          </div>
        `}
      </div>
    `,
    saveLabel: activeRegisterSession ? "Declare Count & Close Register" : "Open Register Session",
    cancelLabel: "Cancel",
    onSave: async () => {
      if (activeRegisterSession) {
        const countedText = document.querySelector("#counted-cash-input")?.value ?? "";
        const counted = Number(countedText);
        if (countedText === "" || !(counted >= 0)) { showToast("Count the drawer and enter the amount first.", "error"); return false; }
        try {
          const res = await apiPost("/bills/register/session/close", {
            registerSessionId: activeRegisterSession.registerSessionId,
            countedCashPaisa: Math.round(counted * 100),
            closingDeclarationNote: "Certified physical drawer count by cashier.",
          });
          activeRegisterSession = null;
          showToast(res.message || "Register session closed successfully.", "mint");
          refreshPOSView(root);
        } catch (err) {
          showToast(err.message || "Failed to close register", "error");
          return false;
        }
      } else {
        const floatText = document.querySelector("#opening-float-input")?.value ?? "";
        const floatVal = Number(floatText);
        if (floatText === "" || !(floatVal >= 0)) { showToast("Enter the cash in the drawer. Enter 0 if it is empty.", "error"); return false; }
        const cafeId = resolvePosCafeId();
        if (!cafeId) {
          showToast("Select a café before opening the register.", "danger");
          const cafeSelector = document.querySelector("#global-cafe-selector") || document.querySelector("#ctx-cafe-selector");
          if (cafeSelector) cafeSelector.focus();
          return;
        }
        try {
          const res = await apiPost("/bills/register/session/open", {
            cafeId,
            registerId: "REG-01",
            openingFloatPaisa: floatVal * 100,
          });
          activeRegisterSession = res.data;
          showToast(`Register opened with ₹${floatVal} float.`, "mint");
          refreshPOSView(root);
        } catch (err) {
          showToast(err.message || "Failed to open register", "error");
          return false;
        }
      }
    },
  });
}

function refreshPOSView(root) {
  const activeId = document.activeElement?.id || null;
  const cursorStart = document.activeElement?.selectionStart;
  const cursorEnd = document.activeElement?.selectionEnd;
  const content = root.querySelector(".pos-workspace, .past-orders-workspace, .pos-grid-layout") || root;
  content.innerHTML = renderPOS();
  wirePOSEventListeners(root);
  if (activeId) {
    const el = root.querySelector("#" + activeId);
    if (el) {
      el.focus();
      if (typeof cursorStart === "number" && typeof cursorEnd === "number" && el.setSelectionRange) {
        el.setSelectionRange(cursorStart, cursorEnd);
      }
    }
  }
}
