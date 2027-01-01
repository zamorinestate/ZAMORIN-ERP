// Drop-down lists of real records (items, staff, vendors, assets), so nobody has to type a code.
// Put picker("item", { name: "itemId" }) in a template; the list loads itself once it is on the page.
import { apiGet } from "../apiClient.js";

const esc = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
const list = (res, key) => {
  const box = res?.data ?? res;
  return Array.isArray(box) ? box : box?.[key] || res?.[key] || [];
};

const KINDS = {
  item: {
    empty: "Add the item under Inventory first",
    choose: "Choose an item",
    load: async () =>
      list(await apiGet("/inventory/items"), "items")
        .filter((row) => !["INACTIVE", "ARCHIVED", "DISCONTINUED"].includes(row.status))
        .map((row) => [row.itemId, `${row.name}${row.baseUnit ? ` (${String(row.baseUnit).toLowerCase()})` : ""}`]),
  },
  staff: {
    empty: "No staff found for this café",
    choose: "Choose a person",
    load: async (cafeId) =>
      list(await apiGet(`/employees?limit=200${cafeId ? `&cafeId=${encodeURIComponent(cafeId)}` : ""}`), "employees")
        .filter((row) => !["INACTIVE", "EXITED", "TERMINATED", "RESIGNED", "ARCHIVED", "SUSPENDED"].includes(row.employmentStatus || row.status))
        .map((row) => [row.userId, `${row.name || row.userId}${row.designation ? ` · ${row.designation}` : ""}`]),
  },
  vendor: {
    empty: "Add the vendor first",
    choose: "Choose a vendor",
    load: async () => list(await apiGet("/vendors?limit=200"), "vendors").map((row) => [row.vendorId, row.name || row.businessName || row.legalName || row.vendorId]),
  },
  asset: {
    empty: "Add the equipment first",
    choose: "Choose equipment",
    load: async (cafeId) =>
      list(await apiGet(`/assets?limit=200${cafeId ? `&cafeId=${encodeURIComponent(cafeId)}` : ""}`), "assets").map((row) => [row.assetId, row.name || row.assetName || row.assetId]),
  },
};

/**
 * @param {"item"|"staff"|"vendor"|"asset"} kind
 * @param {{id?:string,name?:string,value?:string,required?:boolean,optional?:string,cafeFrom?:string,cls?:string,attrs?:string}} options
 *   optional: text of an empty choice; cafeFrom: selector of the café drop-down that limits the list.
 */
export function picker(kind, { id = "", name = "", value = "", required = false, optional = "", cafeFrom = "", cls = "z-input", attrs = "" } = {}) {
  setTimeout(fillPickers, 0);
  return `<select class="${cls}" data-picker="${kind}" data-value="${esc(value)}" data-optional="${esc(optional)}" data-cafe-from="${esc(cafeFrom)}" ${id ? `id="${id}"` : ""} ${name ? `name="${name}"` : ""} ${required ? "required" : ""} ${attrs} style="width:100%;box-sizing:border-box;"><option value="${esc(value)}">Loading…</option></select>`;
}

async function fill(select) {
  const kind = KINDS[select.dataset.picker];
  const cafe = select.dataset.cafeFrom ? document.querySelector(select.dataset.cafeFrom)?.value : "";
  const keep = select.value || select.dataset.value;
  let rows;
  try {
    rows = await kind.load(cafe && cafe !== "ALL" ? cafe : "");
  } catch {
    select.innerHTML = `<option value="">The list could not be loaded</option>`;
    return;
  }
  const first = select.dataset.optional || (rows.length ? kind.choose : kind.empty);
  const known = rows.some(([key]) => key === keep);
  select.innerHTML =
    `<option value="">${esc(first)}</option>` +
    rows.map(([key, text]) => `<option value="${esc(key)}" ${key === keep ? "selected" : ""}>${esc(text)}</option>`).join("") +
    (keep && !known && !cafe ? `<option value="${esc(keep)}" selected>${esc(keep)}</option>` : "");
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

function fillPickers() {
  document.querySelectorAll("select[data-picker]:not([data-ready])").forEach((select) => {
    select.dataset.ready = "1";
    fill(select);
    const from = select.dataset.cafeFrom && document.querySelector(select.dataset.cafeFrom);
    if (from) from.addEventListener("change", () => fill(select));
  });
}
