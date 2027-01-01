/**
 * Shared pieces for every order that does not start at the till: the guest's QR menu,
 * the waiter app and the phone order desk. Prices shown here are only a preview; the
 * server prices every order itself.
 */
import { apiGet } from "../../apiClient.js";
import { openModal } from "../../components.js";

export const esc = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export const rupees = (paisa) =>
  `₹${((Number(paisa) || 0) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export const categoryLabel = (category) =>
  String(category || "Other").toLowerCase().replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

/** { COFFEE: [..], BAKERY: [..] } becomes one list, each item knowing its category. */
export function flattenMenu(categories) {
  return Object.entries(categories || {}).flatMap(([category, items]) =>
    (Array.isArray(items) ? items : []).map((item) => ({ ...item, category })));
}

const needsChoice = (item) => (item.variants || []).length > 0 || (item.modifierGroups || []).length > 0;

/** Asks for the size and options. Gives back the cart line, or null when nothing was chosen. */
export function chooseItem(item) {
  const line = (variant, options) => ({
    key: [item.menuItemId, variant?.variantId || "", ...options.map((o) => o.modifierId).sort()].join("|"),
    menuItemId: item.menuItemId,
    name: item.name,
    detail: [variant?.name, ...options.map((o) => o.name)].filter(Boolean).join(", "),
    variantId: variant?.variantId,
    options,
    unitPaisa: (variant?.pricePaisa ?? item.pricePaisa) + options.reduce((sum, o) => sum + (o.pricePaisaDelta || 0), 0),
    taxRatePercent: item.taxRatePercent ?? 5,
    qty: 1,
  });
  if (!needsChoice(item)) return Promise.resolve(line(null, []));

  return new Promise((resolve) => {
    const row = (name, type, value, label, extra, checked) => `
      <label style="display:flex; align-items:center; gap:10px; padding:10px 0; border-bottom:1px solid var(--line); cursor:pointer;">
        <input type="${type}" name="${esc(name)}" value="${esc(value)}" ${checked ? "checked" : ""} />
        <span style="flex:1;">${esc(label)}</span><span>${esc(extra)}</span>
      </label>`;
    const sizes = item.variants || [];
    const groups = item.modifierGroups || [];
    openModal({
      title: esc(item.name),
      maxWidth: "420px",
      saveLabel: "Add",
      body: `
        ${sizes.length ? `<fieldset style="border:0; padding:0; margin:0 0 14px;"><legend style="font-weight:700;">Size</legend>
          ${sizes.map((v, i) => row("size", "radio", v.variantId, v.name, rupees(v.pricePaisa), i === 0)).join("")}</fieldset>` : ""}
        ${groups.map((g) => `<fieldset style="border:0; padding:0; margin:0 0 14px;">
          <legend style="font-weight:700;">${esc(g.name)}${g.minSelections ? "" : " (optional)"}</legend>
          ${g.options.map((o, i) => row(g.modifierGroupId, g.maxSelections > 1 ? "checkbox" : "radio", o.modifierId, o.name,
            o.pricePaisaDelta ? `+ ${rupees(o.pricePaisaDelta)}` : "", g.maxSelections === 1 && g.minSelections > 0 && i === 0)).join("")}
        </fieldset>`).join("")}
        <p data-choice-error role="alert" style="color:var(--err); margin:0;"></p>`,
      onCancel: () => resolve(null),
      onSave: (modal) => {
        const picked = (name) => [...modal.querySelectorAll("input:checked")].filter((el) => el.name === name).map((el) => el.value);
        const variant = sizes.find((v) => v.variantId === picked("size")[0]) || null;
        const options = [];
        for (const g of groups) {
          const ids = picked(g.modifierGroupId);
          if (ids.length < g.minSelections || ids.length > g.maxSelections) {
            modal.querySelector("[data-choice-error]").textContent = ids.length < g.minSelections
              ? `Choose ${g.minSelections} for ${g.name}.`
              : `Choose at most ${g.maxSelections} for ${g.name}.`;
            return false;
          }
          ids.forEach((id) => options.push({ ...g.options.find((o) => o.modifierId === id), modifierGroupId: g.modifierGroupId }));
        }
        resolve(line(variant, options));
        return true;
      },
    });
  });
}

export function addToCart(cart, line) {
  const same = cart.find((entry) => entry.key === line.key);
  if (same) same.qty += line.qty;
  else cart.push(line);
}

export function changeQty(cart, key, by) {
  const index = cart.findIndex((entry) => entry.key === key);
  if (index < 0) return;
  cart[index].qty += by;
  if (cart[index].qty <= 0) cart.splice(index, 1);
}

export const cartCount = (cart) => cart.reduce((sum, line) => sum + line.qty, 0);
export const cartPaisa = (cart) => cart.reduce((sum, line) => sum + line.qty * line.unitPaisa, 0);
export const cartTaxPaisa = (cart) =>
  cart.reduce((sum, line) => sum + Math.round((line.qty * line.unitPaisa * line.taxRatePercent) / 100), 0);

/** What the server needs: which items, how many and which options. Never a price. */
export const cartForServer = (cart) =>
  cart.map((line) => ({
    menuItemId: line.menuItemId,
    quantity: line.qty,
    variantId: line.variantId,
    modifiers: line.options.length
      ? { options: line.options.map(({ modifierGroupId, modifierId }) => ({ modifierGroupId, modifierId })) }
      : undefined,
  }));

/** One key per attempt, so a second tap or a retry never makes a second order. */
export const newOrderKey = (prefix) =>
  `${prefix}-${globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`}`;

/** Asks how the customer paid. Gives back { paymentMethod, paymentReference } or null. */
export function askPayment({ title, amountPaisa }) {
  return new Promise((resolve) => {
    openModal({
      title,
      maxWidth: "400px",
      saveLabel: "Take payment",
      body: `
        <p style="font-size:22px; font-weight:800; margin:0 0 14px;">${rupees(amountPaisa)}</p>
        <label style="display:block; margin-bottom:12px;">Paid by
          <select class="z-input z-select" name="pay-method" style="width:100%;">
            <option value="CASH">Cash</option><option value="UPI">UPI</option><option value="CARD">Card</option>
          </select></label>
        <label style="display:block;">UPI or card reference (optional)
          <input class="z-input" name="pay-ref" maxlength="60" autocomplete="off" style="width:100%;" /></label>`,
      onCancel: () => resolve(null),
      onSave: (modal) => {
        resolve({
          paymentMethod: modal.querySelector("[name=pay-method]").value,
          paymentReference: modal.querySelector("[name=pay-ref]").value.trim(),
        });
        return true;
      },
    });
  });
}

/**
 * These screens work on one café at a time. Uses the café chosen at the top of the app, and
 * when that is "All cafés" the first one, with a picker so the person can change it.
 */
export async function pickCafe(slot, preferred, onChange) {
  const res = await apiGet("/cafes");
  const cafes = res?.data?.cafes || (Array.isArray(res?.data) ? res.data : []);
  const chosen = cafes.find((c) => c.cafeId === preferred) || cafes[0];
  if (slot && cafes.length > 1) {
    slot.innerHTML = `<label style="display:flex; align-items:center; gap:8px; font-size:13px; font-weight:600;">Café
      <select class="z-input z-select" data-cafe-picker>${cafes.map((c) =>
        `<option value="${esc(c.cafeId)}" ${c === chosen ? "selected" : ""}>${esc(c.displayName || c.name || c.cafeId)}</option>`).join("")}</select></label>`;
    slot.querySelector("select").onchange = (event) => onChange(cafes.find((c) => c.cafeId === event.target.value));
  }
  return chosen || null;
}
