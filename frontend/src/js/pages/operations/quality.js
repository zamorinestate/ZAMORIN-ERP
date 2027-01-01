// =============================================================================
// PAGE: Quality & Compliance — SCR-021
// Hygiene checks, temperatures, cleaning, pest control, calibration, batches on
// hold, problem reports, corrective actions, batch tracing, audits and licences.
// Every figure on this page is read from saved records.
// =============================================================================
import { exportGrid } from "../../utils/exportFile.js";
import { picker } from "../../utils/pickers.js";
import { apiGet, apiPost } from "../../apiClient.js";
import { showToast, skeleton, openModal, renderCafeContextStrip, openUniversalDocumentModal } from "../../components.js";
import { state } from "../../state.js";
import { ROLES } from "../../navigation.js";
import { navigate } from "../../router.js";

let activeTab = "overview";
let cafes = [];
let templates = [];
let tracedLot = "";

const esc = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
const words = (value) => {
  const text = String(value || "").replace(/_/g, " ").toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
};
const dateText = (value) =>
  value ? new Date(value).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" }) : "—";
const timeText = (value) =>
  value ? new Date(value).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "—";
const istDate = (days = 0) => new Date(Date.now() + 330 * 60000 + days * 86400000).toISOString().slice(0, 10);
const canWrite = () => [ROLES.MASTER, ROLES.CAFE_ADMIN].includes(state.role);
const canVerify = () => [ROLES.MASTER, ROLES.OWNER].includes(state.role);
const cafeName = (id) => cafes.find((cafe) => cafe.cafeId === id)?.name || id || "Company";

const GOOD = ["PASSED", "CLOSED", "RELEASED", "CURRENT", "COMPLETED", "WITHIN_RANGE", "CORRECTED", "PASS", "VALID", "RESOLVED", "AVAILABLE"];
const BAD = ["CRITICAL_FAIL", "CRITICAL", "ON_HOLD", "EXPIRED", "FAILED", "MISSED", "OUT_OF_RANGE", "FAIL", "QUARANTINE", "RECALL_HOLD"];
const LABELS = { FAILED_WITH_ACTION: "Failed, action noted", CRITICAL_FAIL: "Critical fail", REMEDIATION: "Being fixed", VERIFICATION: "Waiting for check", VERIFICATION_REQUIRED: "Done, to be checked", WITHIN_RANGE: "In range", CURRENT: "Valid", QUARANTINE: "On hold" };
const pill = (status) =>
  `<span class="z-badge ${GOOD.includes(status) ? "success" : BAD.includes(status) ? "danger" : "warning"}" style="font-size:11px;white-space:nowrap;">${esc(LABELS[status] || words(status))}</span>`;
const act = (name, id, label, kind = "secondary") =>
  `<button type="button" class="z-btn z-btn-sm z-btn-${kind}" data-row-act="${name}" data-id="${esc(id)}">${label}</button>`;

/** Master sees every café unless one is chosen at the top; a manager only sees their own. */
function scopeQuery(extra = "") {
  const cafeId = state.currentCafeId || (state.role === ROLES.CAFE_ADMIN ? state.user?.primaryCafeId || state.user?.assignedCafeIds?.[0] : "");
  const query = [cafeId && cafeId !== "ALL" ? `cafeId=${encodeURIComponent(cafeId)}` : "", extra].filter(Boolean).join("&");
  return query ? `?${query}` : "";
}

// ── Windows ──────────────────────────────────────────────────────────────────
const cafeField = () => ({
  id: "cafeId",
  label: "Café",
  options: cafes.map((cafe) => [cafe.cafeId, cafe.name]),
  value: state.currentCafeId || state.user?.primaryCafeId || cafes[0]?.cafeId || "",
  required: true,
});

function controlHtml(field) {
  const id = `q-${field.id}`;
  const style = "width:100%;box-sizing:border-box;";
  if (field.picker) return picker(field.picker, { id, required: field.required, optional: field.required ? "" : field.optional || "None", cafeFrom: "#q-cafeId" });
  if (field.options) return `<select class="z-input" id="${id}" style="${style}">${field.options.map(([value, text]) => `<option value="${esc(value)}" ${value === field.value ? "selected" : ""}>${esc(text)}</option>`).join("")}</select>`;
  if (field.rows) return `<textarea class="z-input" id="${id}" rows="${field.rows}" maxlength="2000" placeholder="${esc(field.hint || "")}" style="${style}">${esc(field.value || "")}</textarea>`;
  return `<input class="z-input" id="${id}" type="${field.type || "text"}" value="${esc(field.value ?? "")}" placeholder="${esc(field.hint || "")}" ${field.type === "number" ? 'step="any"' : ""} ${field.max ? `max="${field.max}"` : ""} style="${style}" />`;
}

/** Opens a window with the given fields and saves it. */
function openForm({ title, intro = "", fields, saveLabel = "Save", save, done = "Saved.", wire }) {
  openModal({
    title,
    maxWidth: "560px",
    saveLabel,
    body: `<div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px;">
      ${intro ? `<p style="grid-column:1/-1;margin:0;font-size:13px;color:var(--muted);">${intro}</p>` : ""}
      ${fields.map((field) => `<div style="${field.half ? "" : "grid-column:1/-1;"}"><label for="q-${field.id}" style="display:block;font-weight:700;font-size:12.5px;margin-bottom:4px;">${esc(field.label)}</label>${controlHtml(field)}</div>`).join("")}
    </div>`,
    onSave: async (modal) => {
      const values = {};
      for (const field of fields) {
        values[field.id] = modal.querySelector(`#q-${field.id}`).value.trim();
        if (field.required && !values[field.id]) {
          showToast(`Fill in: ${field.label}.`, "error");
          modal.querySelector(`#q-${field.id}`).focus();
          return false;
        }
      }
      await save(values);
      showToast(done, "success");
      await refresh();
      return true;
    },
  });
  if (wire) setTimeout(wire, 0);
}

function openCheck(template) {
  openModal({
    title: template.title,
    maxWidth: "620px",
    saveLabel: "Save check",
    body: `<div style="display:flex;flex-direction:column;gap:12px;">
      <div><label for="chk-cafe" style="font-weight:700;font-size:12.5px;">Café</label>${controlHtml(cafeField()).replace('id="q-cafeId"', 'id="chk-cafe"')}</div>
      ${template.questions.map((q, index) => `
        <fieldset data-question="${esc(q.id)}" style="border:1px solid var(--line);border-radius:8px;padding:10px 12px;margin:0;">
          <legend style="font-size:13px;font-weight:600;padding:0 4px;color:var(--ink);">${index + 1}. ${esc(q.text)}${q.critical ? ` <span class="z-badge danger" style="font-size:10px;">Critical</span>` : ""}</legend>
          ${q.type === "TEMPERATURE"
            ? `<label style="font-size:13px;display:flex;gap:8px;align-items:center;"><input type="number" step="0.1" class="z-input" data-reading style="width:110px;" aria-label="Temperature" /> °C <span style="color:var(--muted);">Should be ${esc(q.expectedRange || "1.0 - 4.0")}</span></label>`
            : `<div style="display:flex;gap:18px;font-size:13px;"><label><input type="radio" name="chk-${esc(q.id)}" value="yes" /> Yes</label><label><input type="radio" name="chk-${esc(q.id)}" value="no" /> No</label></div>`}
        </fieldset>`).join("")}
      <div><label for="chk-notes" style="font-weight:700;font-size:12.5px;">What was done about any problem</label><textarea id="chk-notes" class="z-input" rows="2" maxlength="2000" style="width:100%;box-sizing:border-box;"></textarea></div>
    </div>`,
    onSave: async (modal) => {
      const items = [];
      let critical = false;
      for (const q of template.questions) {
        const box = modal.querySelector(`[data-question="${q.id}"]`);
        let isPassed;
        let notes = "";
        if (q.type === "TEMPERATURE") {
          const value = box.querySelector("[data-reading]").value;
          if (value === "") return ask(box);
          const [low, high] = (String(q.expectedRange || "1.0 - 4.0").match(/-?\d+(\.\d+)?/g) || [1, 4]).map(Number);
          isPassed = Number(value) >= low && Number(value) <= high;
          notes = `Reading: ${value}°C`;
        } else {
          const answer = box.querySelector("input:checked");
          if (!answer) return ask(box);
          isPassed = answer.value === "yes";
        }
        if (!isPassed && q.critical) critical = true;
        items.push({ itemName: q.text, isPassed, notes });
      }
      const failed = items.filter((item) => !item.isPassed).length;
      const notes = modal.querySelector("#chk-notes").value.trim();
      if (failed && !notes) {
        showToast("Write what was done about the problem.", "error");
        return false;
      }
      await apiPost("/quality/checklists", {
        cafeId: modal.querySelector("#chk-cafe").value,
        title: template.title,
        frequency: template.frequency,
        templateId: template.templateId,
        templateVersion: template.version,
        items,
        overallResult: critical ? "CRITICAL_FAIL" : failed ? "FAILED_WITH_ACTION" : "PASSED",
        actionRequired: notes,
      });
      showToast(critical ? "Check saved. A problem report was opened for the critical failure." : "Check saved.", critical ? "warning" : "success");
      await refresh();
      return true;
    },
  });
  function ask(box) {
    box.scrollIntoView({ block: "center" });
    showToast("Answer every question first.", "error");
    return false;
  }
}

const REASONS = [["INSPECTION_PENDING", "Waiting for inspection"], ["TEMPERATURE_DEVIATION", "Wrong temperature"], ["FAILED_INSPECTION", "Failed inspection"], ["CONTAMINATION_RISK", "May be contaminated"], ["EXPIRED_OR_EXPIRY_NEAR", "Expired or close to it"], ["SUPPLIER_NONCONFORMANCE", "Supplier quality problem"], ["ALLERGEN_CROSS_CONTACT", "Allergen contact"], ["FOREIGN_MATERIAL", "Foreign object"], ["OTHER", "Other"]];
const RANGES = { CHILLER: ["REFRIGERATOR", 1, 4], FREEZER: ["FREEZER", -22, -18], HOT: ["HOT_HOLDING", 60, 90] };

async function openHoldForm() {
  let lots = [];
  const fill = async () => {
    const cafeId = document.querySelector("#q-cafeId")?.value;
    const select = document.querySelector("#q-lotNumber");
    if (!select) return;
    try {
      const [lotRes, itemRes] = await Promise.all([apiGet(`/inventory/lots?cafeId=${encodeURIComponent(cafeId)}`), apiGet("/inventory/items")]);
      const names = new Map((itemRes?.items || []).map((item) => [item.itemId, item.name]));
      lots = (lotRes?.lots || []).filter((lot) => lot.quantityBase > 0 && ["AVAILABLE", "NEAR_EXPIRY", "EXPIRED"].includes(lot.status));
      select.innerHTML = lots.length
        ? `<option value="">Choose a batch</option>${lots.map((lot) => `<option value="${esc(lot.lotId)}">${esc(names.get(lot.itemId) || lot.itemId)}: ${Number(lot.quantityBase.toFixed(3))} ${esc(lot.unit || "")}, expires ${esc(lot.expiryDate)}</option>`).join("")}`
        : `<option value="">No stock batches at this café</option>`;
    } catch {
      select.innerHTML = `<option value="">Batches could not be loaded</option>`;
    }
  };
  openForm({
    title: "Put a batch on hold",
    intro: "The batch cannot be used or sold until someone decides what to do with it.",
    fields: [
      cafeField(),
      { id: "lotNumber", label: "Batch", options: [["", "Loading…"]], required: true },
      { id: "reason", label: "Reason", options: REASONS },
      { id: "description", label: "Details", rows: 2, required: true },
    ],
    saveLabel: "Put on hold",
    done: "Batch is on hold. It will not be used.",
    save: (values) => apiPost("/quality/holds", values),
    wire: () => {
      fill();
      document.querySelector("#q-cafeId")?.addEventListener("change", fill);
    },
  });
}

const openTemperatureForm = () =>
  openForm({
    title: "Record a temperature",
    fields: [
      cafeField(),
      { id: "kind", label: "Kind of unit", options: [["CHILLER", "Chiller (1 to 4°C)"], ["FREEZER", "Freezer (-22 to -18°C)"], ["HOT", "Hot holding (60 to 90°C)"]], half: true },
      { id: "name", label: "Which unit", hint: "Bar chiller", required: true, half: true },
      { id: "reading", label: "Temperature (°C)", type: "number", required: true, half: true },
      { id: "notes", label: "Note", half: true },
    ],
    done: "Temperature recorded.",
    save: async (values) => {
      const [point, low, high] = RANGES[values.kind];
      await apiPost("/quality/temperatures", {
        cafeId: values.cafeId, monitoringPoint: point, monitoringPointName: values.name, equipmentName: values.name,
        readingCelsius: Number(values.reading), minimumAllowedCelsius: low, maximumAllowedCelsius: high, remarks: values.notes,
      });
      if (Number(values.reading) < low || Number(values.reading) > high) showToast("This is out of range. Record what you do about it.", "warning");
    },
  });

const openNcrForm = () =>
  openForm({
    title: "Report a problem",
    fields: [
      cafeField(),
      { id: "title", label: "What is wrong", required: true },
      { id: "source", label: "Found by", options: [["MANUAL_OBSERVATION", "Someone noticed it"], ["SUPPLIER_QUALITY", "Delivery or supplier"], ["CUSTOMER_COMPLAINT", "Customer complaint"], ["TEMPERATURE_MONITORING", "Temperature check"], ["HYGIENE_FAILURE", "Hygiene check"], ["INTERNAL_AUDIT", "Audit"]], half: true },
      { id: "severity", label: "How serious", options: [["LOW", "Low"], ["MEDIUM", "Medium"], ["MAJOR", "Major"], ["CRITICAL", "Critical"]], value: "MEDIUM", half: true },
      { id: "description", label: "Details", rows: 3 },
      { id: "immediateAction", label: "What was done straight away", rows: 2 },
    ],
    done: "Problem reported.",
    save: (values) => apiPost("/quality/ncrs", values),
  });

const openCapaForm = (ncr = null) =>
  openForm({
    title: "Plan a corrective action",
    intro: ncr ? `For ${esc(ncr.ncrId)}: ${esc(ncr.title)}` : "",
    fields: [
      ncr ? { ...cafeField(), value: ncr.cafeId, options: [[ncr.cafeId, cafeName(ncr.cafeId)]] } : cafeField(),
      { id: "title", label: "What will be fixed", required: true, value: ncr?.title || "" },
      { id: "rootCauseAnalysis", label: "Why it happened", rows: 2, required: true },
      { id: "actionPlan", label: "What will be done", rows: 2, required: true },
      { id: "preventiveActionPlan", label: "How to stop it happening again", rows: 2 },
      { id: "assignedOwnerUserId", label: "Who is in charge", picker: "staff", optional: "Me", half: true },
      { id: "targetDate", label: "Finish by", type: "date", value: istDate(14), required: true, half: true },
    ],
    done: "Corrective action saved.",
    save: (values) => apiPost("/quality/capas", { ...values, ncrId: ncr?.ncrId }),
  });

const LICENCES = [["FSSAI_REGISTRATION", "FSSAI registration"], ["FSSAI_STATE_LICENCE", "FSSAI state licence"], ["FSSAI_CENTRAL_LICENCE", "FSSAI central licence"], ["LOCAL_TRADE_HEALTH", "Trade or health licence"], ["SHOPS_AND_ESTABLISHMENTS", "Shops and establishments"], ["FIRE_SAFETY_NOC", "Fire safety NOC"], ["GST_REGISTRATION", "GST registration"], ["MUNICIPAL_SIGNAGE", "Signboard permit"], ["POLLUTION_CONTROL", "Pollution control"], ["OTHER_BUSINESS_PERMIT", "Other permit"]];

// ── Lists ────────────────────────────────────────────────────────────────────
const SECTIONS = {
  "my-checks": {
    icon: "📝", title: "Checks", sub: "Opening, closing and delivery hygiene checks", label: "Checks still to do today", kpi: "checksDueToday",
    url: "/quality/checklists", key: "checklists", empty: "No checks saved yet.",
    top: () => `<div class="z-card" style="padding:16px;"><h3 style="font-size:14px;margin:0 0 10px;">Start a check</h3><div style="display:grid;gap:8px;">${templates.map((t) => `<div style="display:flex;justify-content:space-between;align-items:center;gap:12px;padding:10px 12px;border:1px solid var(--line);border-radius:8px;"><div><strong style="font-size:13.5px;">${esc(t.title)}</strong><div style="font-size:12px;color:var(--muted);">${esc(words(t.frequency))}, ${t.questions.length} questions${t.targetTime ? `, by ${esc(t.targetTime)}` : ""}</div></div>${canWrite() ? `<button type="button" class="z-btn z-btn-sm z-btn-primary" data-template="${esc(t.templateId)}">Start</button>` : ""}</div>`).join("")}</div></div>`,
    heads: ["Date", "Check", "Café", "Checked by", "Result", "Action taken"],
    row: (r) => [dateText(r.inspectionDate), esc(r.title), esc(cafeName(r.cafeId)), esc(r.inspectedByUserId), pill(r.overallResult), esc(r.actionRequired || "—")],
  },
  "prp-fsms": {
    icon: "🛡️", title: "Cleaning, Pest Control & Calibration", sub: "Cleaning jobs, pest control visits and thermometer checks", label: "Open cleaning jobs", kpi: "openCleaningTasks",
    url: "/quality/cleaning-tasks", key: "tasks", empty: "No cleaning jobs planned yet.",
    heads: ["Due", "Area", "What to do", "Café", "Status", ""],
    row: (r) => [timeText(r.dueDateTime), esc(r.areaOrEquipment), esc(r.procedure), esc(cafeName(r.cafeId)), pill(r.status), canWrite() && r.status !== "COMPLETED" ? act("clean-done", r.taskId, r.status === "VERIFICATION_REQUIRED" ? "Checked" : "Mark done") : ""],
    actions: [["new-cleaning", "+ Cleaning job", "primary"], ["new-pest", "+ Pest control visit"], ["new-calibration", "+ Calibration"]],
  },
  temperatures: {
    icon: "🌡️", title: "Temperatures", sub: "Chiller, freezer and hot holding readings", label: "Out of range, no action yet", kpi: "openExcursions",
    url: "/quality/temperatures", key: "temperatures", empty: "No temperatures recorded yet.",
    heads: ["Time", "Unit", "Café", "Reading", "Allowed", "Status", ""],
    row: (r) => [timeText(r.recordedAt), esc(r.equipmentName || r.monitoringPointName), esc(cafeName(r.cafeId)), `<strong>${r.readingCelsius}°C</strong>`, `${r.minimumAllowedCelsius} to ${r.maximumAllowedCelsius}°C`, pill(r.status) + (r.correctiveAction ? `<div style="font-size:12px;color:var(--muted);">${esc(r.correctiveAction)}</div>` : ""), canWrite() && r.status === "OUT_OF_RANGE" ? act("fix-temp", r.logId, "Record action") : ""],
    actions: [["new-temp", "+ Record temperature", "primary"]],
  },
  holds: {
    icon: "🔒", title: "Batches on Hold", sub: "Stock that must not be used until someone decides", label: "Batches on hold", kpi: "activeHoldsCount",
    url: "/quality/holds", key: "holds", empty: "No batch is on hold.",
    heads: ["Since", "Item", "Batch", "Café", "Quantity", "Reason", "Status", ""],
    row: (r) => [dateText(r.placedAt), esc(r.itemName), esc(r.lotNumber), esc(cafeName(r.cafeId)), `${Number(Number(r.quantityHeld).toFixed(3))} ${esc(String(r.unit || "").toLowerCase())}`, esc(words(r.reason)) + (r.description ? `<div style="font-size:12px;color:var(--muted);">${esc(r.description)}</div>` : ""), pill(r.status), r.status === "ON_HOLD" && (canWrite() || canVerify()) ? act("decide-hold", r.holdId, "Decide") : esc(r.dispositionNotes || "")],
    actions: [["new-hold", "+ Put a batch on hold", "danger"]],
  },
  ncrs: {
    icon: "⚠️", title: "Problem Reports (NCR)", sub: "Food safety problems, rejected goods and supplier issues", label: "Open problem reports", kpi: "openNcrs",
    url: "/quality/ncrs", key: "ncrs", empty: "No problems reported.",
    heads: ["Number", "Problem", "Café", "How serious", "Status", ""],
    row: (r) => [`${esc(r.ncrId)}<div style="font-size:12px;color:var(--muted);">${dateText(r.reportedAt)}</div>`, `<strong>${esc(r.title)}</strong><div style="font-size:12px;color:var(--muted);">${esc(r.resolutionNotes || r.description)}</div>`, esc(cafeName(r.cafeId)), pill(r.severity), pill(r.status), canWrite() && !["CLOSED", "REJECTED"].includes(r.status) ? `<div style="display:flex;gap:6px;flex-wrap:wrap;">${r.capaId ? "" : act("plan-capa", r.ncrId, "Plan action")}${act("close-ncr", r.ncrId, "Close")}</div>` : ""],
    actions: [["new-ncr", "+ Report a problem", "primary"]],
  },
  capas: {
    icon: "🔄", title: "Corrective Actions (CAPA)", sub: "Why a problem happened and what is being done", label: "Open corrective actions", kpi: "openCapasCount",
    url: "/quality/capas", key: "capas", empty: "No corrective actions yet.",
    heads: ["Number", "Action", "Café", "In charge", "Finish by", "Status", ""],
    row: (r) => [esc(r.capaId), `<strong>${esc(r.title)}</strong><div style="font-size:12px;color:var(--muted);">${esc(r.actionTakenNotes || r.correctiveActionPlan)}</div>`, esc(cafeName(r.cafeId)), esc(r.assignedOwnerUserId), dateText(r.dueDate), pill(r.status), r.status === "CLOSED" ? "" : r.status === "VERIFICATION" ? (canVerify() ? act("verify-capa", r.capaId, "Check result", "primary") : "") : canWrite() ? act("done-capa", r.capaId, "Work is done") : ""],
    actions: [["new-capa", "+ Plan an action", "primary"]],
  },
  incidents: {
    icon: "🤢", title: "Food Safety Complaints", sub: "Illness, allergy or foreign object reports from guests",
    url: "/quality/incidents", key: "incidents", empty: "No complaints recorded.",
    heads: ["Number", "What happened", "Café", "Customer", "How serious", "Status", ""],
    row: (r) => [`${esc(r.incidentId)}<div style="font-size:12px;color:var(--muted);">${dateText(r.reportedAt)}</div>`, `<strong>${esc(words(r.incidentType))}</strong><div style="font-size:12px;color:var(--muted);">${esc(r.description)}</div>`, esc(cafeName(r.cafeId)), esc(r.customerName || "—"), pill(r.severity), pill(r.status), canWrite() && !["RESOLVED", "CLOSED"].includes(r.status) ? act("resolve-incident", r.incidentId, "Resolve") : ""],
    actions: [["new-incident", "+ Record a complaint", "primary"]],
  },
  traceability: { icon: "🔍", title: "Trace a Batch", sub: "Where a batch came from and which bills used it" },
  audits: {
    icon: "📋", title: "Audits & Inspections", sub: "Internal audits, outside auditors and FSSAI inspections",
    url: "/quality/audits", key: "audits", empty: "No audits recorded yet.",
    heads: ["Date", "Audit", "Café", "Auditor", "Score", "Findings"],
    row: (r) => [dateText(r.auditDate), `<strong>${esc(r.title)}</strong><div style="font-size:12px;color:var(--muted);">${esc(words(r.auditType))}</div>`, esc(cafeName(r.cafeId)), esc(r.leadAuditor), r.scorePercentage === null ? "—" : `${r.scorePercentage}%`, r.findingsCount ? esc(r.findings).replace(/\n/g, "<br>") : "None"],
    actions: [["new-audit", "+ Record an audit", "primary"], ["upload-audit", "Upload report"]],
  },
  compliance: {
    icon: "📜", title: "Licences & Due Dates", sub: "FSSAI, trade and fire licences, pest control and calibration dates", label: "Need attention", kpi: "complianceDueSoon",
    url: "/quality/compliance", key: "compliance", empty: "No licences recorded yet. Add the FSSAI licence first.",
    heads: ["Requirement", "Issued by", "Number", "Café", "Valid until", "Status"],
    row: (r) => [`<strong>${esc(r.category === "STATUTORY_LICENCE" ? r.requirement.replace(/\w+/g, (w) => (["FSSAI", "GST", "NOC"].includes(w) ? w : w.toLowerCase())) : r.requirement)}</strong>`, esc(r.authority || "—"), esc(r.licenceNumber || "—"), esc(cafeName(r.cafeId)), r.validUntil ? `${dateText(r.validUntil)}<div style="font-size:12px;color:var(--muted);">${r.daysRemaining < 0 ? `${-r.daysRemaining} days late` : `${r.daysRemaining} days left`}</div>` : "No expiry", pill(r.status)],
    actions: [["new-licence", "+ Add a licence", "primary"], ["upload-licence", "Upload document"]],
  },
  history: {
    icon: "📈", title: "Check History", sub: "Every saved check, ready to download",
    url: "/quality/checklists", query: "limit=100", key: "checklists", empty: "No checks saved yet.",
    heads: ["Number", "Date", "Check", "Café", "Checked by", "Result", "Action taken"],
    row: (r) => [esc(r.checklistId), dateText(r.inspectionDate), esc(r.title), esc(cafeName(r.cafeId)), esc(r.inspectedByUserId), pill(r.overallResult), esc(r.actionRequired || "—")],
    actions: [["export", "Download"], ["print", "Print"]],
  },
};

const tableHtml = (section, rows) =>
  rows.length
    ? `<div class="z-card" style="padding:8px 4px;overflow-x:auto;"><table class="z-data-table" style="width:100%;font-size:13px;"><thead><tr>${section.heads.map((head) => `<th>${head}</th>`).join("")}</tr></thead><tbody>${rows.map((row) => `<tr>${section.row(row).map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`
    : `<div class="z-card" style="padding:36px 20px;text-align:center;color:var(--muted);font-size:13.5px;">${section.empty}</div>`;

const PEST = {
  heads: ["Visit", "Company", "What was done", "Café", "Next visit"], empty: "No pest control visits recorded yet.",
  row: (r) => [dateText(r.serviceDate), esc(r.serviceProvider), esc(r.treatmentAction), esc(cafeName(r.cafeId)), dateText(r.nextDueDate)],
};
const CALIBRATION = {
  heads: ["Date", "Instrument", "Done by", "Café", "Result", "Next due"], empty: "No calibrations recorded yet.",
  row: (r) => [dateText(r.calibrationDate), esc(r.assetName), esc(r.performedBy), esc(cafeName(r.cafeId)), pill(r.result), dateText(r.nextDueDate)],
};

// ── Page ─────────────────────────────────────────────────────────────────────
export function setQualityActiveTab(tab) {
  const wanted = (tab || "overview").toLowerCase().replace(/_/g, "-");
  const alias = { ncr: "ncrs", capa: "capas", temperature: "temperatures", inspection: "my-checks", inspections: "my-checks" };
  activeTab = alias[wanted] || wanted;
  if (activeTab !== "overview" && !SECTIONS[activeTab]) activeTab = "overview";
}

export function renderQuality(subroute) {
  if (subroute !== undefined) setQualityActiveTab(subroute);
  if (activeTab !== "overview") {
    const section = SECTIONS[activeTab];
    return `
      <div class="page-enter" style="display:flex;flex-direction:column;gap:16px;padding-bottom:60px;">
        <div class="z-card" style="padding:14px 18px;display:flex;justify-content:space-between;align-items:flex-start;flex-wrap:wrap;gap:12px;">
          <div>
            <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px;font-size:12.5px;color:var(--muted);">
              <button id="quality-back-to-hub-btn" data-back-to-hub="true" data-quality-back-to-hub="true" class="btn-back-nav" type="button"><span class="back-icon">←</span><span>Quality</span></button>
              <span>/</span><span style="color:var(--ink);font-weight:600;">${esc(section.title)}</span>
            </div>
            <h1 style="font-size:22px;font-weight:800;color:var(--ink);margin:0;">${section.icon} ${esc(section.title)}</h1>
            <p style="font-size:12.5px;color:var(--muted);margin:4px 0 0;">${esc(section.sub)}</p>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">${(section.actions || [])
            .filter(([name]) => canWrite() || ["export", "print"].includes(name))
            .map(([name, label, kind]) => `<button type="button" class="z-btn z-btn-sm z-btn-${kind || "secondary"}" data-page-act="${name}">${label}</button>`).join("")}</div>
        </div>
        <div id="quality-tab-content" style="min-height:320px;">${skeleton("320px")}</div>
      </div>`;
  }
  return `
    <div class="page-enter" style="padding-bottom:60px;display:flex;flex-direction:column;gap:20px;">
      <div class="page-header" style="display:flex;justify-content:space-between;align-items:flex-start;flex-wrap:wrap;gap:16px;">
        <div>
          <h1 class="page-title" style="font-size:26px;font-weight:700;color:var(--ink);margin:0;">Quality &amp; Compliance</h1>
          <p class="page-subtitle" style="font-size:14px;color:var(--muted);margin:4px 0 0;">Hygiene checks, temperatures, batches on hold, problems, audits and licences</p>
        </div>
        <div style="display:flex;gap:10px;">
          <button class="z-btn z-btn-secondary" id="sync-quality-btn" type="button">Refresh</button>
          ${canVerify() ? `<button class="z-btn z-btn-secondary" id="view-quality-health-btn" type="button">What needs fixing</button>` : ""}
        </div>
      </div>
      ${renderCafeContextStrip()}
      <div id="quality-tab-content" style="min-height:320px;">${skeleton("320px")}</div>
    </div>`;
}

export async function wireQuality(root, subroute) {
  if (subroute !== undefined) setQualityActiveTab(subroute);
  root.querySelector("#quality-back-to-hub-btn")?.addEventListener("click", () => navigate("quality"));
  root.querySelector("#sync-quality-btn")?.addEventListener("click", refresh);
  root.querySelector("#view-quality-health-btn")?.addEventListener("click", openHealth);
  root.querySelectorAll("[data-page-act]").forEach((btn) => btn.addEventListener("click", () => pageAction(btn.dataset.pageAct)));
  await refresh();
}

async function refresh() {
  const box = document.querySelector("#quality-tab-content");
  if (!box) return;
  try {
    if (!cafes.length) cafes = (await apiGet("/cafes"))?.data?.cafes || [];
    if (activeTab === "overview") return await showOverview(box);
    if (activeTab === "traceability") return showTrace(box);
    if (activeTab === "my-checks" && !templates.length) templates = (await apiGet("/quality/templates"))?.data?.templates || [];
    await showList(box, SECTIONS[activeTab]);
  } catch (error) {
    box.innerHTML = `<div class="z-card" style="padding:36px 20px;text-align:center;"><p style="margin:0 0 12px;">${esc(error?.userMessage || "This page could not be loaded.")}</p><button type="button" class="z-btn z-btn-secondary" data-retry>Try again</button></div>`;
    box.querySelector("[data-retry]").addEventListener("click", refresh);
  }
}

let rows = [];
async function showList(box, section) {
  const res = await apiGet(section.url + scopeQuery(section.query));
  rows = res?.data?.[section.key] || [];
  let html = `${section.top?.() || ""}${tableHtml(section, rows)}`;
  if (activeTab === "prp-fsms") {
    const [pest, calibrations] = await Promise.all([apiGet(`/quality/pest-control${scopeQuery()}`), apiGet(`/quality/calibrations${scopeQuery()}`)]);
    const head = (text) => `<h3 style="font-size:15px;margin:6px 0 0;color:var(--ink);">${text}</h3>`;
    html = `${head("Cleaning")}${html}${head("Pest control")}${tableHtml(PEST, pest?.data?.pestControlRecords || [])}${head("Calibration")}${tableHtml(CALIBRATION, calibrations?.data?.calibrations || [])}`;
  }
  box.innerHTML = `<div style="display:flex;flex-direction:column;gap:14px;">${html}</div>`;
  box.querySelectorAll("[data-template]").forEach((btn) => btn.addEventListener("click", () => openCheck(templates.find((t) => t.templateId === btn.dataset.template))));
  box.querySelectorAll("[data-row-act]").forEach((btn) => btn.addEventListener("click", () => rowAction(btn.dataset.rowAct, btn.dataset.id)));
}

async function showOverview(box) {
  const data = (await apiGet(`/quality/overview${scopeQuery()}`))?.data || {};
  const kpis = data.kpis || {};
  const tile = (label, value, alarm) =>
    `<div class="z-card" style="padding:14px 16px;"><div style="font-size:12px;font-weight:600;color:var(--muted);">${label}</div><div style="font-size:24px;font-weight:800;margin-top:4px;color:${alarm && value ? "var(--danger)" : "var(--ink)"};">${value ?? 0}</div></div>`;
  box.innerHTML = `<div style="display:flex;flex-direction:column;gap:20px;">
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px;">
      ${tile("Checks still to do today", kpis.checksDueToday)}${tile("Late jobs and actions", kpis.overdueActions, true)}${tile("Open problem reports", kpis.openNcrs, true)}${tile("Licences and services due", kpis.complianceDueSoon, true)}
    </div>
    ${data.actionCentreItems?.length ? `<div class="z-card" style="padding:16px 18px;"><h3 style="font-size:15px;margin:0 0 6px;color:var(--ink);">Needs attention</h3>${data.actionCentreItems.map((item) => `<div style="display:flex;justify-content:space-between;align-items:center;gap:12px;padding:10px 0;border-top:1px solid var(--line);font-size:13.5px;"><div><strong>${esc(item.title)}</strong><div style="color:var(--muted);">${esc(item.description)}</div></div><button type="button" class="z-btn z-btn-sm z-btn-secondary" data-go="${item.deepTab}">Open</button></div>`).join("")}</div>` : ""}
    <div class="module-tile-grid">${Object.entries(SECTIONS).map(([id, section]) => {
      const count = section.kpi ? kpis[section.kpi] : 0;
      return `<button class="module-hub-tile" data-quality-hub-tile="${id}" type="button"><div class="module-tile-icon-box">${section.icon}</div><div class="module-tile-content"><div class="module-tile-title-row"><span class="module-tile-title">${esc(section.title)}</span>${count ? `<span class="module-tile-badge warning" title="${esc(section.label)}">${count}</span>` : ""}</div><div class="module-tile-sub" style="text-align:left;">${esc(section.sub)}</div></div></button>`;
    }).join("")}</div>
    <div><h3 style="font-size:15px;margin:0 0 10px;color:var(--ink);">Latest checks</h3>${tableHtml(SECTIONS["my-checks"], (data.recentChecklists || []).slice(0, 5))}</div>
  </div>`;
  box.querySelectorAll("[data-quality-hub-tile]").forEach((btn) => btn.addEventListener("click", () => navigate(`quality/${btn.dataset.qualityHubTile}`)));
  box.querySelectorAll("[data-go]").forEach((btn) => btn.addEventListener("click", () => navigate(`quality/${btn.dataset.go}`)));
}

function showTrace(box) {
  box.innerHTML = `<div class="z-card" style="padding:16px 18px;"><form data-trace style="display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end;"><div style="flex:1 1 260px;"><label for="trace-lot" style="display:block;font-weight:700;font-size:12.5px;margin-bottom:4px;">Batch number, ours or the supplier's</label><input id="trace-lot" class="z-input" value="${esc(tracedLot)}" style="width:100%;box-sizing:border-box;" /></div><button type="submit" class="z-btn z-btn-primary">Trace</button></form><p style="font-size:12.5px;color:var(--muted);margin:8px 0 0;">Batch numbers are under Inventory, Lots and expiry.</p></div><div data-result style="margin-top:14px;"></div>`;
  const result = box.querySelector("[data-result]");
  const search = async () => {
    tracedLot = box.querySelector("#trace-lot").value.trim();
    if (!tracedLot) return;
    result.innerHTML = skeleton("200px");
    try {
      const trace = (await apiGet(`/quality/traceability${scopeQuery(`lotNumber=${encodeURIComponent(tracedLot)}`)}`))?.data?.trace;
      result.innerHTML = trace?.found ? traceHtml(trace) : `<div class="z-card" style="padding:30px;text-align:center;color:var(--muted);">No batch has that number.</div>`;
    } catch (error) {
      result.innerHTML = `<div class="z-card" style="padding:30px;text-align:center;">${esc(error?.userMessage || "The batch could not be traced.")}</div>`;
    }
  };
  box.querySelector("[data-trace]").addEventListener("submit", (event) => {
    event.preventDefault();
    search();
  });
  if (tracedLot) search();
}

function traceHtml(trace) {
  const unit = esc(trace.unit || "");
  const line = (label, value) => `<div style="display:flex;justify-content:space-between;gap:12px;padding:7px 0;border-bottom:1px solid var(--line);font-size:13.5px;"><span style="color:var(--muted);">${label}</span><strong>${value}</strong></div>`;
  const back = trace.backwardTrace;
  const ahead = trace.forwardTrace;
  return `<h2 style="font-size:17px;margin:0 0 12px;">${esc(trace.itemName)}</h2>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:14px;">
      <div class="z-card" style="padding:16px;"><h3 style="font-size:14px;margin:0 0 6px;">Where it came from</h3>${line("Supplier", esc(back.supplier || "Not recorded"))}${line("Supplier's batch", esc(back.supplierLot || "Not recorded"))}${line("Purchase order", esc(back.purchaseOrder || "Not recorded"))}${line("Received", `${dateText(back.receiptDate)}, ${back.batchQuantityReceived} ${unit}`)}</div>
      <div class="z-card" style="padding:16px;"><h3 style="font-size:14px;margin:0 0 6px;">Where it went</h3>${line("Status", pill(ahead.inventoryStatus))}${line("Left in stock", `${ahead.remainingQuantity} ${unit}`)}${line("On hold", `${ahead.heldQuantity} ${unit}`)}${line("Used or removed", `${ahead.usedQuantity} ${unit}`)}${line("Bills that used it", ahead.billCount)}</div>
    </div>
    <div style="margin-top:14px;">${tableHtml({ heads: ["Batch", "Café", "Place", "Left", "Expires", "Status"], row: (r) => [esc(r.lotId), esc(cafeName(r.cafeId)), esc(r.storageLocation), `${r.quantity} ${unit}`, dateText(r.expiryDate), pill(r.status)] }, trace.lots)}</div>
    ${ahead.bills.length ? `<div style="margin-top:14px;">${tableHtml({ heads: ["Bill", "Café", "Time"], row: (r) => [esc(r.invoiceNumber || r.billId), esc(cafeName(r.cafeId)), timeText(r.createdAt)] }, ahead.bills)}</div>` : ""}`;
}

async function openHealth() {
  const data = (await apiGet(`/quality/integrity${scopeQuery()}`).catch(() => null))?.data;
  if (!data) return showToast("The list could not be loaded.", "error");
  openModal({
    title: "What needs fixing",
    maxWidth: "560px",
    showSave: false,
    cancelLabel: "Close",
    body: data.checks.map((check) => `<div style="display:flex;justify-content:space-between;gap:12px;align-items:center;padding:10px 0;border-bottom:1px solid var(--line);font-size:13.5px;"><div><strong>${esc(check.rule)}</strong><div style="color:var(--muted);">${esc(check.description)}</div></div>${check.status === "PASS" ? `<span class="z-badge success">Fine</span>` : `<span class="z-badge danger">Fix</span>`}</div>`).join(""),
  });
}

function pageAction(name) {
  const forms = {
    "new-temp": openTemperatureForm,
    "new-hold": openHoldForm,
    "new-ncr": openNcrForm,
    "new-capa": () => openCapaForm(),
    "new-cleaning": () =>
      openForm({
        title: "Plan a cleaning job",
        fields: [cafeField(), { id: "areaOrEquipment", label: "Area or machine", required: true, hint: "Coffee grinder" }, { id: "procedure", label: "What to do", rows: 2, required: true }, { id: "dueDateTime", label: "Due", type: "datetime-local", value: `${istDate()}T22:00`, required: true, half: true }, { id: "assignedUserId", label: "Who does it", picker: "staff", optional: "Anyone", half: true }],
        save: (values) => apiPost("/quality/cleaning-tasks", { ...values, assignedUserId: values.assignedUserId || null, dueDateTime: `${values.dueDateTime}:00+05:30`, frequency: "CUSTOM" }),
        done: "Cleaning job planned.",
      }),
    "new-pest": () =>
      openForm({
        title: "Record a pest control visit",
        fields: [cafeField(), { id: "serviceProvider", label: "Company", required: true }, { id: "treatmentAction", label: "What was done", rows: 2, required: true }, { id: "findings", label: "What they found", rows: 2, required: true }, { id: "serviceDate", label: "Visit date", type: "date", value: istDate(), max: istDate(), required: true, half: true }, { id: "nextDueDate", label: "Next visit", type: "date", value: istDate(30), required: true, half: true }, { id: "certificateNumber", label: "Certificate number" }],
        save: (values) => apiPost("/quality/pest-control", values),
        done: "Visit recorded.",
      }),
    "new-calibration": () =>
      openForm({
        title: "Record a calibration",
        fields: [cafeField(), { id: "assetName", label: "Thermometer or scale", required: true, half: true }, { id: "performedBy", label: "Done by", required: true, half: true }, { id: "calibrationDate", label: "Date", type: "date", value: istDate(), max: istDate(), required: true, half: true }, { id: "nextDueDate", label: "Next due", type: "date", value: istDate(365), required: true, half: true }, { id: "result", label: "Result", options: [["PASS", "Correct"], ["ADJUSTED", "Adjusted, now correct"], ["FAIL", "Failed"]], half: true }, { id: "certificateNumber", label: "Certificate number", half: true }],
        save: (values) => apiPost("/quality/calibrations", { ...values, assetId: values.assetName.toUpperCase().replace(/[^A-Z0-9]+/g, "-").slice(0, 40) }),
        done: "Calibration recorded.",
      }),
    "new-incident": () =>
      openForm({
        title: "Record a food safety complaint",
        fields: [cafeField(), { id: "incidentType", label: "What kind", options: [["FOREIGN_OBJECT", "Foreign object in food"], ["ALLERGEN_REACTION", "Allergic reaction"], ["ILLNESS_ALLEGATION", "Illness after eating"], ["SPOILED_CONTAMINATED_PRODUCT", "Spoiled food"], ["UNDERCOOKED_TEMPERATURE", "Undercooked"], ["HYGIENE_BREACH", "Hygiene problem"], ["OTHER", "Other"]], half: true }, { id: "severity", label: "How serious", options: [["LOW", "Low"], ["MEDIUM", "Medium"], ["HIGH", "High"], ["CRITICAL", "Critical"]], value: "MEDIUM", half: true }, { id: "description", label: "What happened", rows: 3, required: true }, { id: "customerName", label: "Customer name", half: true }, { id: "customerContact", label: "Phone", half: true }, { id: "menuItemName", label: "Food or drink", half: true }, { id: "billId", label: "Bill number", half: true }],
        save: (values) => apiPost("/quality/incidents", values),
        done: "Complaint recorded.",
      }),
    "new-audit": () =>
      openForm({
        title: "Record an audit",
        fields: [cafeField(), { id: "title", label: "Audit name", required: true }, { id: "auditType", label: "Kind", options: [["INTERNAL", "Our own audit"], ["THIRD_PARTY", "Outside auditor"], ["FSSAI_INSPECTION", "FSSAI inspection"], ["CUSTOMER", "Customer audit"], ["OTHER", "Other"]], half: true }, { id: "leadAuditor", label: "Auditor", required: true, half: true }, { id: "auditDate", label: "Date", type: "date", value: istDate(), max: istDate(), required: true, half: true }, { id: "scorePercentage", label: "Score out of 100", type: "number", half: true }, { id: "findings", label: "Findings, one per line", rows: 4 }],
        save: (values) => apiPost("/quality/audits", values),
        done: "Audit recorded.",
      }),
    "new-licence": () =>
      openForm({
        title: "Add a licence",
        fields: [cafeField(), { id: "licenceType", label: "Kind", options: LICENCES, value: "FSSAI_STATE_LICENCE", half: true }, { id: "referenceNumber", label: "Licence number", required: true, half: true }, { id: "authority", label: "Issued by", required: true, half: true }, { id: "responsiblePerson", label: "Person in charge", half: true }, { id: "issueDate", label: "Issue date", type: "date", required: true, half: true }, { id: "expiryDate", label: "Expiry date (empty if none)", type: "date", half: true }],
        save: (values) => apiPost("/quality/licences", values),
        done: "Licence added.",
      }),
    "upload-audit": () => openUniversalDocumentModal({ title: "Upload audit or lab report", documentType: "LAB_REPORT", onUploadSuccess: () => showToast("Report uploaded.", "success") }),
    "upload-licence": () => openUniversalDocumentModal({ title: "Upload licence document", documentType: "FSSAI_LICENSE", onUploadSuccess: () => showToast("Document uploaded.", "success") }),
    print: () => window.print(),
    export: () => {
      if (!rows.length) return showToast("There is nothing to download yet.", "info");
      exportGrid({
        title: "Quality checks",
        filename: "quality-checks",
        headers: ["Number", "Date", "Check", "Café", "Checked by", "Result", "Action taken"],
        rows: rows.map((r) => [r.checklistId, r.inspectionDate, r.title, cafeName(r.cafeId), r.inspectedByUserId, LABELS[r.overallResult] || words(r.overallResult), r.actionRequired || ""]),
      });
    },
  };
  forms[name]?.();
}

function rowAction(name, id) {
  const path = encodeURIComponent(id);
  const find = (key) => rows.find((row) => row[key] === id);
  const write = (title, label, save, done, extra = []) =>
    openForm({ title, fields: [...extra, { id: "text", label, rows: 3, required: true }], save, done });
  if (name === "fix-temp")
    write("Record what was done", "What was done", (v) => apiPost(`/quality/temperatures/${path}/corrective-action`, { cafeId: find("logId").cafeId, correctiveAction: v.text, resolvedReadingCelsius: v.reading === "" ? undefined : Number(v.reading) }), "Action recorded.", [{ id: "reading", label: "New temperature (°C), if you checked again", type: "number" }]);
  if (name === "clean-done") {
    const row = find("taskId");
    apiPost(`/quality/cleaning-tasks/${path}/complete`, { cafeId: row.cafeId, verifiedByUserId: row.status === "VERIFICATION_REQUIRED" || state.role === ROLES.MASTER ? state.user?.userId : undefined })
      .then(() => { showToast("Cleaning job updated.", "success"); return refresh(); })
      .catch((error) => showToast(error?.userMessage || "The job could not be updated.", "error"));
  }
  if (name === "decide-hold")
    write("Decide what happens to the batch", "Why", (v) => apiPost(`/quality/holds/${path}/release`, { disposition: v.disposition, dispositionNotes: v.text }), "Decision saved. Stock is updated.", [{ id: "disposition", label: "Decision", options: [["RELEASE", "Safe, use it"], ["DISPOSE", "Throw it away"], ["RETURN_TO_SUPPLIER", "Send it back to the supplier"]] }]);
  if (name === "close-ncr") write("Close the problem report", "How it was solved", (v) => apiPost(`/quality/ncrs/${path}/close`, { resolutionNotes: v.text }), "Report closed.");
  if (name === "plan-capa") openCapaForm(find("ncrId"));
  if (name === "done-capa") write("Work is done", "What was done", (v) => apiPost(`/quality/capas/${path}/action`, { actionTakenNotes: v.text }), "Saved. It now needs a check by the master or owner.");
  if (name === "verify-capa")
    write("Check the result", "What you checked", (v) => apiPost(`/quality/capas/${path}/verify`, { effectiveness: v.effectiveness, notes: v.text }), "Saved.", [{ id: "effectiveness", label: "Did it solve the problem?", options: [["EFFECTIVE", "Yes, close it"], ["NOT_EFFECTIVE", "No, more work is needed"]] }]);
  if (name === "resolve-incident") write("Resolve the complaint", "What was found and done", (v) => apiPost(`/quality/incidents/${path}/resolve`, { correctiveAction: v.text, investigationFindings: v.text }), "Complaint resolved.");
}
