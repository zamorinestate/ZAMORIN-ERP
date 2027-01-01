// Suggestions for boxes that need a record's ID. Nobody should have to know or
// type an ID from memory: put data-pick="user|vendor|asset|cafe|ingredient" on the
// input and a list of names appears as soon as it is opened.
// data-pick-type="<select id>" follows a "record type" drop-down instead.

import { apiGet } from "../apiClient.js";
import { state } from "../state.js";

const KINDS = {
  user: { path: "/users?limit=100", list: (d) => d.users, id: "userId", note: (r) => String(r.role || "").replace(/_/g, " ").toLowerCase() },
  vendor: { path: "/vendors?limit=100", list: (d) => d.vendors, id: "vendorId" },
  asset: { path: "/assets?limit=100", list: (d) => d.assets, id: "assetId", note: (r) => r.cafeId },
  ingredient: { path: "/inventory/items?limit=100", list: (d) => d.items, id: "itemId" },
  cafe: { id: "cafeId", local: () => state.cafes },
};
const TYPE_TO_KIND = { VENDOR: "vendor", SUPPLIER: "vendor", INGREDIENT: "ingredient", ITEM: "ingredient", ASSET: "asset", USER: "user", EMPLOYEE: "user", CAFE: "cafe" };

const escapeAttr = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

function kindFor(input) {
  const follow = input.dataset.pickType;
  return follow ? TYPE_TO_KIND[String(document.getElementById(follow)?.value).toUpperCase()] : input.dataset.pick;
}

async function fill(input) {
  const kind = kindFor(input);
  const source = KINDS[kind];
  const listId = `${input.id || "pick"}-choices`;
  let list = document.getElementById(listId);
  if (!source) {
    if (list) list.innerHTML = "";
    return;
  }
  if (list?.dataset.kind === kind) return;
  if (!list) {
    list = document.createElement("datalist");
    list.id = listId;
    input.after(list);
    input.setAttribute("list", listId);
  }
  list.dataset.kind = kind;
  try {
    let rows = source.local?.();
    if (!rows) {
      const res = await apiGet(source.path);
      rows = source.list(res?.data || {}) || source.list(res || {}) || [];
    }
    list.innerHTML = rows
      .map((r) => {
        const note = source.note?.(r);
        return `<option value="${escapeAttr(r[source.id])}" label="${escapeAttr((r.name || r.assetName || r[source.id]) + (note ? ` (${note})` : ""))}"></option>`;
      })
      .join("");
  } catch {
    // The box still accepts a typed ID, so a failed list is not worth an error.
    delete list.dataset.kind;
  }
}

export function startRecordPickers() {
  document.addEventListener("focusin", (event) => {
    if (event.target?.matches?.("input[data-pick], input[data-pick-type]")) fill(event.target);
  });
}
