/**
 * New orders on a phone: a small screen for accepting web, phone and delivery-app orders
 * when the till is not free.
 */
import { apiGet, apiPost } from "../../apiClient.js";
import { showToast } from "../../components.js";
import { askText } from "../../utils/dialogs.js";
import { esc, rupees, pickCafe } from "./channelOrderKit.js";
import { state } from "../../state.js";

const CHANNELS = { QR_ORDER: "Table QR", TABLE_SERVICE: "Waiter", DIRECT_WEB: "Web", PHONE: "Phone", AGGREGATOR: "Delivery app" };
const REFRESH_MS = 30000;
let timer = null;
let cafeId = "";

export function renderEmergencyTerminal() {
  return `<div data-new-orders style="width:100%; max-width:640px; margin:0 auto; padding-bottom:40px;">
    <header style="display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; margin-bottom:16px;">
      <h1 style="font-size:22px; margin:0;">New orders</h1><span data-picker></span>
      <span style="display:flex; gap:8px;">
        <button class="z-btn z-btn-secondary" data-act="pause" type="button">Pause web orders 30 min</button>
        <button class="z-btn z-btn-secondary" data-act="resume" type="button">Resume</button></span>
    </header>
    <div data-list aria-live="polite">Loading…</div></div>`;
}

export function wireEmergencyTerminal(container) {
  const root = (container || document).querySelector("[data-new-orders]");
  clearInterval(timer);

  const load = async () => {
    const list = root.querySelector("[data-list]");
    try {
      const { orders } = await apiGet(`/channels/emergency-orders?cafeId=${encodeURIComponent(cafeId)}`, { bypassCache: true });
      list.innerHTML = orders.map(orderCard).join("")
        || `<p style="padding:48px 0; text-align:center; color:var(--muted);">No orders are waiting. This list checks for new ones every 30 seconds.</p>`;
    } catch (err) {
      list.innerHTML = `<p style="padding:48px 0; text-align:center;">${esc(err.message || "The orders could not be loaded.")}</p>`;
    }
  };

  root.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-act]");
    if (!button) return;
    const { act, id } = button.dataset;
    try {
      if (act === "pause") {
        await apiPost("/channels/pause", { cafeId, durationMinutes: 30, reason: "Kitchen busy" });
        showToast("Web orders are paused for 30 minutes.", "success");
      } else if (act === "resume") {
        await apiPost("/channels/aggregators/resume", { cafeId });
        showToast("Web orders are open again.", "success");
      } else {
        const reason = act === "REJECT"
          ? await askText({ title: "Refuse this order", label: "Reason", required: true, okLabel: "Refuse order" }) : undefined;
        if (act === "REJECT" && !reason) return;
        button.disabled = true;
        await apiPost(`/channels/emergency-orders/${encodeURIComponent(id)}/decision`, { cafeId, decision: act, reason });
        showToast(act === "ACCEPT" ? "Order accepted." : "Order refused.", "success");
        await load();
      }
    } catch (err) {
      button.disabled = false;
      showToast(err.message || "That did not work. Please try again.", "error");
    }
  });

  (async () => {
    try {
      const preferred = state.cafeContext?.cafeId || state.selectedCafeId || state.user?.primaryCafeId;
      const cafe = await pickCafe(root.querySelector("[data-picker]"), preferred, (chosen) => { cafeId = chosen.cafeId; load(); });
      cafeId = cafe?.cafeId || "";
    } catch { /* the list below reports the connection problem */ }
    await load();
  })();

  timer = setInterval(() => (root.isConnected ? load() : clearInterval(timer)), REFRESH_MS);
}

function orderCard(order) {
  const minutes = Math.max(0, Math.round((Date.now() - new Date(order.receivedAt)) / 60000));
  const customer = order.customer || {};
  return `<article class="z-card" style="padding:16px; margin-bottom:12px;">
    <div style="display:flex; justify-content:space-between; gap:12px;"><strong>${esc(order.orderNumber)} · ${CHANNELS[order.channel] || esc(order.channel)}</strong><strong>${rupees(order.pricing?.totalPaisa)}</strong></div>
    <p style="margin:4px 0 10px; color:var(--muted);">${minutes} min ago · ${esc(customer.name || "Guest")} ${esc(customer.phone || "")}${customer.deliveryAddress ? `<br>${esc(customer.deliveryAddress)}` : ""}</p>
    ${(order.lineItems || []).map((i) => `<div>${i.quantity} × ${esc(i.itemNameSnapshot)}${i.itemNotes ? ` (${esc(i.itemNotes)})` : ""}</div>`).join("")}
    <div style="display:flex; gap:10px; margin-top:14px;">
      <button class="z-btn z-btn-primary" data-act="ACCEPT" data-id="${esc(order.orderId)}" type="button" style="flex:1; min-height:44px;">Accept</button>
      <button class="z-btn z-btn-secondary" data-act="REJECT" data-id="${esc(order.orderId)}" type="button" style="flex:1; min-height:44px;">Refuse</button></div>
  </article>`;
}
