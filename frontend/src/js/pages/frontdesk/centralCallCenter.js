/**
 * Phone order desk: staff pick the café, look up the caller, and send a takeaway,
 * delivery or table booking to that café.
 */
import { apiGet, apiPost } from "../../apiClient.js";
import { showToast } from "../../components.js";
import { state } from "../../state.js";
import {
  esc, rupees, categoryLabel, flattenMenu, chooseItem, addToCart, changeQty, cartPaisa, cartTaxPaisa, cartForServer, newOrderKey,
} from "./channelOrderKit.js";

let cart = [];
let menu = [];
let fees = {};
let orderKey = "";

const field = (label, control) => `<label style="display:block; margin-bottom:12px; font-size:13px; font-weight:600;">${label}${control}</label>`;

export function renderCallCenter() {
  return `
    <div class="page-enter" data-phone-desk style="width:100%; max-width:1280px; margin:0 auto; padding-bottom:60px;">
      <header style="display:flex; justify-content:space-between; align-items:end; gap:16px; flex-wrap:wrap; margin-bottom:20px;">
        <div><h1 style="margin:0; font-size:24px;">Phone orders</h1>
          <p style="margin:4px 0 0; color:var(--muted);">Take an order or a table booking while the customer is on the line.</p></div>
        ${field("Café", `<select class="z-input z-select" name="cafe" style="min-width:220px;"></select>`)}
      </header>
      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(290px, 1fr)); gap:20px; align-items:start;">
        <section class="z-card" style="padding:18px;">
          <h2 style="font-size:16px; margin:0 0 14px;">Caller</h2>
          ${field("Phone number", `<span style="display:flex; gap:8px;"><input class="z-input" name="phone" type="tel" inputmode="tel" autocomplete="off" maxlength="16" style="flex:1; min-width:0;" />
            <button class="z-btn z-btn-secondary" type="button" data-act="lookup">Look up</button></span>`)}
          ${field("Name", `<input class="z-input" name="name" maxlength="80" autocomplete="off" style="width:100%;" />`)}
          ${field("This is for", `<select class="z-input z-select" name="kind" style="width:100%;">
            <option value="TAKEAWAY">Takeaway</option><option value="DELIVERY">Delivery</option><option value="BOOKING">Table booking</option></select>`)}
          <div data-for="DELIVERY" hidden>${field("Delivery address", `<textarea class="z-input" name="address" rows="3" maxlength="300" style="width:100%;"></textarea>`)}</div>
          <div data-for="BOOKING" hidden>${field("Number of guests", `<input class="z-input" name="guests" type="number" min="1" max="50" value="2" style="width:100%;" />`)}</div>
          ${field(`<span data-when>When (leave empty for now)</span>`, `<input class="z-input" name="when" type="datetime-local" style="width:100%;" />`)}
          <div data-history></div>
        </section>
        <section class="z-card" data-menu-panel style="padding:18px;">
          <h2 style="font-size:16px; margin:0 0 14px;">Menu</h2>
          <input class="z-input" name="search" type="search" placeholder="Search the menu" aria-label="Search the menu" style="width:100%; margin-bottom:10px;" />
          <div data-menu style="max-height:520px; overflow-y:auto;"></div>
        </section>
        <section class="z-card" style="padding:18px;">
          <h2 style="font-size:16px; margin:0 0 14px;" data-ticket-title>Order</h2>
          <div data-ticket></div>
          <button class="z-btn z-btn-primary" type="button" data-act="send" style="width:100%; margin-top:14px; min-height:44px;">Send order</button>
        </section>
      </div>
    </div>`;
}

export function wireCallCenter(container) {
  const desk = (container || document).querySelector("[data-phone-desk]");
  const el = (name) => desk.querySelector(`[name=${name}]`);
  cart = []; menu = []; fees = {}; orderKey = "";

  const drawMenu = () => {
    const term = el("search").value.trim().toLowerCase();
    const shown = menu.filter((item) => item.name.toLowerCase().includes(term));
    let last = "";
    desk.querySelector("[data-menu]").innerHTML = shown.map((item) => {
      const heading = item.category === last ? "" : `<h3 style="font-size:12px; color:var(--muted); margin:14px 0 4px;">${esc(categoryLabel(item.category))}</h3>`;
      last = item.category;
      return `${heading}<button type="button" class="z-btn z-btn-ghost" data-act="add" data-id="${esc(item.menuItemId)}" ${item.isSoldOut ? "disabled" : ""}
        style="width:100%; justify-content:space-between; text-align:left;"><span>${esc(item.name)}</span><span>${item.isSoldOut ? "Sold out" : rupees(item.pricePaisa)}</span></button>`;
    }).join("") || `<p style="color:var(--muted);">${menu.length ? "No item has that name." : "This café has no menu items yet."}</p>`;
  };

  const drawTicket = () => {
    const kind = el("kind").value;
    const booking = kind === "BOOKING";
    desk.querySelector("[data-menu-panel]").hidden = booking;
    desk.querySelectorAll("[data-for]").forEach((part) => { part.hidden = part.dataset.for !== kind; });
    desk.querySelector("[data-when]").textContent = booking ? "Date and time" : "When (leave empty for now)";
    desk.querySelector("[data-ticket-title]").textContent = booking ? "Booking" : "Order";
    desk.querySelector("[data-act=send]").textContent = booking ? "Book the table" : "Send order";
    if (booking) {
      desk.querySelector("[data-ticket]").innerHTML = `<p style="color:var(--muted); margin:0;">The booking appears on the café's host desk.</p>`;
      return;
    }
    const packaging = fees.packagingFeePaisa || 0;
    const delivery = kind === "DELIVERY" ? fees.deliveryFeePaisa || 0 : 0;
    const line = (label, amount) => `<div style="display:flex; justify-content:space-between; padding:3px 0;"><span>${label}</span><span>${rupees(amount)}</span></div>`;
    desk.querySelector("[data-ticket]").innerHTML = cart.length
      ? `${cart.map((entry) => `<div style="display:flex; align-items:center; gap:8px; padding:8px 0; border-bottom:1px solid var(--line);">
          <div style="flex:1;"><strong>${esc(entry.name)}</strong>${entry.detail ? `<div style="font-size:12px; color:var(--muted);">${esc(entry.detail)}</div>` : ""}<div>${rupees(entry.unitPaisa * entry.qty)}</div></div>
          <button type="button" class="z-btn z-btn-secondary" data-act="qty" data-by="-1" data-id="${esc(entry.key)}" aria-label="One less ${esc(entry.name)}">−</button><span>${entry.qty}</span>
          <button type="button" class="z-btn z-btn-secondary" data-act="qty" data-by="1" data-id="${esc(entry.key)}" aria-label="One more ${esc(entry.name)}">+</button></div>`).join("")}
        <div style="padding-top:10px;">${line("Items", cartPaisa(cart))}${packaging ? line("Packaging", packaging) : ""}${delivery ? line("Delivery", delivery) : ""}
        <p style="color:var(--muted); font-size:12px; margin:6px 0 0;">${cartTaxPaisa(cart) ? "GST is added if this café has a GST number. " : ""}The exact total shows when the order is sent.</p></div>`
      : `<p style="color:var(--muted); margin:0;">Choose items from the menu.</p>`;
  };

  const loadMenu = async () => {
    cart = []; orderKey = "";
    desk.querySelector("[data-menu]").innerHTML = "Loading the menu…";
    try {
      const res = await apiGet(`/channels/menu?cafeId=${encodeURIComponent(el("cafe").value)}`, { bypassCache: true });
      menu = flattenMenu(res.data.categories);
      fees = res.data.channelConfig || {};
    } catch (err) {
      menu = [];
      showToast(err.message || "The menu could not be loaded.", "error");
    }
    drawMenu();
    drawTicket();
  };

  const lookUp = async () => {
    const box = desk.querySelector("[data-history]");
    try {
      const { data } = await apiGet(`/channels/phone-orders/caller?phone=${encodeURIComponent(el("phone").value)}`, { bypassCache: true });
      if (data.customer) {
        el("name").value = el("name").value || data.customer.name || "";
        el("address").value = el("address").value || data.customer.deliveryAddress || "";
      }
      box.innerHTML = data.orders.length
        ? `<h3 style="font-size:13px; margin:6px 0;">Earlier orders</h3>${data.orders.map((o) => `<div style="padding:6px 0; border-top:1px solid var(--line); font-size:13px;">
            <strong>${new Date(o.receivedAt).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" })}</strong> · ${rupees(o.totalPaisa)}<br>${o.items.map(esc).join(", ")}</div>`).join("")}`
        : `<p style="color:var(--muted); font-size:13px;">No earlier orders from this number.</p>`;
    } catch (err) {
      showToast(err.message || "The caller could not be looked up.", "error");
    }
  };

  const clear = () => {
    cart = []; orderKey = "";
    ["phone", "name", "address", "when"].forEach((name) => { el(name).value = ""; });
    desk.querySelector("[data-history]").innerHTML = "";
    drawTicket();
  };

  const send = async (button) => {
    const kind = el("kind").value;
    const cafeId = el("cafe").value;
    const customer = { name: el("name").value.trim(), phone: el("phone").value.trim(), deliveryAddress: el("address").value.trim() };
    const problem = !cafeId ? "Choose the café."
      : customer.phone.replace(/\D/g, "").length < 10 ? "Enter the caller's phone number."
      : !customer.name ? "Enter the caller's name."
      : kind === "DELIVERY" && !customer.deliveryAddress ? "Enter the delivery address."
      : kind === "BOOKING" && !el("when").value ? "Choose the date and time of the booking."
      : kind !== "BOOKING" && !cart.length ? "Choose at least one item." : "";
    if (problem) return showToast(problem, "warning");
    const when = el("when").value ? new Date(el("when").value).toISOString() : null;
    button.disabled = true;
    try {
      if (kind === "BOOKING") {
        await apiPost("/channels/reservations", {
          cafeId, guestName: customer.name, guestPhone: customer.phone, partySize: Number(el("guests").value) || 1, bookingTime: when, sourceChannel: "PHONE",
        });
        showToast("The table is booked.", "success");
      } else {
        orderKey = orderKey || newOrderKey("TEL");
        const { data } = await apiPost("/channels/phone-orders", {
          cafeId, fulfilmentMode: kind, customer, lineItems: cartForServer(cart), scheduledFor: when, idempotencyKey: orderKey,
        });
        showToast(`Order ${data.orderNumber} sent. Total ${rupees(data.pricing?.totalPaisa ?? data.totalPaisa)}.`, "success");
      }
      clear();
    } catch (err) {
      showToast(err.message || "It could not be sent. Nothing was saved.", "error");
    } finally {
      button.disabled = false;
    }
  };

  desk.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-act]");
    if (!button) return;
    const { act, id, by } = button.dataset;
    if (act === "lookup") await lookUp();
    if (act === "send") await send(button);
    if (act === "qty") { changeQty(cart, id, Number(by)); orderKey = ""; drawTicket(); }
    if (act === "add") {
      const line = await chooseItem(menu.find((item) => item.menuItemId === id));
      if (line) { addToCart(cart, line); orderKey = ""; drawTicket(); }
    }
  });
  el("search").addEventListener("input", drawMenu);
  el("kind").addEventListener("change", drawTicket);
  el("cafe").addEventListener("change", loadMenu);

  (async () => {
    try {
      const res = await apiGet("/cafes");
      const cafes = res?.data?.cafes || (Array.isArray(res?.data) ? res.data : []);
      el("cafe").innerHTML = cafes.map((c) => `<option value="${esc(c.cafeId)}">${esc(c.displayName || c.name || c.cafeId)}</option>`).join("")
        || `<option value="">No cafés yet</option>`;
      const current = state.cafeContext?.cafeId || state.selectedCafeId;
      if (cafes.some((c) => c.cafeId === current)) el("cafe").value = current;
    } catch (err) {
      showToast(err.message || "The cafés could not be loaded.", "error");
    }
    drawTicket();
    if (el("cafe").value) await loadMenu();
  })();
}
