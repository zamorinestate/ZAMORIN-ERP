// PAGE HELPER: employee pay details and the payroll files (bank, provident fund, ESI, accounts, history).
// Primary Master only; the server checks this again and keeps a record of every file.
import { apiGet, apiPut } from "../../apiClient.js";
import { openModal, showToast } from "../../components.js";
import { exportGrid, saveBytes } from "../../utils/exportFile.js";

const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const formatMoney = (paise) => new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR" }).format((paise || 0) / 100);

const READY_STATUSES = ["APPROVED", "ISSUED", "PAID"];
const FILE_KINDS = [
  ["bank", "Bank transfer list", "Names, account numbers, IFSC and amounts for your bank."],
  ["epf", "Provident fund return (ECR)", "The text file for the EPFO employer portal."],
  ["esi", "ESI monthly contribution", "The rows for the ESIC monthly sheet."],
  ["journal", "Accounts journal", "One balanced entry for your accountant."],
  ["history", "Payroll history", "Who did what on this payroll run, and when."],
];

const failed = (error) => showToast(error?.userMessage || error?.message || "This could not be done.", "coral");

function showLeftOut(title, items, note) {
  if (!items.length && !note) return;
  openModal({
    title: escapeHtml(title),
    cancelLabel: "Close",
    body: `
      ${note ? `<p style="margin:0 0 12px; color:var(--muted); font-size:13px;">${escapeHtml(note)}</p>` : ""}
      ${items.length ? `<div style="font-weight:700; margin-bottom:6px;">Check these people</div>
      <ul style="margin:0; padding-left:18px; font-size:13px;">${items.map((i) => `<li>${escapeHtml(i.name || i.employeeUserId)}: ${escapeHtml(i.reason)}</li>`).join("")}</ul>` : ""}`,
  });
}

export async function downloadPayrollFile(payrollRunId, kind) {
  const run = encodeURIComponent(payrollRunId);
  try {
    if (kind === "bank") {
      const { data } = await apiGet(`/payroll/export/bank-disbursement/${run}`, { bypassCache: true });
      if (data.records.length) {
        exportGrid({
          title: "Bank transfer list",
          filename: `Bank-transfer-${payrollRunId}.xlsx`,
          headers: ["No.", "Beneficiary name", "Account number", "IFSC", "Amount (Rs)", "Transfer type", "Narration", "Employee ID"],
          rows: data.records.map((r) => [r.slNo, r.beneficiaryName, r.accountNumber, r.ifscCode, r.amountInRupees, r.paymentMethod, r.narration, r.employeeId]),
        });
      }
      showToast(data.records.length ? `Bank list saved: ${data.records.length} people, Rs ${data.totalDisbursementRupees}.` : "No bank list was made. Add the bank details first.", data.records.length ? "mint" : "amber");
      const left = data.notInFile.map((p) => ({ ...p, reason: `${p.reason} (${formatMoney(p.netPayPaise)})` }));
      showLeftOut("Not in the bank list", left);
      return;
    }
    const { data } = await apiGet(`/payroll/runs/${run}/files/${kind}`, { bypassCache: true });
    if (data.count && data.text !== undefined) saveBytes(new TextEncoder().encode(data.text), "text/plain", data.fileName);
    else if (data.count) exportGrid({ headers: data.headers, rows: data.rows, title: data.fileName.replace(/\.xlsx$/, ""), filename: data.fileName });
    showToast(data.count ? `${data.fileName} saved.` : "Nobody on this payroll run belongs in this file, so no file was made.", data.count ? "mint" : "amber");
    showLeftOut(data.fileName, data.problems, data.count ? data.note : "");
  } catch (error) {
    failed(error);
  }
}

/** Choose a payroll run and a file. `kinds` limits the choice. */
export function openPayrollFiles(runs, kinds = FILE_KINDS.map(([kind]) => kind)) {
  const ready = (runs || []).filter((r) => READY_STATUSES.includes(r.status));
  if (!ready.length) {
    showToast("Approve a payroll run first. The files are made from approved payslips.", "amber");
    return;
  }
  openModal({
    title: "Payroll files",
    cancelLabel: "Close",
    body: `
      <label style="display:block; margin-bottom:14px;"><span style="display:block; font-size:12px; margin-bottom:4px;">Payroll run</span>
        <select class="z-input" id="payroll-file-run">${ready.map((r) => `<option value="${escapeHtml(r.payrollRunId)}">${escapeHtml(`${r.periodKey} · ${r.cafeName || r.cafeId} · ${r.payrollRunId}`)}</option>`).join("")}</select></label>
      <div style="display:flex; flex-direction:column; gap:10px;">${FILE_KINDS.filter(([kind]) => kinds.includes(kind)).map(([kind, name, about]) => `
        <div style="display:flex; justify-content:space-between; gap:12px; align-items:center; flex-wrap:wrap; border:1px solid var(--line); border-radius:10px; padding:10px 12px;">
          <div><div style="font-weight:700;">${name}</div><div style="font-size:12px; color:var(--muted);">${about}</div></div>
          <button class="z-btn z-btn-sm z-btn-primary" type="button" data-payroll-file="${kind}">Download</button>
        </div>`).join("")}</div>`,
  });
  const runSelect = document.querySelector("#payroll-file-run");
  runSelect.closest("[role=dialog]").querySelectorAll("[data-payroll-file]").forEach((button) => {
    button.addEventListener("click", async () => {
      button.disabled = true;
      await downloadPayrollFile(runSelect.value, button.dataset.payrollFile);
      button.disabled = false;
    });
  });
}

const NUMBERS = [
  ["accountNumber", "accountNumberMasked", "Bank account number", "9 to 18 digits"],
  ["ifsc", "ifsc", "IFSC", "SBIN0001234"],
  ["uan", "uanMasked", "UAN (provident fund)", "12 digits"],
  ["esiNumber", "esiNumberMasked", "ESI number", "10 digits"],
  ["pan", "panMasked", "PAN", "ABCDE1234F"],
];

function payDetailsForm(d) {
  const check = (name, label) => `<label style="display:flex; gap:8px; align-items:center;"><input type="checkbox" name="${name}" ${d[name] ? "checked" : ""}> ${label}</label>`;
  return `
    <div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(200px,1fr)); gap:12px; margin-top:14px;">
      <label><span style="display:block; font-size:12px;">Paid by</span><select class="z-input" name="paymentMethod">${["BANK", "CASH", "CHEQUE"].map((m) => `<option value="${m}" ${d.paymentMethod === m ? "selected" : ""}>${m[0] + m.slice(1).toLowerCase()}</option>`).join("")}</select></label>
      <label><span style="display:block; font-size:12px;">Bank name</span><input class="z-input" name="bankName" maxlength="120" value="${escapeHtml(d.bankName)}"></label>
      ${NUMBERS.map(([name, shown, label, hint]) => `<label><span style="display:block; font-size:12px;">${label}</span><input class="z-input" name="${name}" autocomplete="off" placeholder="${d[shown] ? `Saved: ${escapeHtml(d[shown])}` : hint}"></label>`).join("")}
    </div>
    <div style="display:flex; gap:18px; flex-wrap:wrap; margin-top:12px;">
      ${check("epfApplicable", "Pays provident fund")}${check("esiApplicable", "Pays ESI")}
    </div>
    <p style="font-size:12px; color:var(--muted); margin:10px 0 0;">Leave a number empty to keep the saved one.</p>`;
}

export async function openPayDetails() {
  let employees;
  try {
    employees = (await apiGet("/payroll/pay-details", { bypassCache: true })).data.employees;
  } catch (error) {
    failed(error);
    return;
  }
  if (!employees.length) {
    showToast("Add an employee first.", "amber");
    return;
  }
  const option = (e) => `<option value="${escapeHtml(e.employeeUserId)}">${escapeHtml(e.name)} (${escapeHtml(e.employeeUserId)})${e.bankReady ? "" : " · bank details missing"}</option>`;
  let loaded = null;
  openModal({
    title: "Employee pay details",
    saveLabel: "Save details",
    cancelLabel: "Close",
    body: `<label><span style="display:block; font-size:12px;">Employee</span><select class="z-input" id="pay-details-employee"><option value="">Choose an employee</option>${employees.map(option).join("")}</select></label><div id="pay-details-form"></div>`,
    onSave: async () => {
      if (!loaded) { showToast("Choose an employee first.", "amber"); return false; }
      const host = document.querySelector("#pay-details-form");
      const body = {};
      host.querySelectorAll("[name]").forEach((field) => {
        body[field.name] = field.type === "checkbox" ? field.checked : field.value.trim();
      });
      try {
        await apiPut(`/payroll/pay-details/${encodeURIComponent(loaded)}`, body);
        showToast("Pay details saved.", "mint");
        return true;
      } catch (error) {
        failed(error);
        return false;
      }
    },
  });
  const select = document.querySelector("#pay-details-employee");
  select.addEventListener("change", async () => {
    const host = document.querySelector("#pay-details-form");
    const chosen = select.value;
    loaded = null;
    host.innerHTML = "";
    if (!chosen) return;
    try {
      const { data } = await apiGet(`/payroll/pay-details/${encodeURIComponent(chosen)}`, { bypassCache: true });
      if (select.value !== chosen) return;
      host.innerHTML = payDetailsForm(data.details);
      loaded = chosen;
    } catch (error) {
      failed(error);
    }
  });
}
