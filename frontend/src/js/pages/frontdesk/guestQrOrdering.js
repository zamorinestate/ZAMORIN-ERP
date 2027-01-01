/**
 * The menu a guest opens by scanning the QR code on their table. No sign-in: the code
 * itself says which table it is. Orders go to that table and are paid with its bill.
 */
import { apiGet, apiPost } from "../../apiClient.js";
import { showToast, openModal, closeModal } from "../../components.js";
import {
  esc, rupees, categoryLabel, flattenMenu, chooseItem, addToCart, changeQty,
  cartCount, cartPaisa, cartTaxPaisa, cartForServer, newOrderKey,
} from "./channelOrderKit.js";

let token = "";
let data = null;
let menu = [];
let category = "ALL";
let cart = [];
let orderKey = "";

const STATUS = { RECEIVED: "Received", PREPARING: "Being prepared", SERVED: "Served", CANCELLED: "Cancelled" };

export function renderGuestQrOrdering(subroute) {
  const next = decodeURIComponent(String(subroute || "").split(/[/?]/)[0]);
  if (next !== token) { token = next; data = null; menu = []; cart = []; category = "ALL"; orderKey = ""; }
  return `<div class="guest-qr-page" style="width:100%; max-width:560px; margin:0 auto; background:var(--paper, #FAF8F4); min-height:100vh; padding:0 16px 110px; box-sizing:border-box; color:var(--ink, #16223F);">
    <div data-guest-body><p style="padding:60px 0; text-align:center;">Loading the menu…</p></div>
  </div>`;
}

export async function wireGuestQrOrdering(root) {
  const page = root.querySelector(".guest-qr-page");
  page.addEventListener("click", (event) => onClick(page, event));
  await load(page);
}

async function load(page) {
  const body = page.querySelector("[data-guest-body]");
  if (!token) {
    body.innerHTML = message("Scan the code on your table", "Open your phone camera and point it at the QR code on the table to see the menu.");
    return;
  }
  try {
    const res = await apiGet(`/channels/public/qr-menu/${encodeURIComponent(token)}`, { bypassCache: true });
    data = res.data;
    menu = flattenMenu(data.categories);
    draw(page);
  } catch (err) {
    const gone = [403, 404].includes(err?.status);
    body.innerHTML = message(
      gone ? "This code no longer works" : "The menu could not be opened",
      gone ? "Please ask the staff for a new code." : err?.message || "Check your connection and try again."
    ) + (gone ? "" : `<p style="text-align:center;"><button class="z-btn z-btn-primary" data-act="reload" type="button">Try again</button></p>`);
  }
}

const message = (title, text) =>
  `<div style="padding:80px 0 20px; text-align:center;"><h1 style="font-size:22px; margin:0 0 8px;">${esc(title)}</h1><p style="margin:0; color:var(--muted);">${esc(text)}</p></div>`;

function draw(page) {
  const categories = [...new Set(menu.map((item) => item.category))];
  const shown = category === "ALL" ? menu : menu.filter((item) => item.category === category);
  const current = data.currentOrder;
  page.querySelector("[data-guest-body]").innerHTML = `
    <header style="position:sticky; top:0; z-index:5; background:var(--paper, #FAF8F4); padding:16px 0 10px;">
      <div style="display:flex; justify-content:space-between; align-items:baseline; gap:12px;">
        <h1 style="font-size:20px; margin:0;">${esc(data.cafe.name)}</h1>
        <strong>Table ${esc(data.table.tableNumber)}</strong>
      </div>
      <nav aria-label="Menu sections" style="display:flex; gap:8px; overflow-x:auto; padding:12px 0 2px;">
        ${["ALL", ...categories].map((c) => `<button type="button" data-act="category" data-id="${esc(c)}" aria-pressed="${c === category}"
          class="z-btn z-btn-sm ${c === category ? "z-btn-primary" : "z-btn-secondary"}" style="white-space:nowrap; min-height:40px;">${c === "ALL" ? "All" : esc(categoryLabel(c))}</button>`).join("")}
      </nav>
    </header>
    ${current?.rounds?.length ? `<button type="button" data-act="orders" class="z-btn z-btn-secondary" style="width:100%; justify-content:space-between; margin:8px 0; min-height:44px;">
      <span>Your table's orders (${current.rounds.length})</span><strong>${rupees(current.totalPaisa)}</strong></button>` : ""}
    ${shown.length ? shown.map(card).join("") : `<p style="padding:40px 0; text-align:center; color:var(--muted);">Nothing on the menu here yet.</p>`}
    ${cart.length ? `<div style="position:fixed; left:0; right:0; bottom:0; padding:12px 16px calc(12px + env(safe-area-inset-bottom)); background:var(--surface, #fff); border-top:1px solid var(--line, #E2E8F0); z-index:10;">
      <button type="button" data-act="cart" class="z-btn z-btn-primary" style="width:100%; max-width:528px; margin:0 auto; display:flex; justify-content:space-between; min-height:48px;">
        <span>View order (${cartCount(cart)})</span><span>${rupees(cartPaisa(cart))}</span></button></div>` : ""}`;
}

function card(item) {
  const inCart = cart.filter((line) => line.menuItemId === item.menuItemId).reduce((sum, line) => sum + line.qty, 0);
  const from = item.variants?.length ? Math.min(...item.variants.map((v) => v.pricePaisa)) : item.pricePaisa;
  return `<article style="display:flex; gap:12px; align-items:center; padding:14px 0; border-bottom:1px solid var(--line, #E2E8F0); ${item.isSoldOut ? "opacity:.6;" : ""}">
    <div style="flex:1; min-width:0;">
      <h2 style="font-size:16px; margin:0;">${esc(item.name)}</h2>
      ${item.description ? `<p style="margin:3px 0 0; color:var(--muted); font-size:13px;">${esc(item.description)}</p>` : ""}
      <p style="margin:5px 0 0; font-size:14px;">${item.variants?.length > 1 ? "From " : ""}${rupees(from)}
        <span style="color:var(--muted);">· ${item.isVegetarian ? "Veg" : "Non-veg"}</span></p>
    </div>
    ${item.isSoldOut ? `<span>Sold out</span>` : `<button type="button" class="z-btn ${inCart ? "z-btn-primary" : "z-btn-secondary"}" data-act="add" data-id="${esc(item.menuItemId)}"
      aria-label="Add ${esc(item.name)}" style="min-width:76px; min-height:44px;">${inCart ? `Add (${inCart})` : "Add"}</button>`}
  </article>`;
}

async function onClick(page, event) {
  const button = event.target.closest("[data-act]");
  if (!button) return;
  const { act, id } = button.dataset;
  if (act === "reload") return load(page);
  if (act === "category") { category = id; return draw(page); }
  if (act === "orders") return showOrders();
  if (act === "cart") return showCart(page);
  if (act === "add") {
    const line = await chooseItem(menu.find((item) => item.menuItemId === id));
    if (!line) return;
    addToCart(cart, line);
    orderKey = "";
    draw(page);
  }
}

function showOrders() {
  openModal({
    title: "Your table's orders",
    maxWidth: "440px",
    body: data.currentOrder.rounds.map((round) => `
      <section style="padding:10px 0; border-bottom:1px solid var(--line);">
        <div style="display:flex; justify-content:space-between;"><strong>Order ${round.roundNumber}</strong><span>${STATUS[round.status] || esc(round.status)}</span></div>
        ${round.items.map((i) => `<div>${i.quantity} × ${esc(i.name)}</div>`).join("")}
      </section>`).join("") + `<p style="margin:12px 0 0;"><strong>Total so far ${rupees(data.currentOrder.totalPaisa)}</strong><br>Please pay the staff when you are ready.</p>`,
  });
}

function cartHtml() {
  const tax = data.chargesGst ? cartTaxPaisa(cart) : 0;
  return `${cart.map((line) => `
    <div style="display:flex; align-items:center; gap:10px; padding:10px 0; border-bottom:1px solid var(--line);">
      <div style="flex:1;"><strong>${esc(line.name)}</strong>${line.detail ? `<div style="font-size:13px; color:var(--muted);">${esc(line.detail)}</div>` : ""}<div>${rupees(line.unitPaisa * line.qty)}</div></div>
      <button type="button" class="z-btn z-btn-secondary" data-qty="-1" data-key="${esc(line.key)}" aria-label="One less ${esc(line.name)}" style="min-width:44px; min-height:44px;">−</button>
      <span aria-live="polite">${line.qty}</span>
      <button type="button" class="z-btn z-btn-secondary" data-qty="1" data-key="${esc(line.key)}" aria-label="One more ${esc(line.name)}" style="min-width:44px; min-height:44px;">+</button>
    </div>`).join("")}
    <div style="display:flex; justify-content:space-between; padding-top:12px;"><span>Items</span><span>${rupees(cartPaisa(cart))}</span></div>
    ${tax ? `<div style="display:flex; justify-content:space-between;"><span>GST</span><span>${rupees(tax)}</span></div>` : ""}
    <div style="display:flex; justify-content:space-between; font-weight:800; font-size:17px; padding-top:6px;"><span>Total</span><span>${rupees(cartPaisa(cart) + tax)}</span></div>`;
}

function showCart(page) {
  const modal = openModal({
    title: `Order for table ${esc(data.table.tableNumber)}`,
    maxWidth: "460px",
    saveLabel: "Send to the kitchen",
    cancelLabel: "Add more",
    body: `<div data-cart>${cartHtml()}</div>`,
    onSave: async () => {
      orderKey = orderKey || newOrderKey("QR");
      await apiPost(`/channels/public/qr-order/${encodeURIComponent(token)}/round`, {
        lineItems: cartForServer(cart),
        idempotencyKey: orderKey,
      });
      cart = [];
      orderKey = "";
      showToast("Your order is with the kitchen.", "success");
      await load(page);
      return true;
    },
  });
  modal.addEventListener("click", (event) => {
    const button = event.target.closest("[data-qty]");
    if (!button) return;
    changeQty(cart, button.dataset.key, Number(button.dataset.qty));
    orderKey = "";
    draw(page);
    if (!cart.length) return closeModal(modal);
    modal.querySelector("[data-cart]").innerHTML = cartHtml();
  });
}

/** Opens the menu straight from a scanned code, for a guest who has no account. */
export async function mountGuestQrOrdering(container, subroute) {
  document.title = "Menu";
  container.innerHTML = renderGuestQrOrdering(subroute);
  await wireGuestQrOrdering(container);
}
