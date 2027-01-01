// Staff requests: leave, attendance corrections, shift changes, loans and repayments
// that are waiting for a decision. Shown at the top of Tasks & Oversight.
import { apiGet, apiPost, apiPatch } from "../../apiClient.js";
import { openModal, showToast } from "../../components.js";

const esc = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
const words = (value) => {
  const text = String(value || "").replace(/_/g, " ").toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
};
const money = (paise) => `₹${((paise || 0) / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const day = (value) =>
  value ? new Date(`${String(value).slice(0, 10)}T00:00:00Z`).toLocaleDateString("en-IN", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" }) : "";
const time = (value) =>
  value ? new Date(value).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" }) : "no change";
const range = (from, to) => (to && to !== from ? `${day(from)} to ${day(to)}` : day(from));

const KINDS = {
  LEAVE: {
    label: (r) => (r.isCancellation ? "Cancel leave" : "Leave"),
    detail: (r) => `${words(r.leaveType)}, ${range(r.startDate, r.endDate)}${r.days ? ` (${r.days} day${r.days === 1 ? "" : "s"})` : ""}`,
    decide: (r, ok, v) => apiPost(`/approvals/staff-requests/leave/${encodeURIComponent(r.id)}/decide`, { decision: ok ? "APPROVED" : "REJECTED", reason: v.reason }),
  },
  CORRECTION: {
    label: () => "Attendance correction",
    detail: (r) => `${day(r.date)}, ${words(r.issueType)}. In ${time(r.checkInAt)}, out ${time(r.checkOutAt)}`,
    decide: (r, ok, v) => apiPost(`/attendance/corrections/${encodeURIComponent(r.id)}/review`, { decision: ok ? "APPROVE" : "REJECT", remarks: v.reason }),
  },
  SHIFT_CHANGE: {
    label: () => "Shift change",
    detail: (r) => `${range(r.startDate, r.endDate)}: ${esc(r.currentShift || "current shift")} to ${esc(r.requestedShift || "another shift")}`,
    decide: (r, ok, v) => apiPatch(`/shifts/requests/${encodeURIComponent(r.id)}`, { status: ok ? "APPROVED" : "REJECTED", reviewNotes: v.reason }),
    approveNote: "Approving tells the employee. Change the weekly roster yourself to match.",
  },
  LOAN: {
    label: (r) => (r.requestType === "ADVANCE" || /ADVANCE/.test(r.requestType || "") ? "Salary advance" : "Loan"),
    detail: (r) => `${money(r.amountPaise)}${r.tenureMonths ? ` over ${r.tenureMonths} month${r.tenureMonths === 1 ? "" : "s"}` : ""}${isApprovedLoan(r) ? ". Approved, not paid out yet" : ""}`,
    approveLabel: (r) => (isApprovedLoan(r) ? "Record payout" : "Approve"),
    fields: (r) =>
      isApprovedLoan(r)
        ? [
            { id: "method", label: "Paid by", options: [["BANK_TRANSFER", "Bank transfer"], ["CASH", "Cash"], ["UPI", "UPI"]] },
            { id: "reference", label: "Payment reference", required: true },
          ]
        : [
            { id: "amount", label: "Amount to approve (₹)", type: "number", value: (r.amountPaise || 0) / 100, required: true },
            { id: "months", label: "Repay over (months)", type: "number", value: r.tenureMonths || 1, required: true },
          ],
    decide: (r, ok, v) => {
      const base = `/loan-advances/admin/loans/${encodeURIComponent(r.id)}`;
      if (!ok) return apiPost(`${base}/reject`, { reason: v.reason });
      if (isApprovedLoan(r)) return apiPost(`${base}/disburse`, { paymentMethod: v.method, bankTransactionRef: v.reference });
      return apiPost(`${base}/approve`, { approvedAmountPaise: Math.round(Number(v.amount) * 100), tenureMonths: Number(v.months) });
    },
  },
  LOAN_PAUSE: {
    label: () => "Pause loan repayment",
    detail: (r) => `From ${esc(r.startDate)}${r.endDate ? `, restart ${esc(r.endDate)}` : ""}`,
    decide: (r, ok, v) => apiPost(`/loan-advances/admin/loans/${encodeURIComponent(r.id)}/pause-decision`, { decision: ok ? "APPROVE" : "REJECT", decisionNotes: v.reason }),
  },
  LOAN_REPAYMENT: {
    label: () => "Loan repayment to check",
    detail: (r) => `${money(r.amountPaise)}${r.reference ? `, reference ${esc(r.reference)}` : ""}`,
    approveLabel: () => "Money received",
    rejectLabel: "Not received",
    decide: (r, ok) => apiPost(`/loan-advances/admin/transactions/${encodeURIComponent(r.id)}/verify`, { isApproved: ok }),
    reasonOptional: true,
  },
  LOAN_SETTLEMENT: {
    label: () => "Repay loan early",
    detail: (r) => `${money(r.amountPaise)} to close the loan`,
    approveLabel: () => "Record payment",
    fields: () => [{ id: "reference", label: "Payment reference", required: true }],
    decide: (r, ok, v) => apiPost(`/loan-advances/admin/loans/${encodeURIComponent(r.id)}/settlement`, { paymentRef: v.reference }),
    approveOnly: true,
  },
};
function isApprovedLoan(row) {
  return ["APPROVED", "DISBURSEMENT_PENDING"].includes(row.status);
}

let data = null;
let failed = false;

function contentHtml() {
  const head = (text) => `<h2 style="font-size:16px;font-weight:700;margin:0;color:var(--ink);">Staff requests${text}</h2>`;
  const line = (text) => `<p style="margin:6px 0 0;font-size:13px;color:var(--muted);">${text}</p>`;
  if (failed) return `${head("")}${line("Staff requests could not be loaded.")}<button type="button" class="z-btn z-btn-secondary z-btn-sm" data-req-retry style="margin-top:10px;">Try again</button>`;
  if (!data) return `${head("")}${line("Loading…")}`;
  if (!data.items.length) return `${head("")}${line("Nothing is waiting for you. Leave, corrections, shift changes and loans will show here.")}`;
  return `${head(` (${data.items.length})`)}
    <div style="margin-top:8px;">${data.items
      .map((row, index) => {
        const kind = KINDS[row.kind];
        const who = row.isOwn ? `${esc(row.employeeName)} (you)` : esc(row.employeeName);
        const buttons = !data.canDecide
          ? ""
          : row.isOwn
            ? `<span style="font-size:12px;color:var(--muted);">Someone else must decide your own request</span>`
            : `${kind.approveOnly ? "" : `<button type="button" class="z-btn z-btn-secondary z-btn-sm" data-req="${index}" data-ok="0">${kind.rejectLabel || "Reject"}</button>`}
               <button type="button" class="z-btn z-btn-primary z-btn-sm" data-req="${index}" data-ok="1">${kind.approveLabel?.(row) || "Approve"}</button>`;
        return `<div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;padding:12px 0;border-top:1px solid var(--line);">
          <div style="min-width:0;flex:1 1 320px;">
            <div style="font-size:14px;color:var(--ink);"><strong>${who}</strong> · ${kind.label(row)}${row.cafeId ? ` · <span style="color:var(--muted);">${esc(row.cafeId)}</span>` : ""}</div>
            <div style="font-size:13px;color:var(--ink);margin-top:2px;">${kind.detail(row)}</div>
            ${row.reason ? `<div style="font-size:12.5px;color:var(--muted);margin-top:2px;">“${esc(row.reason)}”</div>` : ""}
          </div>
          <div style="display:flex;gap:8px;align-items:center;">${buttons}</div>
        </div>`;
      })
      .join("")}</div>`;
}

export function staffRequestsHtml() {
  return `<section id="staff-requests" class="z-card" style="padding:18px 20px;margin-bottom:20px;">${contentHtml()}</section>`;
}

async function load(root) {
  try {
    const res = await apiGet("/approvals/staff-requests");
    data = res?.data || { items: [], canDecide: false };
    failed = false;
  } catch {
    failed = true;
  }
  paint(root);
}

function paint(root) {
  const box = root.querySelector("#staff-requests");
  if (!box) return;
  box.innerHTML = contentHtml();
  wire(root);
}

function decide(root, row, ok) {
  const kind = KINDS[row.kind];
  const fields = ok ? kind.fields?.(row) || [] : [];
  const needsReason = !ok && !kind.reasonOptional;
  const label = ok ? kind.approveLabel?.(row) || "Approve" : kind.rejectLabel || "Reject";
  const input = (f) =>
    f.options
      ? `<select class="z-input" id="req-${f.id}" style="width:100%;">${f.options.map(([value, text]) => `<option value="${value}">${text}</option>`).join("")}</select>`
      : `<input class="z-input" id="req-${f.id}" type="${f.type || "text"}" value="${esc(f.value ?? "")}" ${f.type === "number" ? 'min="1" step="any"' : 'maxlength="120"'} style="width:100%;box-sizing:border-box;" />`;
  openModal({
    title: `${label}: ${kind.label(row).toLowerCase()}`,
    maxWidth: "480px",
    saveLabel: label,
    body: `<div style="display:flex;flex-direction:column;gap:14px;">
      <div style="font-size:14px;color:var(--ink);"><strong>${esc(row.employeeName)}</strong><br>${kind.detail(row)}</div>
      ${ok && kind.approveNote ? `<p style="margin:0;font-size:13px;color:var(--muted);">${kind.approveNote}</p>` : ""}
      ${fields.map((f) => `<div><label for="req-${f.id}" style="display:block;font-weight:700;font-size:12.5px;margin-bottom:4px;">${f.label}</label>${input(f)}</div>`).join("")}
      ${needsReason ? `<div><label for="req-reason" style="display:block;font-weight:700;font-size:12.5px;margin-bottom:4px;">Reason (the employee will see this)</label><textarea class="z-input" id="req-reason" rows="3" maxlength="500" style="width:100%;box-sizing:border-box;"></textarea></div>` : ""}
    </div>`,
    onSave: async (modal) => {
      const values = { reason: modal.querySelector("#req-reason")?.value.trim() || "" };
      for (const f of fields) {
        values[f.id] = modal.querySelector(`#req-${f.id}`).value.trim();
        if (f.required && (!values[f.id] || (f.type === "number" && !(Number(values[f.id]) > 0)))) {
          showToast(`Fill in: ${f.label}.`, "error");
          return false;
        }
      }
      if (needsReason && !values.reason) {
        showToast("Give a reason so the employee knows why.", "error");
        return false;
      }
      try {
        await kind.decide(row, ok, values);
      } catch (error) {
        // Someone else decided it first: show the list as it is now.
        if (error?.code === "ALREADY_DECIDED") await load(root);
        throw error;
      }
      showToast("Done. The employee has been told.", "success");
      await load(root);
      return true;
    },
  });
}

function wire(root) {
  const box = root.querySelector("#staff-requests");
  if (!box) return;
  box.querySelector("[data-req-retry]")?.addEventListener("click", () => load(root));
  box.querySelectorAll("[data-req]").forEach((btn) =>
    btn.addEventListener("click", () => decide(root, data.items[Number(btn.dataset.req)], btn.dataset.ok === "1"))
  );
}

/** Wires what is on the page; pass reload to fetch the list again. */
export function wireStaffRequests(root, { reload = false } = {}) {
  if (!root.querySelector("#staff-requests")) return;
  wire(root);
  if (reload || !data) load(root);
}
