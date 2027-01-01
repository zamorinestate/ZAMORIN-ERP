// Purchase requests, price requests, standing agreements, deliveries on the way and
// returns to suppliers, plus the item table every order window shares.
import { apiGet, apiPost } from "../../apiClient.js";
import { openModal, showToast, skeleton } from "../../components.js";
import { picker } from "../../utils/pickers.js";
import { state } from "../../state.js";
import { ROLES } from "../../navigation.js";

const esc = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
const rupees = (paisa) =>
  paisa === null || paisa === undefined ? "—" : `₹${(paisa / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const dateText = (value) =>
  value ? new Date(value).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" }) : "—";
const isoDay = (days = 0) => new Date(Date.now() + 330 * 60000 + days * 86400000).toISOString().slice(0, 10);
const isMaster = () => state.role === ROLES.MASTER;
const canWrite = () => isMaster() || state.role === ROLES.CAFE_ADMIN;
const words = (value) => {
  const text = String(value || "").replace(/_/g, " ").toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
};
const GOOD = ["APPROVED", "CONVERTED_TO_PO", "AWARDED", "CREDIT_RECEIVED", "ACTIVE", "RECEIVED"];
const BAD = ["REJECTED", "CANCELLED", "EXPIRED"];
const pill = (status) => `<span class="z-badge ${GOOD.includes(status) ? "success" : BAD.includes(status) ? "danger" : "warning"}" style="font-size:11px;white-space:nowrap;">${esc(status === "CONVERTED_TO_PO" ? "Ordered" : words(status))}</span>`;
const button = (act, id, label, kind = "secondary") => `<button type="button" class="z-btn z-btn-sm z-btn-${kind}" data-act="${act}" data-id="${esc(id)}">${label}</button>`;
const fieldHtml = (label, control, half = false) => `<div style="${half ? "" : "grid-column:1/-1;"}"><label style="display:block;font-weight:700;font-size:12.5px;margin-bottom:4px;">${label}<div style="font-weight:400;margin-top:4px;">${control}</div></label></div>`;
const grid = (html) => `<div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px;">${html}</div>`;
const input = (id, attrs = "") => `<input class="z-input" id="${id}" ${attrs} style="width:100%;box-sizing:border-box;" />`;
const valueOf = (id) => document.getElementById(id)?.value.trim() || "";

export const cafeList = async () => (state.cafes?.length ? state.cafes : (await apiGet("/cafes"))?.data?.cafes || []);
const cafeName = (id) => (state.cafes || []).find((cafe) => cafe.cafeId === id)?.name || id;
async function cafeSelect(id) {
  const cafes = await cafeList();
  const chosen = state.currentCafeId || state.user?.primaryCafeId || (cafes.length === 1 ? cafes[0].cafeId : "");
  return `<select class="z-input" id="${id}" style="width:100%;box-sizing:border-box;"><option value="">Choose a café</option>${cafes.map((cafe) => `<option value="${esc(cafe.cafeId)}" ${cafe.cafeId === chosen ? "selected" : ""}>${esc(cafe.name || cafe.cafeId)}</option>`).join("")}</select>`;
}

const table = (heads, rows, empty) =>
  rows.length
    ? `<div class="card" style="padding:8px 4px;overflow-x:auto;background:var(--surface);"><table class="glass-table" style="width:100%;font-size:13px;"><thead><tr>${heads.map((head) => `<th>${head}</th>`).join("")}</tr></thead><tbody>${rows.map((cells) => `<tr>${cells.map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`
    : `<div class="card" style="padding:36px 20px;text-align:center;color:var(--muted);font-size:13.5px;background:var(--surface);">${empty}</div>`;

/** Loads a list into the page and connects its buttons. */
async function screen(container, load, actions) {
  container.innerHTML = skeleton("180px");
  const reload = () => screen(container, load, actions);
  try {
    const { html, rows, key } = await load();
    container.innerHTML = html;
    container.querySelectorAll("[data-act]").forEach((btn) =>
      btn.addEventListener("click", () => actions[btn.dataset.act](rows.find((row) => row[key] === btn.dataset.id), reload))
    );
  } catch (error) {
    container.innerHTML = `<div class="card" style="padding:32px;text-align:center;"><p style="margin:0 0 12px;">${esc(error?.userMessage || "This list could not be loaded.")}</p><button type="button" class="z-btn z-btn-secondary" data-retry>Try again</button></div>`;
    container.querySelector("[data-retry]").addEventListener("click", reload);
  }
}

// ── The item table of every order window ─────────────────────────────────────
/**
 * Shows item rows with a real item list. Units always follow the item, so stock adds up on receipt.
 * @returns {{ lines: () => Array, setVendor: (vendorId: string) => void }}
 */
export function orderLines(host, { lines = [], prices = true, vendorId = "", onTotal } = {}) {
  let rows = lines.length ? lines.map((row) => ({ ...row })) : [{ itemId: "", qty: "", rate: "" }];
  let items = [];
  let vendor = vendorId;
  const style = "font-size:12.5px;padding:5px 8px;width:100%;box-sizing:border-box;";
  const vendorPrice = (itemId) => items.find((item) => item.itemId === itemId)?.approvedVendors?.find((row) => row.vendorId === vendor)?.pricePaisa;
  const unitOf = (row) => items.find((item) => item.itemId === row.itemId)?.baseUnit || row.unit || "";
  const lineTotal = (row) => (Number(row.qty) || 0) * (Number(row.rate) || 0) * 100;
  const sums = () => {
    host.querySelectorAll("[data-sum]").forEach((cell, index) => { cell.textContent = rupees(lineTotal(rows[index])); });
    onTotal?.(rupees(rows.reduce((sum, row) => sum + lineTotal(row), 0)));
  };
  const draw = () => {
    host.innerHTML = `<table class="glass-table" style="width:100%;font-size:12.5px;margin:0;"><thead><tr><th>Item</th><th style="width:60px;">Unit</th><th style="width:90px;">Quantity</th>${prices ? `<th style="width:100px;">Price (₹)</th><th style="width:100px;text-align:right;">Total</th>` : ""}<th style="width:36px;"></th></tr></thead><tbody>${rows.map((row, index) => `<tr data-row="${index}">
      <td><select class="input" data-f="itemId" aria-label="Item" style="${style}"><option value="">${items.length ? "Choose an item" : "Loading…"}</option>${items.map((item) => `<option value="${esc(item.itemId)}" ${item.itemId === row.itemId ? "selected" : ""}>${esc(item.name)}</option>`).join("")}${row.itemId && !items.some((item) => item.itemId === row.itemId) ? `<option value="${esc(row.itemId)}" selected>${esc(row.name || row.itemId)}</option>` : ""}</select></td>
      <td>${esc(String(unitOf(row)).toLowerCase())}</td>
      <td><input class="input" type="number" min="0" step="any" data-f="qty" aria-label="Quantity" value="${esc(row.qty)}" style="${style}" /></td>
      ${prices ? `<td><input class="input" type="number" min="0" step="any" data-f="rate" aria-label="Price" value="${esc(row.rate)}" ${vendorPrice(row.itemId) ? `readonly title="Agreed price of this supplier"` : ""} style="${style}" /></td><td data-sum style="text-align:right;font-weight:700;"></td>` : ""}
      <td>${rows.length > 1 ? `<button type="button" class="btn btn-sm btn-ghost" data-drop aria-label="Remove this item" style="padding:2px 6px;">✕</button>` : ""}</td></tr>`).join("")}</tbody></table>
      <button type="button" class="btn btn-sm btn-ghost" data-add style="font-size:12px;font-weight:700;margin:6px;">+ Add item</button>`;
    sums();
  };
  const usePrice = (row) => {
    const agreed = vendorPrice(row.itemId);
    const usual = items.find((item) => item.itemId === row.itemId)?.authorizedPricePaisa;
    if (agreed) row.rate = agreed / 100;
    else if (!row.rate && usual) row.rate = usual / 100;
  };
  host.addEventListener("input", (event) => {
    const field = event.target.dataset.f;
    if (!field || field === "itemId") return;
    rows[Number(event.target.closest("[data-row]").dataset.row)][field] = event.target.value;
    sums();
  });
  host.addEventListener("change", (event) => {
    if (event.target.dataset.f !== "itemId") return;
    const row = rows[Number(event.target.closest("[data-row]").dataset.row)];
    row.itemId = event.target.value;
    row.rate = "";
    usePrice(row);
    draw();
  });
  host.addEventListener("click", (event) => {
    if (event.target.closest("[data-add]")) rows.push({ itemId: "", qty: "", rate: "" });
    else if (event.target.closest("[data-drop]")) rows.splice(Number(event.target.closest("[data-row]").dataset.row), 1);
    else return;
    draw();
  });
  draw();
  apiGet("/procurement/catalogue")
    .then((res) => {
      items = res?.data?.catalogue || [];
      rows.forEach((row) => row.itemId && usePrice(row));
      draw();
      if (!items.length) showToast("Add your stock items under Inventory first.", "warning");
    })
    .catch(() => showToast("The item list could not be loaded.", "error"));
  return {
    /** The filled rows, or null after telling the person what is missing. */
    lines: () => {
      const filled = rows.filter((row) => row.itemId || row.qty);
      const bad = !filled.length || filled.some((row) => !row.itemId || !(Number(row.qty) > 0) || (prices && !(Number(row.rate) >= 0 && row.rate !== "")));
      if (bad) {
        showToast(prices ? "Choose an item, a quantity and a price on every line." : "Choose an item and a quantity on every line.", "error");
        return null;
      }
      if (new Set(filled.map((row) => row.itemId)).size !== filled.length) {
        showToast("The same item is listed twice. Put the full quantity on one line.", "error");
        return null;
      }
      return filled.map((row) => ({
        itemId: row.itemId,
        name: items.find((item) => item.itemId === row.itemId)?.name || row.name || row.itemId,
        baseUnit: unitOf(row) || "units",
        quantity: Number(row.qty),
        pricePaisa: Math.round(Number(row.rate || 0) * 100),
      }));
    },
    setVendor: (next) => {
      vendor = next;
      rows.forEach(usePrice);
      draw();
    },
  };
}

// ── Purchase requests ────────────────────────────────────────────────────────
export function renderRequisitions(container) {
  return screen(container, async () => {
    await cafeList();
    const rows = (await apiGet("/procurement/requisitions"))?.data?.requisitions || [];
    return {
      rows, key: "requisitionId",
      html: table(["Number", "What is needed", "Café", "Needed by", "Estimated value", "Status", ""], rows.map((r) => [
        `${esc(r.requisitionId)}<div style="font-size:12px;color:var(--muted);">${dateText(r.createdAt)}</div>`,
        `<strong>${esc(r.title)}</strong><div style="font-size:12px;color:var(--muted);">${(r.items || []).map((i) => `${i.quantity} ${esc(i.uom)} ${esc(i.itemNameSnapshot || i.itemId)}`).join(", ")}</div>`,
        esc(cafeName(r.cafeId)), dateText(r.requiredByDate), rupees(r.estimatedAmountPaise),
        pill(r.status) + (r.rejectionReason ? `<div style="font-size:12px;color:var(--muted);">${esc(r.rejectionReason)}</div>` : "") + (r.convertedPurchaseOrderId ? `<div style="font-size:12px;color:var(--muted);">${esc(r.convertedPurchaseOrderId)}</div>` : ""),
        r.status === "SUBMITTED" && isMaster() ? `<div style="display:flex;gap:6px;">${button("approve", r.requisitionId, "Approve", "primary")}${button("reject", r.requisitionId, "Reject")}</div>`
          : r.status === "APPROVED" && r.items?.length && canWrite() ? button("order", r.requisitionId, "Make the order", "primary") : "",
      ]), "No purchase requests yet."),
    };
  }, {
    approve: async (row, reload) => {
      try {
        await apiPost(`/procurement/requisitions/${row.requisitionId}/decision`, { approve: true });
        showToast("Request approved. You can now make the order.", "success");
      } catch (error) {
        showToast(error?.userMessage || "The request could not be approved.", "error");
      }
      reload();
    },
    reject: (row, reload) =>
      openModal({
        title: "Reject this request", maxWidth: "460px", saveLabel: "Reject",
        body: fieldHtml("Why", `<textarea class="z-input" id="rej-why" rows="3" style="width:100%;box-sizing:border-box;"></textarea>`),
        onSave: async () => {
          if (!valueOf("rej-why")) { showToast("Write why it is rejected.", "error"); return false; }
          await apiPost(`/procurement/requisitions/${row.requisitionId}/decision`, { approve: false, reason: valueOf("rej-why") });
          showToast("Request rejected.", "success");
          reload();
          return true;
        },
      }),
    order: (row, reload) =>
      openModal({
        title: "Make the order", maxWidth: "460px", saveLabel: "Make a draft order",
        body: grid(fieldHtml("Supplier", picker("vendor", { id: "conv-vendor" })) + fieldHtml("Delivery date", input("conv-date", `type="date" min="${isoDay()}" value="${row.requiredByDate || isoDay(1)}"`))),
        onSave: async () => {
          if (!valueOf("conv-vendor")) { showToast("Choose the supplier.", "error"); return false; }
          const res = await apiPost(`/procurement/requisitions/${row.requisitionId}/convert-to-po`, { vendorId: valueOf("conv-vendor"), expectedDeliveryDate: valueOf("conv-date") });
          showToast(`Draft order ${res?.data?.purchaseOrder?.purchaseOrderId || ""} is ready under Purchase Orders.`, "success");
          reload();
          return true;
        },
      }),
  });
}

export async function openRequisitionForm(reload) {
  const cafes = await cafeSelect("prq-cafe");
  let table_;
  openModal({
    title: "New purchase request", maxWidth: "640px", saveLabel: "Send request",
    body: grid(
      fieldHtml("What is it for", input("prq-title", 'maxlength="200" placeholder="Syrups for next week"')) +
      fieldHtml("Café", cafes, true) +
      fieldHtml("Needed by", input("prq-date", `type="date" min="${isoDay()}" value="${isoDay(2)}"`), true) +
      `<div id="prq-lines" style="grid-column:1/-1;border:1px solid var(--line);border-radius:8px;overflow-x:auto;"></div><div style="grid-column:1/-1;text-align:right;font-weight:700;">Estimated: <span id="prq-total"></span></div>`
    ),
    onSave: async () => {
      if (!valueOf("prq-title") || !valueOf("prq-cafe")) { showToast("Write what it is for and choose the café.", "error"); return false; }
      const lines = table_.lines();
      if (!lines) return false;
      await apiPost("/procurement/requisitions", {
        title: valueOf("prq-title"), cafeId: valueOf("prq-cafe"), requiredByDate: valueOf("prq-date"),
        estimatedAmountPaise: Math.round(lines.reduce((sum, line) => sum + line.quantity * line.pricePaisa, 0)),
        items: lines.map((line) => ({ itemId: line.itemId, itemNameSnapshot: line.name, quantity: line.quantity, uom: line.baseUnit, estimatedUnitPricePaisa: line.pricePaisa, totalEstimatedPaisa: Math.round(line.quantity * line.pricePaisa) })),
      });
      showToast("Request sent to the master.", "success");
      reload();
      return true;
    },
  });
  table_ = orderLines(document.getElementById("prq-lines"), { onTotal: (text) => { document.getElementById("prq-total").textContent = text; } });
}

// ── Price requests ───────────────────────────────────────────────────────────
export function renderRfqs(container, { order } = {}) {
  return screen(container, async () => {
    await cafeList();
    const rows = (await apiGet("/procurement/rfqs"))?.data?.rfqs || [];
    return {
      rows, key: "rfqId",
      html: table(["Number", "What", "Café", "Answer by", "Answers", "Lowest total", "Status", ""], rows.map((r) => [
        esc(r.rfqId), `<strong>${esc(r.title)}</strong><div style="font-size:12px;color:var(--muted);">${r.items.map((i) => `${i.quantity} ${esc(i.unit)} ${esc(i.itemName)}`).join(", ")}</div>`,
        esc(cafeName(r.cafeId)), dateText(r.deadline), `${r.responsesCount} of ${r.invitedVendorsCount}`, rupees(r.lowestQuotationPaise),
        pill(r.status) + (r.awardedVendorId ? `<div style="font-size:12px;color:var(--muted);">${esc(r.vendors.find((v) => v.vendorId === r.awardedVendorId)?.vendorName)}</div>` : ""),
        !canWrite() ? "" : r.status === "OPEN" ? `<div style="display:flex;gap:6px;flex-wrap:wrap;">${button("quote", r.rfqId, "Enter prices")}${r.responsesCount ? button("compare", r.rfqId, "Compare", "primary") : ""}</div>` : r.status === "AWARDED" ? button("order", r.rfqId, "Make the order", "primary") : "",
      ]), "No price requests yet."),
    };
  }, {
    quote: (row, reload) =>
      openModal({
        title: "Enter a supplier's prices", maxWidth: "520px", saveLabel: "Save prices",
        body: grid(
          fieldHtml("Supplier", `<select class="z-input" id="rq-vendor" style="width:100%;">${row.vendors.map((v) => `<option value="${esc(v.vendorId)}">${esc(v.vendorName)}${row.quotes.some((q) => q.vendorId === v.vendorId) ? " (answered)" : ""}</option>`).join("")}</select>`) +
          row.items.map((item, index) => fieldHtml(`${esc(item.itemName)}: price for 1 ${esc(item.unit)} (₹)`, input(`rq-price-${index}`, 'type="number" min="0" step="0.01"'), true)).join("") +
          fieldHtml("Note", input("rq-notes", 'maxlength="1000"'))
        ),
        onSave: async () => {
          const prices = row.items.map((item, index) => ({ itemId: item.itemId, unitPricePaisa: Math.round(Number(valueOf(`rq-price-${index}`)) * 100) }));
          if (prices.some((price) => !(price.unitPricePaisa > 0))) { showToast("Enter a price for every item.", "error"); return false; }
          await apiPost(`/procurement/rfqs/${row.rfqId}/quotes`, { vendorId: valueOf("rq-vendor"), prices, notes: valueOf("rq-notes") });
          showToast("Prices saved.", "success");
          reload();
          return true;
        },
      }),
    compare: (row, reload) => {
      const quotes = [...row.quotes].sort((a, b) => a.totalPaisa - b.totalPaisa);
      const name = (id) => row.vendors.find((v) => v.vendorId === id)?.vendorName || id;
      openModal({
        title: "Compare prices", maxWidth: "720px", saveLabel: "Choose this supplier",
        body: `${table(["Item", ...quotes.map((q) => esc(name(q.vendorId)))], [
          ...row.items.map((item) => [`${esc(item.itemName)} (${item.quantity} ${esc(item.unit)})`, ...quotes.map((q) => rupees(q.prices.find((p) => p.itemId === item.itemId)?.unitPricePaisa))]),
          ["<strong>Total</strong>", ...quotes.map((q) => `<strong>${rupees(q.totalPaisa)}</strong>`)],
        ], "")}<div style="margin-top:12px;">${fieldHtml("Supplier", `<select class="z-input" id="rq-win" style="width:100%;">${quotes.map((q) => `<option value="${esc(q.vendorId)}">${esc(name(q.vendorId))}, ${rupees(q.totalPaisa)}</option>`).join("")}</select>`)}</div>`,
        onSave: async () => {
          await apiPost(`/procurement/rfqs/${row.rfqId}/close`, { vendorId: valueOf("rq-win") });
          showToast("Supplier chosen. You can now make the order.", "success");
          reload();
          return true;
        },
      });
    },
    order: (row) => {
      const quote = row.quotes.find((q) => q.vendorId === row.awardedVendorId);
      order?.({
        vendorId: row.awardedVendorId, cafeId: row.cafeId,
        lines: row.items.map((item) => ({ itemId: item.itemId, name: item.itemName, unit: item.unit, qty: item.quantity, rate: (quote.prices.find((p) => p.itemId === item.itemId)?.unitPricePaisa || 0) / 100 })),
      });
    },
  });
}

export async function openRfqForm(reload) {
  const cafes = await cafeSelect("rfq-cafe");
  let lines_;
  openModal({
    title: "Ask suppliers for prices", maxWidth: "640px", saveLabel: "Save request",
    body: grid(
      `<p style="grid-column:1/-1;margin:0;font-size:13px;color:var(--muted);">This keeps the list and the answers in one place. Call or message the suppliers yourself, then enter their prices here.</p>` +
      fieldHtml("What is it for", input("rfq-title", 'maxlength="200"')) + fieldHtml("Café", cafes, true) +
      fieldHtml("Answer by", input("rfq-date", `type="date" min="${isoDay()}" value="${isoDay(7)}"`), true) +
      `<div id="rfq-lines" style="grid-column:1/-1;border:1px solid var(--line);border-radius:8px;overflow-x:auto;"></div>
       <fieldset id="rfq-vendors" style="grid-column:1/-1;border:1px solid var(--line);border-radius:8px;padding:10px 12px;margin:0;max-height:160px;overflow:auto;"><legend style="font-weight:700;font-size:12.5px;padding:0 4px;">Suppliers to ask</legend>Loading…</fieldset>`
    ),
    onSave: async () => {
      const lines = lines_.lines();
      if (!lines) return false;
      const invitedVendorIds = [...document.querySelectorAll("#rfq-vendors input:checked")].map((box) => box.value);
      if (!valueOf("rfq-title") || !valueOf("rfq-cafe") || !invitedVendorIds.length) { showToast("Fill in what it is for, the café and at least one supplier.", "error"); return false; }
      await apiPost("/procurement/rfqs", { title: valueOf("rfq-title"), cafeId: valueOf("rfq-cafe"), deadline: valueOf("rfq-date"), invitedVendorIds, items: lines.map((line) => ({ itemId: line.itemId, quantity: line.quantity })) });
      showToast("Price request saved.", "success");
      reload();
      return true;
    },
  });
  lines_ = orderLines(document.getElementById("rfq-lines"), { prices: false });
  const box = document.getElementById("rfq-vendors");
  const vendors = (await apiGet("/vendors?limit=200").catch(() => null))?.data?.vendors || [];
  const legend = box.querySelector("legend").outerHTML;
  box.innerHTML = legend + (vendors.length ? vendors.map((v) => `<label style="display:flex;gap:8px;font-size:13.5px;padding:3px 0;"><input type="checkbox" value="${esc(v.vendorId)}" /> ${esc(v.name || v.vendorId)}</label>`).join("") : "Add a supplier under Vendors first.");
}

// ── Standing agreements ──────────────────────────────────────────────────────
export function renderAgreements(container) {
  return screen(container, async () => {
    const rows = (await apiGet("/procurement/agreements"))?.data?.agreements || [];
    return {
      rows, key: "agreementId",
      html: table(["Number", "Supplier", "Covers", "Dates", "Agreed value", "Ordered so far", "Status", ""], rows.map((r) => {
        const used = Math.round((r.orderedPaisa / r.limitPaisa) * 100);
        return [esc(r.agreementId), `<strong>${esc(r.vendorName)}</strong>`, esc(r.title) + (r.notes ? `<div style="font-size:12px;color:var(--muted);">${esc(r.notes)}</div>` : ""), `${dateText(r.validFrom)} to ${dateText(r.validTo)}`, rupees(r.limitPaisa), `<span style="${used > 100 ? "color:var(--danger);font-weight:700;" : ""}">${rupees(r.orderedPaisa)} (${used}%)</span>`, pill(r.status), r.status === "ACTIVE" && isMaster() ? button("end", r.agreementId, "End") : ""];
      }), "No agreements yet."),
    };
  }, {
    end: (row, reload) =>
      openModal({
        title: "End this agreement?", maxWidth: "440px", saveLabel: "End agreement",
        body: `<p style="margin:0;">${esc(row.vendorName)}: ${esc(row.title)}. Orders already made stay as they are.</p>`,
        onSave: async () => {
          await apiPost(`/procurement/agreements/${row.agreementId}/end`, {});
          showToast("Agreement ended.", "success");
          reload();
          return true;
        },
      }),
  });
}

export function openAgreementForm(reload) {
  if (!isMaster()) return showToast("Only the master can add an agreement.", "info");
  openModal({
    title: "New supply agreement", maxWidth: "560px", saveLabel: "Save agreement",
    body: grid(
      fieldHtml("Supplier", picker("vendor", { id: "agr-vendor" })) + fieldHtml("What it covers", input("agr-title", 'maxlength="200" placeholder="Fresh milk, daily"')) +
      fieldHtml("From", input("agr-from", `type="date" value="${isoDay()}"`), true) + fieldHtml("To", input("agr-to", `type="date" value="${isoDay(365)}"`), true) +
      fieldHtml("Agreed total value (₹)", input("agr-limit", 'type="number" min="1" step="0.01"'), true) + fieldHtml("Terms", input("agr-notes", 'maxlength="2000"'), true)
    ),
    onSave: async () => {
      const limitPaisa = Math.round(Number(valueOf("agr-limit")) * 100);
      if (!valueOf("agr-vendor") || !valueOf("agr-title") || !(limitPaisa > 0)) { showToast("Fill in the supplier, what it covers and the value.", "error"); return false; }
      await apiPost("/procurement/agreements", { vendorId: valueOf("agr-vendor"), title: valueOf("agr-title"), validFrom: valueOf("agr-from"), validTo: valueOf("agr-to"), limitPaisa, notes: valueOf("agr-notes") });
      showToast("Agreement saved.", "success");
      reload();
      return true;
    },
  });
}

// ── Deliveries on the way and receiving ──────────────────────────────────────
const waiting = async (statuses) => ((await apiGet("/procurement/orders"))?.data?.orders || []).filter((order) => statuses.includes(order.status));
const orderOptions = (orders) => orders.map((o) => `<option value="${esc(o.purchaseOrderId)}">${esc(o.purchaseOrderId)}: ${esc(o.vendorName || o.vendorNameSnapshot || o.vendorId)}, ${esc(cafeName(o.cafeId))}</option>`).join("");

export async function openAsnForm(reload) {
  const orders = await waiting(["APPROVED", "ORDERED", "ORDER_PLACED", "ACKNOWLEDGED", "DISPATCHED", "PARTIALLY_RECEIVED"]);
  if (!orders.length) return showToast("There is no approved order waiting for delivery.", "info");
  const left = (line) => Math.max(0, (line.orderedQuantityBase || 0) - (line.receivedQuantityBase || 0) - (line.activeAsnReservedQuantityBase || 0));
  const drawLines = () => {
    const order = orders.find((o) => o.purchaseOrderId === valueOf("asn-po"));
    document.getElementById("asn-lines").innerHTML = order.lineItems.map((line) => fieldHtml(`${esc(line.itemNameSnapshot || line.itemId)}: ${left(line)} ${esc(line.baseUnit || "")} still to come`, `<input class="z-input" type="number" min="0" max="${left(line)}" step="any" data-item="${esc(line.itemId)}" value="${left(line)}" style="width:100%;box-sizing:border-box;" />`, true)).join("");
  };
  openModal({
    title: "Delivery on the way", maxWidth: "560px", saveLabel: "Save delivery",
    body: grid(
      fieldHtml("Order", `<select class="z-input" id="asn-po" style="width:100%;">${orderOptions(orders)}</select>`) +
      fieldHtml("Supplier's delivery note number", input("asn-ref"), true) + fieldHtml("Expected on", input("asn-date", `type="date" value="${isoDay(1)}"`), true) +
      fieldHtml("Transport company", input("asn-carrier"), true) + fieldHtml("Vehicle number", input("asn-vehicle"), true)
    ) + `<h3 style="font-size:14px;margin:16px 0 8px;">Quantity sent</h3><div id="asn-lines" style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px;"></div>`,
    onSave: async () => {
      const lineItems = [...document.querySelectorAll("#asn-lines [data-item]")].map((box) => ({ itemId: box.dataset.item, shippedQuantity: Number(box.value) })).filter((line) => line.shippedQuantity > 0);
      if (!lineItems.length) { showToast("Enter the quantity sent for at least one item.", "error"); return false; }
      await apiPost("/procurement/asns", { purchaseOrderId: valueOf("asn-po"), vendorReference: valueOf("asn-ref"), expectedArrivalDate: valueOf("asn-date"), carrier: valueOf("asn-carrier"), vehicleNumber: valueOf("asn-vehicle"), lineItems });
      showToast("Delivery saved.", "success");
      reload();
      return true;
    },
  });
  drawLines();
  document.getElementById("asn-po").addEventListener("change", drawLines);
}

/** Receiving always goes through the delivery count window, so stock, bill and approval stay together. */
export async function chooseDelivery(openCount) {
  await cafeList();
  const orders = await waiting(["SUBMITTED", "APPROVED", "ORDERED", "ORDER_PLACED", "ACKNOWLEDGED", "DISPATCHED", "PARTIALLY_RECEIVED"]);
  if (!orders.length) return showToast("There is no order waiting for delivery. Make the order first.", "info");
  openModal({
    title: "Which order has arrived?", maxWidth: "520px", saveLabel: "Count the delivery",
    body: fieldHtml("Order", `<select class="z-input" id="rcv-po" style="width:100%;">${orderOptions(orders)}</select>`),
    onSave: () => {
      const order = orders.find((o) => o.purchaseOrderId === valueOf("rcv-po"));
      setTimeout(() => openCount(order), 50);
      return true;
    },
  });
}

// ── Returns to suppliers ─────────────────────────────────────────────────────
export function renderReturns(container) {
  return screen(container, async () => {
    await cafeList();
    const rows = (await apiGet("/procurement/returns"))?.data?.returns || [];
    return {
      rows, key: "returnId",
      html: table(["Number", "Goods", "Supplier", "Café", "Why", "Value", "Status", ""], rows.map((r) => [
        `${esc(r.returnId)}<div style="font-size:12px;color:var(--muted);">${dateText(r.createdAt)}</div>`,
        `<strong>${Number(r.quantity.toFixed(3))} ${esc(r.unit)} ${esc(r.itemName)}</strong><div style="font-size:12px;color:var(--muted);">${esc(r.lotId)}</div>`,
        esc(r.vendorName), esc(cafeName(r.cafeId)), esc(r.reason), rupees(r.valuePaisa), pill(r.status) + (r.creditNoteNumber ? `<div style="font-size:12px;color:var(--muted);">${esc(r.creditNoteNumber)}</div>` : ""),
        r.status === "CREDIT_EXPECTED" && isMaster() ? button("settle", r.returnId, "Settle") : "",
      ]), "Nothing has been sent back."),
    };
  }, {
    settle: async (row, reload) => {
      const bills = (await apiGet(`/procurement/returns/${row.returnId}/bills`).catch(() => null))?.data?.bills || [];
      openModal({
        title: "Settle the return", maxWidth: "500px", saveLabel: "Save",
        body: grid(
          fieldHtml("Take the credit off this bill", `<select class="z-input" id="set-bill" style="width:100%;"><option value="">No credit will come</option>${bills.map((b, index) => `<option value="${esc(b.invoiceId)}" ${index ? "" : "selected"}>${esc(b.supplierInvoiceNumber || b.invoiceId)}, ${rupees(b.outstandingPayableAmountPaisa)} unpaid</option>`).join("")}</select>`) +
          fieldHtml("Supplier's credit note number", input("set-note")) +
          fieldHtml("Amount on the credit note (₹)", input("set-amount", `type="number" min="0.01" step="0.01" value="${(Math.min(row.valuePaisa, bills[0]?.outstandingPayableAmountPaisa ?? row.valuePaisa) / 100).toFixed(2)}"`)) +
          `<p style="grid-column:1/-1;margin:0;font-size:13px;color:var(--muted);">${bills.length ? `The goods were valued at ${rupees(row.valuePaisa)}. The credit note amount is taken off what you owe ${esc(row.vendorName)}.` : `${esc(row.vendorName)} has no unpaid bill to take the credit off.`}</p>`
        ),
        onSave: async () => {
          const invoiceId = valueOf("set-bill");
          if (invoiceId && !valueOf("set-note")) { showToast("Enter the credit note number.", "error"); return false; }
          const creditPaisa = Math.round(Number(valueOf("set-amount")) * 100);
          if (invoiceId && !(creditPaisa > 0)) { showToast("Enter the amount on the credit note.", "error"); return false; }
          await apiPost(`/procurement/returns/${row.returnId}/settle`, { invoiceId, ...(invoiceId ? { creditNoteNumber: valueOf("set-note"), creditPaisa } : { creditNoteNumber: "" }) });
          showToast("Return settled.", "success");
          reload();
          return true;
        },
      });
    },
  });
}

export async function openReturnForm(reload) {
  const cafes = await cafeSelect("ret-cafe");
  let lots = [];
  let catalogue = [];
  const loadLots = async () => {
    const select = document.getElementById("ret-lot");
    lots = valueOf("ret-cafe") ? ((await apiGet(`/inventory/lots?cafeId=${encodeURIComponent(valueOf("ret-cafe"))}`).catch(() => null))?.lots || []).filter((lot) => lot.quantityBase > 0) : [];
    const name = (lot) => catalogue.find((item) => item.itemId === lot.itemId)?.name || lot.itemId;
    select.innerHTML = `<option value="">${lots.length ? "Choose the batch" : "No stock batches at this café"}</option>${lots.map((lot) => `<option value="${esc(lot.lotId)}">${esc(name(lot))}: ${Number(lot.quantityBase.toFixed(3))}, expires ${esc(lot.expiryDate)}</option>`).join("")}`;
  };
  const orders = {};
  const suggest = async () => {
    const lot = lots.find((row) => row.lotId === valueOf("ret-lot"));
    const item = catalogue.find((row) => row.itemId === lot?.itemId);
    document.getElementById("ret-vendor-box").style.display = lot && !lot.vendorId ? "" : "none";
    const orderId = lot?.procurementReference || "";
    if (orderId && !(orderId in orders)) orders[orderId] = (await apiGet(`/procurement/orders/${encodeURIComponent(orderId)}`).catch(() => null))?.data?.order || null;
    if (valueOf("ret-lot") !== (lot?.lotId || "")) return;
    const price = orders[orderId]?.lineItems?.find((line) => line.itemId === lot?.itemId)?.unitPricePaisa || item?.approvedVendors?.find((row) => row.vendorId === lot?.vendorId)?.pricePaisa || item?.authorizedPricePaisa || 0;
    document.getElementById("ret-value").value = lot && price ? ((lot.quantityBase * price) / 100).toFixed(2) : "";
  };
  openModal({
    title: "Send goods back to a supplier", maxWidth: "560px", saveLabel: "Send back",
    body: grid(
      `<p style="grid-column:1/-1;margin:0;font-size:13px;color:var(--muted);">The whole batch leaves your stock when you save.</p>` +
      fieldHtml("Café", cafes) + fieldHtml("Batch", `<select class="z-input" id="ret-lot" style="width:100%;"><option value="">Loading…</option></select>`) +
      `<div id="ret-vendor-box" style="grid-column:1/-1;display:none;">${fieldHtml("Supplier", picker("vendor", { id: "ret-vendor" }))}</div>` +
      fieldHtml("Value (₹)", input("ret-value", 'type="number" min="0" step="0.01"'), true) + fieldHtml("Why", input("ret-why", 'maxlength="500"'), true)
    ),
    onSave: async () => {
      const lot = lots.find((row) => row.lotId === valueOf("ret-lot"));
      if (!lot || !valueOf("ret-why") || valueOf("ret-value") === "" || (!lot.vendorId && !valueOf("ret-vendor"))) { showToast("Fill in the batch, the supplier, the value and the reason.", "error"); return false; }
      await apiPost("/procurement/returns", { cafeId: valueOf("ret-cafe"), lotId: lot.lotId, vendorId: lot.vendorId || valueOf("ret-vendor"), reason: valueOf("ret-why"), valuePaisa: Math.round(Number(valueOf("ret-value")) * 100) });
      showToast("Return saved and stock lowered.", "success");
      reload();
      return true;
    },
  });
  document.getElementById("ret-cafe").addEventListener("change", loadLots);
  document.getElementById("ret-lot").addEventListener("change", suggest);
  catalogue = (await apiGet("/procurement/catalogue").catch(() => null))?.data?.catalogue || [];
  await loadLots();
}
