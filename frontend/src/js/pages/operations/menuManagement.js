// PAGE: Menu & Recipes. Everything shown here is read from, and saved to, the server.
import { ROLES } from "../../navigation.js";
import { askConfirm } from "../../utils/dialogs.js";
import { exportGrid } from "../../utils/exportFile.js";
import { readXlsx } from "../../utils/xlsxRead.js";
import { apiGet, apiPost, apiPatch, apiPut, apiDelete } from "../../apiClient.js";
import { state } from "../../state.js";
import { showToast, openModal, closeModal } from "../../components.js";
import { navigate } from "../../router.js";

const CATEGORIES = [
  ["COFFEE", "Coffee"], ["TEA", "Tea"], ["BEVERAGES_OTHER", "Other drinks"], ["BAKERY", "Bakery"], ["SNACKS", "Snacks"],
  ["STARTERS", "Starters"], ["SOUPS", "Soups"], ["SALADS", "Salads"], ["MAIN_COURSE", "Main course"], ["SIDES", "Sides"],
  ["DESSERTS", "Desserts"], ["MERCHANDISE", "Merchandise"], ["OTHER", "Other"],
];
const DIETS = [["VEG", "Veg"], ["NON_VEG", "Non-veg"], ["VEGAN", "Vegan"], ["CONTAINS_EGG", "Contains egg"]];
const STATIONS = [["BEVERAGE_BAR", "Drinks bar"], ["HOT_KITCHEN", "Hot kitchen"], ["BAKERY_COLD", "Bakery and cold"], ["DESSERT", "Dessert"], ["EXPEDITER", "Pass"]];
const CONCEPTS = [["CAFE", "Café"], ["RESTAURANT", "Restaurant"], ["SHARED", "Both"]];
const SERVICE_MODES = [["TAKEAWAY", "Takeaway"], ["DELIVERY", "Delivery"], ["DINE_IN", "Dine in"], ["COUNTER", "Counter"]];
const MENU_TYPES = [["ALL_DAY", "All day"], ["BREAKFAST", "Breakfast"], ["LUNCH", "Lunch"], ["DINNER", "Dinner"], ["BRUNCH", "Brunch"], ["BEVERAGE", "Drinks"], ["DESSERT", "Dessert"], ["SPECIAL_EVENT", "Special event"]];
const GST_RATES = [["0", "0%"], ["5", "5%"], ["12", "12%"], ["18", "18%"], ["28", "28%"]];
// Units that can be converted into each other
const UNIT_FAMILIES = [["g", "kg"], ["ml", "l"], ["pcs"]];
const UNIT_ALIASES = {
  gm: "g", gram: "g", grams: "g", kgs: "kg", kilogram: "kg", litre: "l", liter: "l", ltr: "l", millilitre: "ml",
  unit: "pcs", units: "pcs", pc: "pcs", piece: "pcs", pieces: "pcs", nos: "pcs", portion: "pcs", each: "pcs",
};

const TABS = {
  items: ["Menu Items", "📋", "Everything you sell: price, sizes, options, GST and the recipe behind it."],
  menus: ["Menus and Timings", "📅", "Breakfast, lunch and other menus with their hours."],
  recipes: ["Recipes", "🍳", "Ingredients used per item. Each sale takes these out of stock."],
  modifiers: ["Options and Add-ons", "🔀", "Milk choices, extra shots and other choices offered at the till."],
  combos: ["Combos", "🍱", "Meal deals sold at one price."],
  packaging: ["Packaging", "📦", "Cups, lids and bags taken out of stock for takeaway and delivery."],
  pricing: ["Café Prices", "💰", "A different price for one café."],
  availability: ["Sold Out Control", "🟢", "Stop or restart selling an item at a café."],
  publishing: ["Change Notes", "🚀", "A record of planned and finished menu changes."],
  simulator: ["Menu Preview", "🧮", "The menu as one café's till shows it right now."],
  integrity: ["Menu Check", "🛡️", "Missing prices, categories, recipes and ingredient links."],
  analytics: ["Sales and Margin", "📈", "What sold in the last 30 days and what it earned."],
};

let activeTab = "overview";
let activeConcept = "ALL";
let activeCategory = "ALL";
let searchQuery = "";
let activeCafeId = "";

const esc = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const rupees = (paisa) => `₹${((Number(paisa) || 0) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const toPaisa = (value) => Math.round(Number(value) * 100);
const labelOf = (list, code) => list.find(([value]) => value === code)?.[1] || String(code || "").replace(/_/g, " ").toLowerCase().replace(/^./, (c) => c.toUpperCase());
const isMaster = () => state.role === ROLES.MASTER;
const canSwitchSoldOut = () => isMaster() || state.role === ROLES.CAFE_ADMIN;
const fresh = (path) => apiGet(path, { bypassCache: true });
const badge = (text, tone = "") => `<span class="z-badge ${tone}">${esc(text)}</span>`;
const options = (list, selected) => list.map(([value, label]) => `<option value="${esc(value)}" ${String(value) === String(selected ?? "") ? "selected" : ""}>${esc(label)}</option>`).join("");
const unitKey = (unit) => { const u = String(unit || "pcs").toLowerCase(); return UNIT_ALIASES[u] || u; };
const unitsFor = (baseUnit) => UNIT_FAMILIES.find((family) => family.includes(unitKey(baseUnit))) || [unitKey(baseUnit)];
const cafeList = () => (state.cafes || []).map((c) => [c.cafeId || c.id, c.name || c.cafeId || c.id]);

const loadItems = async (params = "") => (await fresh(`/menu/items?limit=500${params}`)).items || [];
const loadRecipes = async () => (await fresh("/menu/recipes")).recipes || [];
const loadGroups = async () => (await fresh("/menu/modifier-groups")).modifierGroups || [];
const loadStock = async () => ((await fresh("/inventory/items")).items || []).filter((i) => i.status !== "ARCHIVED");

// ── Page frame ───────────────────────────────────────────────────────────────
export function setMenuActiveTab(tab) {
  activeTab = tab || "overview";
}

export function renderMenuManagement(subroute) {
  if (subroute !== undefined) activeTab = subroute || "overview";
  return `<div class="page-enter menu-page" style="padding-bottom:60px;"><div id="menu-workspace-wrap"><div style="display:flex;justify-content:center;padding:40px;"><div class="spinner"></div></div></div></div>`;
}

export async function wireMenuManagement(root, subroute) {
  if (subroute !== undefined) activeTab = subroute || "overview";
  const wrap = root.querySelector("#menu-workspace-wrap");
  if (!wrap) return;
  const cafes = cafeList();
  if (!cafes.some(([id]) => id === activeCafeId)) {
    activeCafeId = cafes.some(([id]) => id === state.currentCafeId) ? state.currentCafeId : cafes[0]?.[0] || "";
  }
  if (TABS[activeTab]) await renderTab(wrap);
  else await renderOverview(wrap);
}

async function renderOverview(wrap) {
  let overview = null;
  try { overview = await fresh("/menu/overview"); } catch (err) { showToast(err.message, "error"); }
  const k = overview?.kpis;
  const badges = {
    items: k ? `${k.activeItems} on sale` : "", recipes: k ? `${k.totalRecipes} recipes` : "",
    availability: k?.soldOutCount ? `${k.soldOutCount} sold out` : "", publishing: k?.pendingChangeSets ? `${k.pendingChangeSets} open` : "",
    integrity: k?.integrityIssuesCount ? `${k.integrityIssuesCount} to fix` : "",
  };
  const kpi = (label, value, note) => `<article class="z-card" style="padding:16px 18px;"><div style="font-size:12px;color:var(--muted);font-weight:700;">${label}</div><div style="font-size:24px;font-weight:800;color:var(--ink);margin:6px 0 2px;">${value}</div><div style="font-size:12px;color:var(--muted);">${note}</div></article>`;
  wrap.innerHTML = `
    <div class="page-header" style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:20px;flex-wrap:wrap;gap:12px;">
      <div>
        <h1 class="page-title" style="margin:0;">Menu &amp; Recipes</h1>
        <p class="page-subtitle" style="margin:4px 0 0;">What you sell, what it costs, and what each sale takes out of stock.</p>
      </div>
      <div style="display:flex;gap:8px;">
        <button id="btn-launch-menu-board" class="z-btn z-btn-secondary" type="button">🖥️ Menu board</button>
        ${isMaster() ? `<button id="btn-first-item" class="z-btn z-btn-primary" type="button">+ Add item</button>` : ""}
      </div>
    </div>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:14px;margin-bottom:22px;">
      ${kpi("Items on sale", k?.activeItems ?? "-", k ? `${k.cafeOfferings} café, ${k.restaurantOfferings} restaurant` : "")}
      ${kpi("Recipes", k?.totalRecipes ?? "-", k ? `${k.missingRecipeCount} items have no recipe` : "")}
      ${kpi("Sold out", k?.soldOutCount ?? "-", "Across all cafés")}
      ${kpi("Things to fix", k?.integrityIssuesCount ?? "-", "From the menu check")}
    </div>
    <div class="module-tile-grid">
      ${Object.entries(TABS).map(([id, [title, icon, text]]) => `
        <button class="module-hub-tile" data-menu-hub-tile="${id}" type="button">
          <div class="module-tile-icon-box">${icon}</div>
          <div class="module-tile-content">
            <div class="module-tile-title-row"><span class="module-tile-title">${title}</span>${badges[id] ? `<span class="module-tile-badge">${esc(badges[id])}</span>` : ""}</div>
            <div class="module-tile-sub">${text}</div>
          </div>
        </button>`).join("")}
    </div>`;
  wrap.querySelectorAll("[data-menu-hub-tile]").forEach((btn) => btn.addEventListener("click", () => navigate(`menu/${btn.dataset.menuHubTile}`)));
  wrap.querySelector("#btn-launch-menu-board").addEventListener("click", () => window.open("#menu-board", "DigitalMenuBoard", "width=1920,height=1080"));
  wrap.querySelector("#btn-first-item")?.addEventListener("click", () => openItemForm(null, () => renderOverview(wrap)));
}

const RENDERERS = {
  items: renderItems, menus: renderMenus, recipes: renderRecipes, modifiers: renderModifiers, combos: renderCombos, packaging: renderPackaging,
  pricing: renderPricing, availability: renderAvailability, publishing: renderPublishing, simulator: renderPreview, integrity: renderIntegrity, analytics: renderAnalytics,
};

async function renderTab(wrap) {
  const [title, icon, text] = TABS[activeTab];
  wrap.innerHTML = `
    <div class="z-card" style="padding:14px 18px;margin-bottom:16px;display:flex;justify-content:space-between;align-items:flex-start;flex-wrap:wrap;gap:12px;">
      <div>
        <button id="menu-back-to-hub-btn" data-back-to-hub="true" class="btn-back-nav" type="button"><span class="back-icon">←</span><span>Menu</span></button>
        <h1 style="font-size:22px;font-weight:800;color:var(--ink);margin:6px 0 0;">${icon} ${title}</h1>
        <p style="font-size:12.5px;color:var(--muted);margin:4px 0 0;">${text}</p>
      </div>
      <div id="menu-tab-actions" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;"></div>
    </div>
    <div id="menu-submodule-inner-content"><div style="text-align:center;padding:30px;"><div class="spinner"></div></div></div>`;
  wrap.querySelector("#menu-back-to-hub-btn").addEventListener("click", () => navigate("menu"));
  const box = wrap.querySelector("#menu-submodule-inner-content");
  const actions = wrap.querySelector("#menu-tab-actions");
  const reload = () => renderTab(wrap);
  try {
    await RENDERERS[activeTab](box, actions, reload);
  } catch (err) {
    box.innerHTML = `<div class="z-card" style="padding:24px;text-align:center;"><p style="margin:0 0 12px;">${esc(err.message || "This page could not be loaded.")}</p><button class="z-btn z-btn-secondary" type="button">Try again</button></div>`;
    box.querySelector("button").addEventListener("click", reload);
  }
}

function addAction(actions, label, onClick, primary = false) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = `z-btn z-btn-sm ${primary ? "z-btn-primary" : "z-btn-secondary"}`;
  btn.textContent = label;
  btn.addEventListener("click", onClick);
  actions.appendChild(btn);
}

function cafePicker(actions, reload) {
  const label = document.createElement("label");
  label.style.cssText = "display:flex;align-items:center;gap:6px;font-size:13px;font-weight:600;";
  label.innerHTML = `Café <select class="z-input z-select">${options(cafeList(), activeCafeId)}</select>`;
  label.querySelector("select").addEventListener("change", (e) => { activeCafeId = e.target.value; reload(); });
  actions.appendChild(label);
}

const needCafe = (box) => {
  if (activeCafeId) return false;
  box.innerHTML = `<div class="z-card" style="padding:24px;text-align:center;color:var(--muted);">Add a café first, under Administration.</div>`;
  return true;
};

const table = (heads, rows, empty) => `
  <div class="z-card" style="padding:0;overflow-x:auto;">
    <table class="z-data-table" style="width:100%;font-size:13px;">
      <thead><tr>${heads.map((h) => `<th style="text-align:left;padding:10px 12px;">${h}</th>`).join("")}</tr></thead>
      <tbody>${rows.length ? rows.join("") : `<tr><td colspan="${heads.length}" style="text-align:center;padding:28px;color:var(--muted);">${empty}</td></tr>`}</tbody>
    </table>
  </div>`;
const cells = (...values) => values.map((v) => `<td style="padding:10px 12px;">${v}</td>`).join("");
const on = (box, selector, handler) => box.querySelectorAll(selector).forEach((el) => el.addEventListener("click", (e) => { e.stopPropagation(); handler(el.dataset.id, el); }));
const smallBtn = (cls, id, label) => `<button type="button" class="z-btn z-btn-sm z-btn-ghost ${cls}" data-id="${esc(id)}">${label}</button>`;

// ── Form helpers ─────────────────────────────────────────────────────────────
const field = (label, control, hint = "") => `<label style="display:block;font-size:12.5px;font-weight:600;">${label}${control}${hint ? `<span style="display:block;font-weight:400;color:var(--muted);font-size:11.5px;margin-top:2px;">${hint}</span>` : ""}</label>`;
const input = (name, value = "", attrs = "") => `<input class="z-input" style="width:100%;" name="${name}" value="${esc(value)}" ${attrs}>`;
const select = (name, list, value) => `<select class="z-input z-select" style="width:100%;" name="${name}">${options(list, value)}</select>`;
const tick = (name, label, checked) => `<label style="display:flex;gap:8px;align-items:center;font-size:12.5px;"><input type="checkbox" name="${name}" ${checked ? "checked" : ""}> ${label}</label>`;
const grid = (...parts) => `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;">${parts.join("")}</div>`;

/** Opens a form window. `save` gets a reader for the fields and throws to keep the window open. */
function openForm({ title, body, saveLabel = "Save", save, maxWidth = "720px", wire }) {
  const dialog = openModal({
    title: esc(title), maxWidth, saveLabel, cancelLabel: "Cancel",
    body: `<div style="display:flex;flex-direction:column;gap:14px;">${body}<div role="alert" data-form-error style="color:var(--err);font-size:12.5px;min-height:16px;"></div></div>`,
    onSave: async () => {
      const get = (name) => dialog.querySelector(`[name="${name}"]`)?.value.trim() ?? "";
      const checked = (name) => Boolean(dialog.querySelector(`[name="${name}"]`)?.checked);
      const all = (name) => [...dialog.querySelectorAll(`[name="${name}"]:checked`)].map((el) => el.value);
      try {
        await save({ get, checked, all, dialog });
      } catch (err) {
        dialog.querySelector("[data-form-error]").textContent = err.message || "This could not be saved.";
        return false;
      }
      return true;
    },
  });
  wire?.(dialog);
  return dialog;
}
const must = (condition, message) => { if (!condition) throw new Error(message); };

/** A small editable list. `cellsFor(row)` returns the inputs, `read(tr)` returns the row or null when it is empty. */
function rowEditor(host, { heads, rows, cellsFor, read, addLabel, onRow }) {
  host.innerHTML = `<div style="overflow-x:auto;"><table style="width:100%;font-size:12.5px;"><thead><tr>${heads.map((h) => `<th style="text-align:left;padding:2px 4px;">${h}</th>`).join("")}<th></th></tr></thead><tbody></tbody></table></div><button type="button" class="z-btn z-btn-sm z-btn-secondary" style="margin-top:6px;">+ ${addLabel}</button>`;
  const body = host.querySelector("tbody");
  const add = (row = {}) => {
    const tr = document.createElement("tr");
    tr.innerHTML = cellsFor(row).map((c) => `<td style="padding:3px 4px;">${c}</td>`).join("") + `<td><button type="button" class="z-btn z-btn-sm z-btn-ghost" aria-label="Remove">✕</button></td>`;
    tr.querySelector("button").addEventListener("click", () => tr.remove());
    body.appendChild(tr);
    onRow?.(tr, row);
  };
  rows.forEach(add);
  host.querySelector(":scope > button").addEventListener("click", () => add());
  return () => [...body.children].map(read).filter(Boolean);
}
const cellInput = (key, value, attrs = "") => `<input class="z-input" style="width:100%;min-width:80px;" data-k="${key}" value="${esc(value ?? "")}" ${attrs}>`;
const cellSelect = (key, list, value) => `<select class="z-input z-select" style="width:100%;min-width:110px;" data-k="${key}">${options(list, value)}</select>`;
const val = (tr, key) => tr.querySelector(`[data-k="${key}"]`)?.value.trim() ?? "";

/** Rows that pick a stock item, a quantity and a unit that fits how the item is stocked. */
function stockRowEditor(host, { stock, recipes = [], rows, addLabel, signed = false }) {
  const list = [["", "Choose an item"], ...stock.map((i) => [`I:${i.itemId}`, `${i.name} (${i.baseUnit})`]), ...recipes.map((r) => [`R:${r.recipeId}`, `${r.name} (prepared)`])];
  const baseUnitOf = (ref) => ref.startsWith("I:") ? stock.find((i) => i.itemId === ref.slice(2))?.baseUnit : recipes.find((r) => r.recipeId === ref.slice(2))?.yieldUom;
  return rowEditor(host, {
    heads: ["Item", "Quantity", "Unit"], addLabel, rows,
    cellsFor: (row) => [
      cellSelect("ref", list, row.ref), cellInput("quantity", row.quantity, `type="number" step="any" ${signed ? "" : 'min="0"'}`), cellSelect("uom", [], ""),
    ],
    onRow: (tr, row) => {
      const fill = (chosen) => {
        const units = unitsFor(baseUnitOf(val(tr, "ref")) || "pcs");
        tr.querySelector('[data-k="uom"]').innerHTML = options(units.map((u) => [u, u]), units.includes(chosen) ? chosen : units[0]);
      };
      fill(unitKey(row.uom));
      tr.querySelector('[data-k="ref"]').addEventListener("change", () => fill());
    },
    read: (tr) => {
      const ref = val(tr, "ref");
      if (!ref) return null;
      const quantity = Number(val(tr, "quantity"));
      const name = tr.querySelector('[data-k="ref"]').selectedOptions[0].textContent.replace(/ \([^()]*\)$/, "");
      must(signed ? quantity !== 0 && Number.isFinite(quantity) : quantity > 0, `Enter a quantity for ${name}.`);
      return { ref, id: ref.slice(2), isRecipe: ref.startsWith("R:"), name, quantity, uom: val(tr, "uom").toUpperCase() };
    },
  });
}

// ── Items ────────────────────────────────────────────────────────────────────
async function renderItems(box, actions, reload) {
  if (cafeList().length) cafePicker(actions, reload);
  if (isMaster()) addAction(actions, "+ Add item", () => openItemForm(null, reload), true);
  const items = await loadItems(`&concept=${activeConcept}${activeCafeId ? `&cafeId=${encodeURIComponent(activeCafeId)}` : ""}`);
  box.innerHTML = `
    <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px;">
      <input type="search" id="inp-menu-search" class="z-input" placeholder="Search name or code" value="${esc(searchQuery)}" style="max-width:240px;" aria-label="Search items">
      <select id="menu-cat" class="z-input z-select" aria-label="Category">${options([["ALL", "All categories"], ...CATEGORIES], activeCategory)}</select>
      <select id="menu-concept" class="z-input z-select" aria-label="Café or restaurant">${options([["ALL", "Café and restaurant"], ...CONCEPTS.slice(0, 2)], activeConcept)}</select>
    </div><div id="menu-item-rows"></div>`;
  const draw = () => {
    const q = searchQuery.toLowerCase();
    const shown = items.filter((i) => (activeCategory === "ALL" || i.category === activeCategory) && (!q || `${i.name} ${i.plu || ""} ${i.menuItemId}`.toLowerCase().includes(q)));
    const list = box.querySelector("#menu-item-rows");
    list.innerHTML = table(["Code", "Item", "Category", "Type", "Price", "On sale", ""], shown.map((i) => `
      <tr class="clickable-row" data-id="${esc(i.menuItemId)}" style="cursor:pointer;">${cells(
        `<code>${esc(i.plu || i.menuItemId)}</code>`,
        `<strong>${esc(i.name)}</strong>${i.description ? `<br><span style="color:var(--muted);font-size:12px;">${esc(i.description)}</span>` : ""}${i.variantsCount || i.modifierGroups.length ? `<br><span style="color:var(--muted);font-size:12px;">${[i.variantsCount && `${i.variantsCount} sizes`, i.modifierGroups.map((g) => g.name).join(", ")].filter(Boolean).map(esc).join(" · ")}</span>` : ""}`,
        esc(i.comboGroups?.length ? "Combo" : labelOf(CATEGORIES, i.category)), badge(i.foodType, i.foodType === "Non-Veg" ? "z-badge-danger" : "z-badge-success"),
        `${rupees(i.currentPricePaisa)}${i.localPricePaisaOverride !== null ? `<br><span style="color:var(--muted);font-size:12px;">usual ${rupees(i.basePricePaisa)}</span>` : ""}`,
        canSwitchSoldOut() && activeCafeId ? `<button type="button" class="z-badge ${i.isAvailable ? "z-badge-success" : "z-badge-danger"} js-toggle" data-id="${esc(i.menuItemId)}" style="cursor:pointer;border:none;">${i.isAvailable ? "On sale" : "Sold out"}</button>` : badge(i.isAvailable ? "On sale" : "Sold out", i.isAvailable ? "z-badge-success" : "z-badge-danger"),
        isMaster() ? `${i.comboGroups?.length ? "" : smallBtn("js-edit", i.menuItemId, "Edit")}${i.comboGroups?.length ? "" : smallBtn("js-retire", i.menuItemId, "Remove")}` : "",
      )}</tr>`), items.length ? "Nothing matches this search." : "No items yet. Add your first item to start selling.");
    list.querySelectorAll("tr[data-id]").forEach((tr) => tr.addEventListener("click", () => openItemDetail(tr.dataset.id)));
    on(list, ".js-toggle", async (id) => { if (await setSoldOut(items.find((i) => i.menuItemId === id))) reload(); });
    on(list, ".js-edit", (id) => openItemForm(items.find((i) => i.menuItemId === id), reload));
    on(list, ".js-retire", async (id) => {
      const item = items.find((i) => i.menuItemId === id);
      if (!(await askConfirm({ title: "Remove item", message: `Stop selling ${item.name} everywhere? Past bills stay as they are.`, okLabel: "Remove", danger: true }))) return;
      try { await apiDelete(`/menu/items/${encodeURIComponent(id)}`); showToast(`${item.name} removed from the menu.`, "success"); reload(); } catch (err) { showToast(err.message, "error"); }
    });
  };
  draw();
  box.querySelector("#inp-menu-search").addEventListener("input", (e) => { searchQuery = e.target.value.trim(); draw(); });
  box.querySelector("#menu-cat").addEventListener("change", (e) => { activeCategory = e.target.value; draw(); });
  box.querySelector("#menu-concept").addEventListener("change", (e) => { activeConcept = e.target.value; reload(); });
}

async function setSoldOut(item) {
  const isAvailable = !item.isAvailable;
  try {
    await apiPost(`/menu/outlets/${encodeURIComponent(activeCafeId)}/offerings/${encodeURIComponent(item.menuItemId)}/availability`, { isAvailable, reason: isAvailable ? null : "Sold out" });
    showToast(isAvailable ? `${item.name} is on sale again.` : `${item.name} is marked sold out.`, "success");
    return true;
  } catch (err) { showToast(err.message, "error"); return false; }
}

async function openItemForm(item, done) {
  let recipes, groups, stock;
  try { [recipes, groups, stock] = await Promise.all([loadRecipes(), loadGroups(), loadStock()]); } catch (err) { showToast(err.message, "error"); return; }
  let readVariants;
  const source = item?.primaryRecipeId ? `R:${item.primaryRecipeId}` : item?.inventoryItemId ? `I:${item.inventoryItemId}` : "";
  const diet = DIETS.map(([code]) => code).filter((code) => code !== "VEG").find((code) => item?.dietaryTags?.includes(code)) || "VEG";
  openForm({
    title: item ? `Edit ${item.name}` : "Add item", saveLabel: item ? "Save changes" : "Add item",
    body: `
      ${grid(field("Name", input("name", item?.name, 'maxlength="150" required')), field("Price (₹)", input("price", item ? item.basePricePaisa / 100 : "", 'type="number" min="0" step="0.01" required'), "GST is added on top, if the café has a GST number."))}
      ${grid(field("Category", select("category", CATEGORIES, item?.category || "COFFEE")), field("Food type", select("diet", DIETS, diet)), field("GST rate", select("tax", GST_RATES, item?.taxRatePercent ?? 5)))}
      ${grid(field("Made at", select("station", STATIONS, item?.prepStation || "BEVERAGE_BAR")), field("Sold in", select("concept", CONCEPTS, item?.conceptEligibility || "CAFE")), field("Short code", input("plu", item?.plu, `maxlength="30" ${item ? "disabled" : ""}`), "Optional, for quick search at the till"))}
      ${field("Description", input("description", item?.description, 'maxlength="500"'))}
      ${field("Takes out of stock", select("source", [["", "Nothing (stock is not tracked)"], ...recipes.filter((r) => !r.isSubRecipe).map((r) => [`R:${r.recipeId}`, `Recipe: ${r.name}`]), ...stock.map((i) => [`I:${i.itemId}`, `One unit of: ${i.name}`])], source), "Use a recipe for things you make. Use a stock item for things you resell, such as bottled water.")}
      <div><div style="font-size:12.5px;font-weight:600;margin-bottom:4px;">Sizes</div><div data-variants></div><div style="color:var(--muted);font-size:11.5px;">Leave empty if there is only one size. "Recipe ×" says how much more a size uses, such as 1.5.</div></div>
      <div><div style="font-size:12.5px;font-weight:600;margin-bottom:4px;">Options offered at the till</div>${groups.length ? `<div style="display:flex;gap:12px;flex-wrap:wrap;">${groups.map((g) => `<label style="font-size:12.5px;"><input type="checkbox" name="groups" value="${esc(g.modifierGroupId)}" ${item?.modifierGroupIds?.includes(g.modifierGroupId) ? "checked" : ""}> ${esc(g.name)}</label>`).join("")}</div>` : `<span style="color:var(--muted);font-size:12.5px;">None yet. Create them under Options and Add-ons.</span>`}</div>
      ${tick("decimal", "Sold by weight, so part quantities such as 0.450 are allowed", item?.allowDecimalQuantity)}`,
    wire: (dialog) => {
      readVariants = rowEditor(dialog.querySelector("[data-variants]"), {
        heads: ["Size", "Price (₹)", "Recipe ×"], addLabel: "Add a size", rows: item?.variants || [],
        cellsFor: (v) => [cellInput("name", v.name, `placeholder="Large" data-id="${esc(v.variantId || "")}"`), cellInput("price", v.pricePaisa !== undefined ? v.pricePaisa / 100 : "", 'type="number" min="0" step="0.01"'), cellInput("mult", v.recipeQuantityMultiplier ?? 1, 'type="number" min="0.1" step="0.1"')],
        read: (tr) => {
          const name = val(tr, "name");
          if (!name && !val(tr, "price")) return null;
          must(name && val(tr, "price") !== "", "Every size needs a name and a price.");
          return { variantId: tr.querySelector('[data-k="name"]').dataset.id || undefined, name, pricePaisa: toPaisa(val(tr, "price")), recipeQuantityMultiplier: Number(val(tr, "mult")) || 1 };
        },
      });
    },
    save: async ({ get, checked, all }) => {
      must(get("name"), "Enter a name.");
      must(get("price") !== "" && Number(get("price")) >= 0, "Enter a price.");
      const src = get("source");
      const body = {
        name: get("name"), currentPricePaisa: toPaisa(get("price")), category: get("category"), dietaryTags: [get("diet")], taxRatePercent: Number(get("tax")),
        prepStation: get("station"), conceptEligibility: get("concept"), description: get("description"),
        primaryRecipeId: src.startsWith("R:") ? src.slice(2) : null, inventoryItemId: src.startsWith("I:") ? src.slice(2) : null,
        variants: readVariants(), modifierGroupIds: all("groups"), allowDecimalQuantity: checked("decimal"),
      };
      if (item) await apiPatch(`/menu/items/${encodeURIComponent(item.menuItemId)}`, body);
      else await apiPost("/menu/items", { ...body, ...(get("plu") ? { plu: get("plu") } : {}) });
      showToast(item ? `${body.name} updated.` : `${body.name} added. It is on sale at the till now.`, "success");
      done?.();
    },
  });
}

async function openItemDetail(menuItemId) {
  try {
    const { item, recipeCost, outletOfferings = [] } = await fresh(`/menu/items/${encodeURIComponent(menuItemId)}`);
    const cost = recipeCost?.portionCostPaisa || 0;
    const price = item.currentPricePaisa;
    const row = (label, value) => `<div style="display:flex;justify-content:space-between;gap:12px;padding:6px 0;border-bottom:1px solid var(--line);"><span style="color:var(--muted);">${label}</span><strong style="text-align:right;">${value}</strong></div>`;
    openModal({
      title: esc(item.name), maxWidth: "520px", cancelLabel: "Close",
      body: `<div style="font-size:13px;">
        ${row("Price", rupees(price))}${row("Category", esc(labelOf(CATEGORIES, item.category)))}${row("Food type", esc((item.dietaryTags || []).map((t) => labelOf(DIETS, t)).join(", ") || "-"))}
        ${row("Allergens", esc((item.allergenTags || []).join(", ") || "None recorded"))}
        ${row("Ingredient cost", cost ? `${rupees(cost)} (${price ? ((cost / price) * 100).toFixed(1) : "-"}% of price)` : item.primaryRecipeId ? "Add purchase costs to the ingredients" : "No recipe linked")}
        ${(item.variants || []).map((v) => row(`Size: ${esc(v.name)}`, rupees(v.pricePaisa))).join("")}
        ${outletOfferings.filter((o) => o.localPricePaisaOverride !== null || !o.isAvailable).map((o) => row(esc(labelOf(cafeList(), o.outletId)), `${o.localPricePaisaOverride !== null ? rupees(o.localPricePaisaOverride) : ""} ${o.isAvailable ? "" : "Sold out"}`)).join("")}
        ${(item.priceHistory || []).length > 1 ? `<h4 style="margin:14px 0 4px;">Price changes</h4>${item.priceHistory.slice(-5).reverse().map((h) => row(new Date(h.effectiveFrom).toLocaleDateString("en-IN"), rupees(h.pricePaisa))).join("")}` : ""}
      </div>`,
    });
  } catch (err) { showToast(err.message, "error"); }
}

// ── Menus ────────────────────────────────────────────────────────────────────
async function renderMenus(box, actions, reload) {
  const { menus = [] } = await fresh("/menu/menus");
  if (isMaster()) addAction(actions, "+ Add menu", () => openForm({
    title: "Add menu", maxWidth: "520px", saveLabel: "Add menu",
    body: `${field("Name", input("name", "", 'placeholder="Breakfast menu" required'))}${grid(field("Type", select("type", MENU_TYPES, "ALL_DAY")), field("For", select("concept", CONCEPTS, "CAFE")))}${grid(field("Starts", input("start", "07:00", 'type="time"')), field("Ends", input("end", "23:00", 'type="time"')))}
      <div><div style="font-size:12.5px;font-weight:600;margin-bottom:4px;">Cafés</div>${cafeList().map(([id, name]) => `<label style="margin-right:12px;font-size:12.5px;"><input type="checkbox" name="cafes" value="${esc(id)}" checked> ${esc(name)}</label>`).join("") || "No cafés yet"}</div>`,
    save: async ({ get, all }) => {
      must(get("name"), "Enter a name.");
      await apiPost("/menu/menus", { name: get("name"), concept: get("concept"), menuType: get("type"), schedule: { startTime: get("start"), endTime: get("end") }, outletIds: all("cafes") });
      showToast("Menu added.", "success"); reload();
    },
  }), true);
  box.innerHTML = table(["Menu", "Type", "Hours", "Cafés"], menus.map((m) => `<tr>${cells(`<strong>${esc(m.name)}</strong>`, esc(labelOf(MENU_TYPES, m.menuType)), `${esc(m.schedule?.startTime || "00:00")} to ${esc(m.schedule?.endTime || "23:59")}`, esc((m.outletIds || []).map((id) => labelOf(cafeList(), id)).join(", ") || "All"))}</tr>`), "No menus yet.");
}

// ── Recipes ──────────────────────────────────────────────────────────────────
async function renderRecipes(box, actions, reload) {
  const recipes = await loadRecipes();
  if (isMaster()) {
    addAction(actions, "+ Add recipe", () => openRecipeForm(null, reload), true);
    addAction(actions, "Start from an idea", () => openRecipeIdea(reload));
    addAction(actions, "Swap an ingredient", () => openSwapForm(reload));
    addAction(actions, "Upload Excel", () => importRecipes(reload));
  }
  addAction(actions, "Download Excel", exportRecipes);
  box.innerHTML = table(["Recipe", "Makes", "Ingredients", "Kind", ""], recipes.map((r) => `<tr class="clickable-row" data-id="${esc(r.recipeId)}" style="cursor:pointer;">${cells(
    `<strong>${esc(r.name)}</strong><br><code style="font-size:11.5px;">${esc(r.recipeId)}</code>`, `${r.batchYield} ${esc(String(r.yieldUom).toLowerCase())}`, r.ingredients?.length || 0, r.isSubRecipe ? "Prepared in advance" : "Menu recipe", isMaster() ? smallBtn("js-edit", r.recipeId, "Edit") : "")}</tr>`),
  "No recipes yet. Add one, then link it to a menu item so sales reduce stock.");
  box.querySelectorAll("tr[data-id]").forEach((tr) => tr.addEventListener("click", () => openRecipeDetail(tr.dataset.id)));
  on(box, ".js-edit", (id) => openRecipeForm(recipes.find((r) => r.recipeId === id), reload));
}

async function openRecipeForm(recipe, done, draft = null) {
  let recipes, stock, items;
  try { [recipes, stock, items] = await Promise.all([loadRecipes(), loadStock(), loadItems()]); } catch (err) { showToast(err.message, "error"); return; }
  if (!stock.length) { showToast("Add your ingredients under Inventory first.", "warning"); return; }
  const src = recipe || draft || {};
  const linked = recipe ? items.find((i) => i.primaryRecipeId === recipe.recipeId) : null;
  let readLines;
  openForm({
    title: recipe ? `Edit ${recipe.name}` : "Add recipe", saveLabel: recipe ? "Save changes" : "Add recipe",
    body: `
      ${grid(field("Name", input("name", src.name, 'maxlength="200" required')), field("Makes", input("yield", src.batchYield || 1, 'type="number" min="0.01" step="any"'), "How many portions these amounts make"), field("Counted in", select("yieldUom", [["PORTION", "portions"], ["ML", "ml"], ["L", "litres"], ["G", "grams"], ["KG", "kilograms"]], String(src.yieldUom || "PORTION").toUpperCase())))}
      <div><div style="font-size:12.5px;font-weight:600;margin-bottom:4px;">Ingredients</div><div data-lines></div></div>
      ${draft?.hints ? `<div style="font-size:12px;color:var(--muted);">Typical amounts: ${esc(draft.hints)}</div>` : ""}
      ${field("Method", `<textarea class="z-input" style="width:100%;" rows="3" name="method">${esc(src.instructionsText || "")}</textarea>`)}
      ${tick("sub", "Prepared in advance and used inside other recipes, such as a syrup", src.isSubRecipe)}
      ${recipe ? "" : field("Link to menu item", select("item", [["", "Not now"], ...items.filter((i) => !i.primaryRecipeId && !i.comboGroups?.length).map((i) => [i.menuItemId, i.name])], ""), "Each sale of this item will take these ingredients out of stock.")}
      ${linked ? `<div style="font-size:12.5px;color:var(--muted);">Used by ${esc(linked.name)}.</div>` : ""}`,
    wire: (dialog) => {
      readLines = stockRowEditor(dialog.querySelector("[data-lines]"), {
        stock, recipes: recipes.filter((r) => r.isSubRecipe && r.recipeId !== recipe?.recipeId), addLabel: "Add an ingredient",
        rows: src.ingredients?.length ? src.ingredients.map((i) => ({ ref: i.subRecipeId ? `R:${i.subRecipeId}` : i.inventoryItemId ? `I:${i.inventoryItemId}` : "", quantity: i.quantity, uom: i.uom })) : [{}],
      });
    },
    save: async ({ get, checked }) => {
      must(get("name"), "Enter a name.");
      must(Number(get("yield")) > 0, "Say how much this recipe makes.");
      const lines = readLines();
      must(lines.length, "Add at least one ingredient.");
      const old = new Map((recipe?.ingredients || []).map((i) => [i.subRecipeId || i.inventoryItemId, i]));
      const body = {
        name: get("name"), batchYield: Number(get("yield")), yieldUom: get("yieldUom"), isSubRecipe: checked("sub"), instructionsText: get("method"),
        ingredients: lines.map((l) => ({ [l.isRecipe ? "subRecipeId" : "inventoryItemId"]: l.id, ingredientName: l.name, quantity: l.quantity, uom: l.uom, lossFactorPercent: old.get(l.id)?.lossFactorPercent || 0 })),
      };
      const saved = recipe ? await apiPatch(`/menu/recipes/${encodeURIComponent(recipe.recipeId)}`, body) : await apiPost("/menu/recipes", body);
      const itemId = recipe ? "" : get("item");
      if (itemId) await apiPatch(`/menu/items/${encodeURIComponent(itemId)}`, { primaryRecipeId: saved.recipe.recipeId });
      showToast(itemId ? "Recipe added and linked. Sales will now reduce stock." : "Recipe saved.", "success");
      done?.();
    },
  });
}

async function openRecipeDetail(recipeId) {
  try {
    const { recipe, costing } = await fresh(`/menu/recipes/${encodeURIComponent(recipeId)}`);
    const lines = costing?.costedIngredients || [];
    openModal({
      title: esc(recipe.name), maxWidth: "560px", cancelLabel: "Close",
      body: `<p style="margin:0 0 10px;font-size:13px;">Makes ${recipe.batchYield} ${esc(String(recipe.yieldUom).toLowerCase())}. Cost ${rupees(costing?.totalCostPaisa)} in total, ${rupees(costing?.portionCostPaisa)} each.</p>
        ${table(["Ingredient", "Quantity", "Cost"], lines.map((l) => `<tr>${cells(esc(l.name), `${l.quantity} ${esc(String(l.uom).toLowerCase())}`, l.unitCostPaisa ? rupees(l.totalCostPaisa) : "No purchase cost yet")}</tr>`), "No ingredients.")}
        ${recipe.instructionsText ? `<h4 style="margin:14px 0 4px;">Method</h4><p style="white-space:pre-wrap;font-size:13px;margin:0;">${esc(recipe.instructionsText)}</p>` : ""}`,
    });
  } catch (err) { showToast(err.message, "error"); }
}

function openRecipeIdea(done) {
  openForm({
    title: "Start from an idea", maxWidth: "440px", saveLabel: "Show amounts",
    body: field("What are you making?", input("dish", "", 'placeholder="Iced vanilla latte"'), "Gives typical amounts to start from. You choose your own stock items."),
    save: async ({ get }) => {
      must(get("dish"), "Enter a dish or drink.");
      const { suggestedRecipe } = await apiPost("/menu/recipes/ai-suggest", { itemName: get("dish") });
      closeModal();
      openRecipeForm(null, done, {
        name: get("dish"), batchYield: 1,
        hints: suggestedRecipe.ingredients.map((i) => `${i.ingredientName} ${i.quantity} ${unitKey(i.uom)}`).join(", "),
      });
    },
  });
}

async function openSwapForm(done) {
  let stock;
  try { stock = await loadStock(); } catch (err) { showToast(err.message, "error"); return; }
  const list = [["", "Choose an item"], ...stock.map((i) => [i.itemId, `${i.name} (${i.baseUnit})`])];
  openForm({
    title: "Swap an ingredient in all recipes", maxWidth: "480px", saveLabel: "Swap",
    body: `${field("Replace", select("from", list, ""))}${field("With", select("to", list, ""))}${field("Amount ×", input("ratio", "1", 'type="number" min="0.01" step="any"'), "Use 1 for the same amount.")}`,
    save: async ({ get }) => {
      must(get("from") && get("to"), "Choose both items.");
      must(get("from") !== get("to"), "Choose two different items.");
      const res = await apiPost("/menu/recipes/substitute-ingredient", { fromIngredientId: get("from"), toIngredientId: get("to"), toIngredientName: stock.find((i) => i.itemId === get("to")).name, ratioMultiplier: Number(get("ratio")) || 1 });
      const count = res.totalRecipesUpdated ?? res.data?.totalRecipesUpdated ?? 0;
      showToast(count ? `Changed in ${count} recipe${count === 1 ? "" : "s"}.` : "No recipe uses that ingredient.", count ? "success" : "info");
      done();
    },
  });
}

const WORKBOOK_KEYS = ["menuItemId", "itemCode", "itemName", "recipeId", "recipeName", "ingredientName", "inventoryItemId", "quantity", "uom", "lossFactorPercent", "costPaisa"];
async function exportRecipes() {
  try {
    const res = await fresh("/menu/recipes/export-workbook");
    const rows = res.data?.rows || res.rows || [];
    if (!rows.length) { showToast("There is nothing to download yet.", "info"); return; }
    exportGrid({ headers: WORKBOOK_KEYS, rows: rows.map((r) => WORKBOOK_KEYS.map((k) => r[k] ?? "")), title: "Recipes", filename: `zamorin_recipes_${new Date().toISOString().slice(0, 10)}` });
  } catch (err) { showToast(err.message, "error"); }
}
function importRecipes(done) {
  const picker = document.createElement("input");
  picker.type = "file";
  picker.accept = ".xlsx";
  picker.addEventListener("change", async () => {
    const file = picker.files[0];
    if (!file) return;
    try {
      const { headers, rows } = await readXlsx(file);
      const missing = ["menuItemId", "ingredientName", "quantity"].filter((k) => !headers.includes(k));
      if (missing.length) throw new Error(`The file is missing these columns: ${missing.join(", ")}.`);
      if (!rows.length) throw new Error("The file has no rows.");
      if (!(await askConfirm({ title: "Update recipes", message: `Use ${rows.length} rows from ${file.name}? This replaces the ingredients of those recipes.`, okLabel: "Update" }))) return;
      const res = await apiPost("/menu/recipes/import-workbook", { rows });
      showToast(`${res.updatedCount ?? res.data?.updatedCount ?? 0} recipes updated.`, "success");
      done();
    } catch (err) { showToast(err.message, "error"); }
  });
  picker.click();
}

// ── Options and add-ons ──────────────────────────────────────────────────────
async function renderModifiers(box, actions, reload) {
  const groups = await loadGroups();
  if (isMaster()) addAction(actions, "+ Add option group", () => openGroupForm(null, reload), true);
  box.innerHTML = table(["Group", "Rule", "Choices", ""], groups.map((g) => `<tr>${cells(`<strong>${esc(g.name)}</strong>`, g.isMultiSelect ? `Up to ${g.maxSelections}` : g.isRequired ? "Must choose one" : "Can choose one",
    esc(g.modifiers.map((m) => `${m.name}${m.pricePaisaDelta ? ` (${m.pricePaisaDelta > 0 ? "+" : ""}${rupees(m.pricePaisaDelta)})` : ""}`).join(", ") || "None"), isMaster() ? smallBtn("js-edit", g.modifierGroupId, "Edit") + smallBtn("js-remove", g.modifierGroupId, "Remove") : "")}</tr>`), "No options yet, for example Milk choice or Extras.");
  on(box, ".js-edit", (id) => openGroupForm(groups.find((g) => g.modifierGroupId === id), reload));
  on(box, ".js-remove", async (id) => {
    if (!(await askConfirm({ title: "Remove options", message: "The till will stop offering these choices.", okLabel: "Remove", danger: true }))) return;
    try { await apiPatch(`/menu/modifier-groups/${encodeURIComponent(id)}`, { status: "ARCHIVED" }); showToast("Options removed.", "success"); reload(); } catch (err) { showToast(err.message, "error"); }
  });
}

async function openGroupForm(group, done) {
  let stock;
  try { stock = await loadStock(); } catch (err) { showToast(err.message, "error"); return; }
  let readRows;
  const list = [["", "No stock used"], ...stock.map((i) => [i.itemId, `${i.name} (${i.baseUnit})`])];
  openForm({
    title: group ? `Edit ${group.name}` : "Add option group", saveLabel: "Save",
    body: `
      ${grid(field("Name", input("name", group?.name, 'placeholder="Milk choice" required')), field("The customer", select("rule", [["ONE", "must choose one"], ["OPTIONAL", "can choose one"], ["MANY", "can choose several"]], group?.isMultiSelect ? "MANY" : group && !group.isRequired ? "OPTIONAL" : "ONE")), field("At most", input("max", group?.isMultiSelect ? group.maxSelections : 3, 'type="number" min="1"'), "Only for several choices"))}
      <div><div style="font-size:12.5px;font-weight:600;margin-bottom:4px;">Choices</div><div data-lines></div><div style="color:var(--muted);font-size:11.5px;">Extra stock used is added to the recipe each time this choice is sold.</div></div>`,
    wire: (dialog) => {
      readRows = rowEditor(dialog.querySelector("[data-lines]"), {
        heads: ["Choice", "Extra price (₹)", "Uses stock", "Quantity", "Unit"], addLabel: "Add a choice", rows: group?.modifiers?.length ? group.modifiers : [{}, {}],
        cellsFor: (m) => [cellInput("name", m.name, `placeholder="Oat milk" data-id="${esc(m.modifierId || "")}"`), cellInput("price", (m.pricePaisaDelta || 0) / 100, 'type="number" step="0.01"'), cellSelect("item", list, m.recipeDeltas?.[0]?.inventoryItemId), cellInput("qty", m.recipeDeltas?.[0]?.quantityDelta, 'type="number" step="any"'), cellSelect("uom", [], "")],
        onRow: (tr, m) => {
          const fill = (chosen) => {
            const units = unitsFor(stock.find((i) => i.itemId === val(tr, "item"))?.baseUnit || "pcs");
            tr.querySelector('[data-k="uom"]').innerHTML = options(units.map((u) => [u, u]), units.includes(chosen) ? chosen : units[0]);
          };
          fill(unitKey(m.recipeDeltas?.[0]?.uom));
          tr.querySelector('[data-k="item"]').addEventListener("change", () => fill());
        },
        read: (tr) => {
          const name = val(tr, "name");
          if (!name) return null;
          const itemId = val(tr, "item");
          must(!itemId || Number(val(tr, "qty")), `Enter how much stock "${name}" uses.`);
          return { modifierId: tr.querySelector('[data-k="name"]').dataset.id || undefined, name, pricePaisaDelta: toPaisa(val(tr, "price") || 0), recipeDeltas: itemId ? [{ inventoryItemId: itemId, quantityDelta: Number(val(tr, "qty")), uom: val(tr, "uom").toUpperCase() }] : [] };
        },
      });
    },
    save: async ({ get }) => {
      must(get("name"), "Enter a name.");
      const modifiers = readRows();
      must(modifiers.length, "Add at least one choice.");
      const rule = get("rule");
      const body = { name: get("name"), modifiers, isMultiSelect: rule === "MANY", isRequired: rule === "ONE", minSelections: rule === "ONE" ? 1 : 0, maxSelections: rule === "MANY" ? Math.max(1, parseInt(get("max"), 10) || 1) : 1 };
      if (group) await apiPatch(`/menu/modifier-groups/${encodeURIComponent(group.modifierGroupId)}`, body);
      else await apiPost("/menu/modifier-groups", body);
      showToast(group ? "Options updated." : "Options added. Tick them on the items that offer them.", "success");
      done();
    },
  });
}

// ── Combos ───────────────────────────────────────────────────────────────────
async function renderCombos(box, actions, reload) {
  const { combos = [] } = await fresh("/menu/combos");
  if (isMaster()) addAction(actions, "+ Add combo", () => openComboForm(reload), true);
  box.innerHTML = table(["Combo", "Price", "Choices", ""], combos.map((c) => `<tr>${cells(`<strong>${esc(c.name)}</strong>`, rupees(c.basePricePaisa), c.groups.map((g) => `<div>${esc(g.groupName)}: ${esc(g.choices.map((x) => `${x.choiceName}${x.surchargePaisa ? ` (+${rupees(x.surchargePaisa)})` : ""}`).join(", "))}</div>`).join(""), isMaster() ? smallBtn("js-remove", c.comboId, "Remove") : "")}</tr>`), "No combos yet.");
  on(box, ".js-remove", async (id) => {
    if (!(await askConfirm({ title: "Remove combo", message: "Stop selling this combo? Past bills stay as they are.", okLabel: "Remove", danger: true }))) return;
    try { await apiDelete(`/menu/combos/${encodeURIComponent(id)}`); showToast("Combo removed.", "success"); reload(); } catch (err) { showToast(err.message, "error"); }
  });
}

async function openComboForm(done) {
  let items;
  try { items = (await loadItems()).filter((i) => !i.comboGroups?.length); } catch (err) { showToast(err.message, "error"); return; }
  if (items.length < 2) { showToast("Add at least two menu items first.", "warning"); return; }
  let readRows;
  const list = [["", "Choose an item"], ...items.map((i) => [i.menuItemId, i.name])];
  openForm({
    title: "Add combo", saveLabel: "Add combo",
    body: `${grid(field("Name", input("name", "", 'placeholder="Coffee and croissant" required')), field("Price (₹)", input("price", "", 'type="number" min="0" step="0.01"')))}
      <div><div style="font-size:12.5px;font-weight:600;margin-bottom:4px;">What is in it</div><div data-lines></div><div style="color:var(--muted);font-size:11.5px;">Rows with the same part name are alternatives, and the customer picks one. For example: Drink = Latte, Drink = Tea, Bakery = Croissant.</div></div>`,
    wire: (dialog) => {
      readRows = rowEditor(dialog.querySelector("[data-lines]"), {
        heads: ["Part", "Item", "Extra price (₹)"], addLabel: "Add a row", rows: [{}, {}],
        cellsFor: () => [cellInput("part", "", 'placeholder="Drink"'), cellSelect("item", list, ""), cellInput("extra", 0, 'type="number" min="0" step="0.01"')],
        read: (tr) => {
          const menuItemId = val(tr, "item");
          if (!menuItemId) return null;
          must(val(tr, "part"), "Give every row a part name, such as Drink.");
          return { part: val(tr, "part"), menuItemId, choiceName: items.find((i) => i.menuItemId === menuItemId).name, surchargePaisa: toPaisa(val(tr, "extra") || 0) };
        },
      });
    },
    save: async ({ get }) => {
      must(get("name"), "Enter a name.");
      must(Number(get("price")) > 0, "Enter a price.");
      const parts = new Map();
      readRows().forEach(({ part, ...choice }) => {
        const key = part.toLowerCase();
        if (!parts.has(key)) parts.set(key, { groupName: part, requiredCount: 1, choices: [] });
        parts.get(key).choices.push({ ...choice, isDefault: parts.get(key).choices.length === 0 });
      });
      must(parts.size >= 2, "A combo needs at least two parts.");
      await apiPost("/menu/combos", { name: get("name"), pricingType: "FIXED_PRICE", basePricePaisa: toPaisa(get("price")), groups: [...parts.values()] });
      showToast("Combo added. It is on sale at the till now.", "success");
      done();
    },
  });
}

// ── Packaging ────────────────────────────────────────────────────────────────
async function renderPackaging(box, actions, reload) {
  const [{ packaging = [] }, items] = await Promise.all([fresh("/menu/packaging"), loadItems()]);
  const nameOf = (id) => items.find((i) => i.menuItemId === id)?.name || id;
  const rows = packaging.filter((p) => p.packagingItems.length);
  if (isMaster()) addAction(actions, "+ Set packaging", () => openPackagingForm(null, packaging, items, reload), true);
  box.innerHTML = table(["Item", "When", "Uses", ""], rows.map((p, i) => `<tr>${cells(`<strong>${esc(nameOf(p.menuItemId))}</strong>`, esc(labelOf(SERVICE_MODES, p.serviceMode)), esc(p.packagingItems.map((x) => `${x.itemName} × ${x.quantity}`).join(", ")), isMaster() ? smallBtn("js-edit", i, "Edit") : "")}</tr>`), "No packaging set. Takeaway orders do not take cups or bags out of stock yet.");
  on(box, ".js-edit", (i) => openPackagingForm(rows[i], packaging, items, reload));
}

async function openPackagingForm(current, packaging, items, done) {
  let stock;
  try { stock = await loadStock(); } catch (err) { showToast(err.message, "error"); return; }
  if (!items.length || !stock.length) { showToast("Add menu items and packaging stock first.", "warning"); return; }
  let readRows;
  openForm({
    title: "Set packaging", maxWidth: "580px",
    body: `${grid(field("Menu item", select("item", items.map((i) => [i.menuItemId, i.name]), current?.menuItemId)), field("When sold as", select("mode", SERVICE_MODES, current?.serviceMode || "TAKEAWAY")))}<div><div style="font-size:12.5px;font-weight:600;margin-bottom:4px;">Used for each one sold</div><div data-lines></div></div>`,
    wire: (dialog) => {
      const fill = () => {
        const found = packaging.find((p) => p.menuItemId === dialog.querySelector('[name="item"]').value && p.serviceMode === dialog.querySelector('[name="mode"]').value);
        readRows = stockRowEditor(dialog.querySelector("[data-lines]"), { stock, addLabel: "Add packaging", rows: found?.packagingItems.length ? found.packagingItems.map((x) => ({ ref: `I:${x.inventoryItemId}`, quantity: x.quantity, uom: x.uom })) : [{ quantity: 1 }] });
      };
      fill();
      dialog.querySelectorAll('[name="item"],[name="mode"]').forEach((el) => el.addEventListener("change", fill));
    },
    save: async ({ get }) => {
      await apiPut(`/menu/packaging/${encodeURIComponent(get("item"))}/${get("mode")}`, { packagingItems: readRows().map((l) => ({ inventoryItemId: l.id, itemName: l.name, quantity: l.quantity, uom: l.uom })) });
      showToast("Packaging saved.", "success"); done();
    },
  });
}

// ── Café prices and sold out ─────────────────────────────────────────────────
async function renderPricing(box, actions, reload) {
  if (needCafe(box)) return;
  cafePicker(actions, reload);
  const items = await loadItems(`&cafeId=${encodeURIComponent(activeCafeId)}`);
  box.innerHTML = table(["Item", "Usual price", "Price at this café (₹)"], items.map((i) => `<tr>${cells(`<strong>${esc(i.name)}</strong>`, rupees(i.basePricePaisa), isMaster() ? `<input class="z-input" style="max-width:140px;" type="number" min="0" step="0.01" placeholder="Same as usual" data-price="${esc(i.menuItemId)}" value="${i.localPricePaisaOverride !== null ? i.localPricePaisaOverride / 100 : ""}" aria-label="Price for ${esc(i.name)}">` : rupees(i.currentPricePaisa))}</tr>`), "No items yet.");
  if (!isMaster() || !items.length) return;
  addAction(actions, "Save prices", async () => {
    const changes = [...box.querySelectorAll("[data-price]")].map((el) => ({ id: el.dataset.price, paisa: el.value === "" ? null : toPaisa(el.value) }))
      .filter((c) => c.paisa !== items.find((i) => i.menuItemId === c.id).localPricePaisaOverride);
    if (!changes.length) { showToast("No price was changed.", "info"); return; }
    try {
      for (const change of changes) await apiPost(`/menu/outlets/${encodeURIComponent(activeCafeId)}/offerings/${encodeURIComponent(change.id)}/price`, { localPricePaisaOverride: change.paisa });
      showToast(`${changes.length} price${changes.length === 1 ? "" : "s"} saved for ${labelOf(cafeList(), activeCafeId)}.`, "success");
    } catch (err) { showToast(err.message, "error"); }
    reload();
  }, true);
}

async function renderAvailability(box, actions, reload) {
  if (needCafe(box)) return;
  cafePicker(actions, reload);
  const items = await loadItems(`&cafeId=${encodeURIComponent(activeCafeId)}`);
  const soldOut = items.filter((i) => !i.isAvailable);
  if (canSwitchSoldOut() && soldOut.length) {
    addAction(actions, `Put all ${soldOut.length} back on sale`, async () => {
      for (const item of soldOut) if (!(await setSoldOut(item))) break;
      reload();
    });
  }
  box.innerHTML = table(["Item", "Now", ""], [...soldOut, ...items.filter((i) => i.isAvailable)].map((i) => `<tr>${cells(`<strong>${esc(i.name)}</strong>`, i.isAvailable ? badge("On sale", "z-badge-success") : badge("Sold out", "z-badge-danger"), canSwitchSoldOut() ? `<button type="button" class="z-btn z-btn-sm z-btn-secondary js-toggle" data-id="${esc(i.menuItemId)}">${i.isAvailable ? "Mark sold out" : "Put back on sale"}</button>` : "")}</tr>`), "No items yet.");
  on(box, ".js-toggle", async (id) => { if (await setSoldOut(items.find((i) => i.menuItemId === id))) reload(); });
}

// ── Change notes ─────────────────────────────────────────────────────────────
async function renderPublishing(box, actions, reload) {
  const { changeSets = [] } = await fresh("/menu/change-sets");
  if (isMaster()) addAction(actions, "+ Add note", () => openForm({
    title: "Plan a menu change", maxWidth: "480px", saveLabel: "Add note",
    body: `${field("Title", input("name", "", 'placeholder="Monsoon menu" required'))}${field("Details", `<textarea class="z-input" style="width:100%;" rows="3" name="description"></textarea>`)}`,
    save: async ({ get }) => {
      must(get("name"), "Enter a title.");
      await apiPost("/menu/change-sets", { name: get("name"), description: get("description") });
      showToast("Note added.", "success"); reload();
    },
  }), true);
  box.innerHTML = `<p style="font-size:13px;color:var(--muted);margin:0 0 12px;">Menu, price and sold out changes reach every till as soon as you save them. Nothing needs publishing. Use these notes to plan a change with your team.</p>${table(["Change", "Added", "Status", ""], changeSets.map((c) => `<tr>${cells(`<strong>${esc(c.name)}</strong>${c.description ? `<br><span style="color:var(--muted);">${esc(c.description)}</span>` : ""}`, new Date(c.createdAt).toLocaleDateString("en-IN"), c.status === "PUBLISHED" ? badge("Done", "z-badge-success") : badge("Planned", "z-badge-warning"), isMaster() && c.status !== "PUBLISHED" ? smallBtn("js-done", c.changeSetId, "Mark done") : "")}</tr>`), "No notes yet.")}`;
  on(box, ".js-done", async (id) => {
    try { await apiPost(`/menu/change-sets/${encodeURIComponent(id)}/publish`, {}); showToast("Marked as done.", "success"); reload(); } catch (err) { showToast(err.message, "error"); }
  });
}

// ── Preview, check and sales ─────────────────────────────────────────────────
async function renderPreview(box, actions, reload) {
  if (needCafe(box)) return;
  cafePicker(actions, reload);
  const items = (await loadItems(`&cafeId=${encodeURIComponent(activeCafeId)}`));
  const byCategory = new Map();
  items.forEach((i) => byCategory.set(i.category, [...(byCategory.get(i.category) || []), i]));
  box.innerHTML = [...byCategory].map(([category, list]) => `
    <div class="z-card" style="padding:16px 18px;margin-bottom:12px;"><h3 style="margin:0 0 8px;font-size:15px;">${esc(labelOf(CATEGORIES, category))}</h3>
      ${list.map((i) => `<div style="display:flex;justify-content:space-between;padding:5px 0;font-size:13px;${i.isAvailable ? "" : "opacity:.55;"}"><span>${esc(i.name)}${i.variants.length ? ` <span style="color:var(--muted);">${esc(i.variants.map((v) => `${v.name} ${rupees(v.pricePaisa)}`).join(", "))}</span>` : ""}</span><strong>${i.isAvailable ? rupees(i.currentPricePaisa) : "Sold out"}</strong></div>`).join("")}</div>`).join("") || `<div class="z-card" style="padding:28px;text-align:center;color:var(--muted);">No items yet.</div>`;
}

async function renderIntegrity(box, actions, reload) {
  const audit = await fresh("/menu/integrity");
  addAction(actions, "Check again", reload);
  box.innerHTML = audit.issues.length
    ? table(["Problem", "Importance"], audit.issues.map((i) => `<tr>${cells(esc(i.description), i.severity === "PUBLISH_BLOCKER" ? badge("Fix now", "z-badge-danger") : badge("Worth fixing", "z-badge-warning"))}</tr>`), "")
    : `<div class="z-card" style="padding:28px;text-align:center;">✅ No missing prices, categories, recipes or ingredient links.</div>`;
}

async function renderAnalytics(box, actions) {
  const { salesMix = [] } = await fresh("/menu/analytics");
  const headers = ["Item", "Category", "Sold", "Sales (₹)", "Ingredient cost (₹)", "Margin %"];
  addAction(actions, "Download Excel", () => {
    if (!salesMix.length) { showToast("There are no sales to download yet.", "info"); return; }
    exportGrid({ headers, rows: salesMix.map((m) => [m.name, labelOf(CATEGORIES, m.category), m.unitsSold, m.netSalesPaisa / 100, m.standardCostPaisa === null ? "" : m.standardCostPaisa / 100, m.contributionMarginPercent ?? ""]), title: "Menu sales", filename: `menu_sales_${new Date().toISOString().slice(0, 10)}` });
  });
  box.innerHTML = table(headers, salesMix.map((m) => `<tr>${cells(`<strong>${esc(m.name)}</strong>`, esc(labelOf(CATEGORIES, m.category)), m.unitsSold, rupees(m.netSalesPaisa), m.standardCostPaisa === null ? "No recipe cost" : rupees(m.standardCostPaisa), m.contributionMarginPercent === null ? "-" : `${m.contributionMarginPercent}%`)}</tr>`), "No sales in the last 30 days.");
}
