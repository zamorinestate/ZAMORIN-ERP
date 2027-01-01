// Attendance screens that read and save real data: weekly roster, history,
// month closing, analytics, rules, and the windows that record or correct a day.
import { apiGet, apiPost, apiPatch } from "../../apiClient.js";
import { openModal, showToast } from "../../components.js";
import { ROLES } from "../../navigation.js";
import { state } from "../../state.js";
import { askConfirm } from "../../utils/dialogs.js";
import { exportGrid } from "../../utils/exportFile.js";
import { openAttendanceEvidenceViewer } from "./attendanceEvidenceViewer.js";

const esc = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
const pad = (value) => String(value).padStart(2, "0");
const istToday = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
const role = () => state.role || state.user?.role || ROLES.MASTER;
const isMaster = () => role() === ROLES.MASTER;
const canEdit = () => role() !== ROLES.OWNER;
const isPrimary = () => state.user?.isPrimaryMaster === true;

const STATUS_LABELS = {
  CHECKED_IN: "Checked in", CHECKED_OUT: "Worked", ON_BREAK: "On break", MANUALLY_CORRECTED: "Corrected",
  HALF_DAY: "Half day", ON_LEAVE: "On leave", ABSENT: "Absent", MISSED_PUNCH: "Missed punch", HOLIDAY: "Holiday",
  WEEKLY_OFF: "Weekly off", SCHEDULED: "Planned", NOT_SCHEDULED: "Not planned",
};
const FIELD = "width:100%;box-sizing:border-box;font-size:13px;";
const LABEL = "display:block;font-weight:700;font-size:12.5px;margin-bottom:4px;color:var(--ink);";
const TH = "padding:9px 10px;text-align:left;font-size:11.5px;color:var(--muted);white-space:nowrap;";
const TD = "padding:9px 10px;font-size:13px;color:var(--ink);";

const field = (label, control) => `<div><label style="${LABEL}">${label}</label>${control}</div>`;
const note = (text) => `<p style="margin:0;font-size:12.5px;color:var(--muted);line-height:1.5;">${text}</p>`;
const empty = (title, text) =>
  `<div style="padding:34px 16px;text-align:center;"><div style="font-weight:700;color:var(--ink);">${title}</div><div style="font-size:12.5px;color:var(--muted);margin-top:4px;">${text}</div></div>`;
const sure = (message, { confirmLabel, danger } = {}) => askConfirm({ message, okLabel: confirmLabel, danger });
const button = (action, label, kind = "ghost", extra = "") =>
  `<button type="button" class="z-btn z-btn-${kind} z-btn-sm" data-act="${action}" ${extra} style="font-size:12.5px;">${label}</button>`;
const tile = (label, value, sub = "") =>
  `<div class="z-card" style="padding:14px 16px;"><div style="font-size:12px;color:var(--muted);font-weight:600;">${label}</div><div style="font-size:22px;font-weight:800;color:var(--ink);margin-top:3px;">${value}</div>${sub ? `<div style="font-size:12px;color:var(--muted);margin-top:2px;">${sub}</div>` : ""}</div>`;
const tiles = (items) => `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;">${items.join("")}</div>`;
const table = (heads, rows) =>
  `<div style="overflow-x:auto;"><table class="z-data-table" style="width:100%;border-collapse:collapse;"><thead><tr style="border-bottom:1px solid var(--line);">${heads.map((h) => `<th style="${TH}">${h}</th>`).join("")}</tr></thead><tbody>${rows.join("")}</tbody></table></div>`;

const addDays = (date, days) => {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
};
const mondayOf = (date) => addDays(date, -((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7));
const dayText = (date, options = { weekday: "short", day: "numeric" }) =>
  new Date(`${date}T00:00:00Z`).toLocaleDateString("en-IN", { timeZone: "UTC", ...options });
const clock = (value) =>
  value ? new Date(value).toLocaleTimeString("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" }) : "";
const hours = (minutes) => `${Math.floor((minutes || 0) / 60)}h ${pad(Math.round((minutes || 0) % 60))}m`;
const shiftMinutes = (start, end) => {
  const [a, b] = [start, end].map((t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3)));
  return b > a ? b - a : b + 1440 - a;
};
const monthText = (month) => dayText(`${month}-01`, { month: "long", year: "numeric" });
const addMonths = (month, count) => {
  const date = new Date(`${month}-01T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + count);
  return date.toISOString().slice(0, 7);
};

// Choices that stay while the person moves between the attendance screens.
const view = { cafeId: "", week: mondayOf(istToday()), month: istToday().slice(0, 7), userId: "" };
let cafes = null;

async function loadCafes() {
  if (cafes?.length) return cafes;
  const res = await apiGet("/cafes");
  cafes = (res?.data?.cafes || []).map((cafe) => ({ id: cafe.cafeId, name: cafe.name || cafe.cafeId }));
  return cafes;
}
const cafeName = (id) => cafes?.find((cafe) => cafe.id === id)?.name || id;

async function chooseCafe() {
  const list = await loadCafes();
  if (!list.some((cafe) => cafe.id === view.cafeId)) {
    const own = state.user?.primaryCafeId || state.user?.assignedCafeIds?.[0];
    view.cafeId = (list.find((cafe) => cafe.id === own) || list[0])?.id || "";
  }
  return view.cafeId;
}
const cafePicker = (withAll = false) =>
  cafes.length < 2 && !withAll
    ? `<strong style="font-size:14px;color:var(--ink);">${esc(cafeName(view.cafeId))}</strong>`
    : `<select class="z-input" data-pick="cafe" aria-label="Café" style="font-size:13px;width:auto;">${withAll ? `<option value="">All cafés</option>` : ""}${cafes.map((cafe) => `<option value="${esc(cafe.id)}" ${cafe.id === view.cafeId ? "selected" : ""}>${esc(cafe.name)}</option>`).join("")}</select>`;
const monthPicker = () =>
  `<div style="display:inline-flex;align-items:center;gap:6px;">${button("month-back", "‹", "ghost", 'aria-label="Previous month"')}<input type="month" class="z-input" data-pick="month" aria-label="Month" value="${view.month}" max="${istToday().slice(0, 7)}" style="font-size:13px;width:auto;" />${button("month-next", "›", "ghost", `aria-label="Next month" ${view.month >= istToday().slice(0, 7) ? "disabled" : ""}`)}</div>`;
const bar = (left, right = "") =>
  `<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:14px;"><div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;">${left}</div><div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">${right}</div></div>`;

/* ── Weekly roster ─────────────────────────────────────────────────────── */

const rosterPanel = {
  async load() {
    const cafeId = await chooseCafe();
    if (!cafeId) return { noCafe: true };
    const query = `cafeId=${encodeURIComponent(cafeId)}`;
    const [roster, shifts] = await Promise.all([
      apiGet(`/attendance/roster?${query}&weekStartDate=${view.week}`),
      apiGet(`/shifts?${query}`),
    ]);
    return { ...roster.data, shifts: shifts?.data?.shifts || [] };
  },

  render(data) {
    if (data.noCafe) return `<div class="z-card">${empty("No café yet", "Add a café under Administration, then plan its shifts here.")}</div>`;
    const { roster, staff, leave } = data;
    const days = [0, 1, 2, 3, 4, 5, 6].map((n) => addDays(view.week, n));
    const published = roster.status === "PUBLISHED";
    const locked = roster.status === "LOCKED" || !canEdit();
    const people = [...staff];
    for (const entry of roster.assignments) {
      if (!people.some((person) => person.userId === entry.userId)) {
        people.push({ userId: entry.userId, name: entry.userId, designation: "No longer at this café" });
      }
    }
    const entryFor = (userId, date) => roster.assignments.filter((a) => a.userId === userId && a.date === date);
    const onLeave = (userId, date) => leave.find((l) => l.userId === userId && l.startDate <= date && l.endDate >= date);

    const rows = people.map((person) => {
      let minutes = 0;
      const cells = days.map((date) => {
        const entries = entryFor(person.userId, date);
        entries.forEach((a) => { minutes += shiftMinutes(a.startTime, a.endTime) - (a.breakMinutes || 0); });
        const away = onLeave(person.userId, date);
        const text = entries.length
          ? entries.map((a) => `<strong>${a.startTime}–${a.endTime}</strong>${a.shiftName ? `<br><span style="font-size:11px;color:var(--muted);">${esc(a.shiftName)}</span>` : ""}`).join("<br>")
          : away ? "" : `<span style="color:var(--muted);">${locked ? "Off" : "+ Add"}</span>`;
        const leaveTag = away ? `<div style="font-size:11px;font-weight:700;color:var(--warning);">${entries.length ? "⚠ " : ""}On leave</div>` : "";
        return `<td style="padding:4px;"><button type="button" data-act="cell" data-user="${esc(person.userId)}" data-date="${date}" ${locked ? "disabled" : ""} aria-label="${esc(person.name)}, ${dayText(date)}" style="width:100%;min-width:92px;min-height:48px;padding:6px;border-radius:8px;border:1px solid var(--line);background:${entries.length ? "var(--surface-sunken)" : "transparent"};font-size:12px;line-height:1.35;color:var(--ink);cursor:${locked ? "default" : "pointer"};">${text}${leaveTag}</button></td>`;
      });
      return `<tr style="border-bottom:1px solid var(--line);"><td style="${TD}min-width:140px;"><strong>${esc(person.name)}</strong><div style="font-size:11.5px;color:var(--muted);">${esc(person.designation)}</div></td>${cells.join("")}<td style="${TD}white-space:nowrap;">${hours(minutes)}</td></tr>`;
    });
    const coverage = days.map((date) => {
      const count = new Set(roster.assignments.filter((a) => a.date === date).map((a) => a.userId)).size;
      return `<td style="${TD}text-align:center;font-weight:700;${count ? "" : "color:var(--danger);"}">${count || "Nobody"}</td>`;
    });

    return `<div class="z-card" style="padding:20px;">
      ${bar(
        `${cafePicker()}${button("week-back", "‹", "ghost", 'aria-label="Previous week"')}<strong style="font-size:14px;">${dayText(view.week, { day: "numeric", month: "short" })} to ${dayText(addDays(view.week, 6), { day: "numeric", month: "short", year: "numeric" })}</strong>${button("week-next", "›", "ghost", 'aria-label="Next week"')}${button("week-now", "This week")}<span class="z-badge ${published ? "success" : "warning"}">${published ? "Published" : roster.status === "LOCKED" ? "Locked" : roster.assignments.length ? "Draft, staff cannot see it yet" : "Not planned yet"}</span>`,
        locked ? button("export", "Download") : `${button("fill", "Fill empty week")}${button("copy", "Copy last week")}${roster.assignments.length ? button("clear", "Clear week") : ""}${button("export", "Download")}${roster.assignments.length && !published ? button("publish", "Publish to staff", "primary") : ""}`
      )}
      ${published && canEdit() ? note("Staff can see this roster. If you change a shift, the people affected are told in the app.") + "<br>" : ""}
      ${people.length
        ? table(["Employee", ...days.map((date) => dayText(date)), "Hours"], [...rows, `<tr><td style="${TD}font-weight:700;">People on shift</td>${coverage.join("")}<td></td></tr>`])
        : empty("No staff at this café yet", "Add employees and assign them to this café under Employees. They will appear here.")}
    </div>`;
  },

  async save(data, assignments, message) {
    await apiPost("/attendance/roster", {
      cafeId: view.cafeId,
      weekStartDate: view.week,
      assignments,
      expectedUpdatedAt: data.roster.updatedAt,
    });
    showToast(message, "success");
  },

  actions: {
    "week-back": () => { view.week = addDays(view.week, -7); },
    "week-next": () => { view.week = addDays(view.week, 7); },
    "week-now": () => { view.week = mondayOf(istToday()); },

    cell(data, el, reload) {
      const { user, date } = el.dataset;
      const person = data.staff.find((p) => p.userId === user) || { name: user };
      const entries = data.roster.assignments.filter((a) => a.userId === user && a.date === date);
      const current = entries[0];
      const first = current || data.shifts.find((s) => s.isDefault) || data.shifts[0] || { startTime: "09:00", endTime: "17:00" };
      const templateId = current ? current.shiftTemplateId || "" : first.shiftId || "";
      openModal({
        title: `${esc(person.name)}, ${dayText(date, { weekday: "long", day: "numeric", month: "long" })}`,
        maxWidth: "460px",
        body: `<div style="display:grid;gap:14px;">
          ${field("Shift", `<select id="ros-shift" class="z-input" style="${FIELD}">${data.shifts.map((s) => `<option value="${esc(s.shiftId)}" ${s.shiftId === templateId ? "selected" : ""}>${esc(s.name)} (${s.startTime}–${s.endTime})</option>`).join("")}<option value="" ${templateId ? "" : "selected"}>Other times</option>${entries.length ? `<option value="OFF">Day off (remove the shift)</option>` : ""}</select>`)}
          <div id="ros-times" style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px;">
            ${field("Starts", `<input type="time" id="ros-start" class="z-input" style="${FIELD}" value="${first.startTime}" />`)}
            ${field("Ends", `<input type="time" id="ros-end" class="z-input" style="${FIELD}" value="${first.endTime}" />`)}
            ${field("Break (min)", `<input type="number" id="ros-break" class="z-input" style="${FIELD}" min="0" max="240" value="${current?.breakMinutes ?? 30}" />`)}
          </div>
          ${field("Use for", `<select id="ros-range" class="z-input" style="${FIELD}"><option value="1">This day only</option><option value="5">Monday to Friday</option><option value="6">Monday to Saturday</option><option value="7">All seven days</option></select>`)}
          ${note("An end time earlier than the start means the shift ends the next morning.")}
        </div>`,
        saveLabel: "Save shift",
        onSave: async (modal) => {
          const get = (id) => modal.querySelector(id).value;
          const choice = get("#ros-shift");
          const range = Number(get("#ros-range"));
          const dates = range === 1 ? [date] : Array.from({ length: range }, (_, n) => addDays(view.week, n));
          const kept = data.roster.assignments.filter((a) => a.userId !== user || !dates.includes(a.date));
          if (choice !== "OFF") {
            const template = data.shifts.find((s) => s.shiftId === choice);
            if (!get("#ros-start") || !get("#ros-end")) {
              showToast("Enter a start and end time.", "warning");
              return false;
            }
            for (const day of dates) {
              kept.push({
                userId: user, date: day, startTime: get("#ros-start"), endTime: get("#ros-end"),
                breakMinutes: Number(get("#ros-break")) || 0,
                shiftTemplateId: template?.shiftId || null, shiftName: template?.name || null,
              });
            }
          }
          await rosterPanel.save(data, kept, choice === "OFF" ? "Shift removed." : "Shift saved.");
          await reload();
          return true;
        },
      });
      const modal = document.querySelector(".modal-backdrop.open:last-child") || document;
      const select = modal.querySelector("#ros-shift");
      const sync = (fill) => {
        const template = data.shifts.find((s) => s.shiftId === select.value);
        modal.querySelector("#ros-times").style.display = select.value === "OFF" ? "none" : "grid";
        for (const [id, key] of [["#ros-start", "startTime"], ["#ros-end", "endTime"]]) {
          const input = modal.querySelector(id);
          // Attendance follows the template's hours, so they are only editable for "Other times".
          input.disabled = Boolean(template);
          if (fill && template) input.value = template[key];
        }
      };
      select.addEventListener("change", () => sync(true));
      sync(Boolean(templateId));
    },

    fill(data, _el, reload) {
      const idle = data.staff.filter((p) => !data.roster.assignments.some((a) => a.userId === p.userId));
      if (!idle.length) return showToast("Everyone already has a shift this week.", "info");
      if (!data.shifts.length) return showToast("Add a shift template first, under Shift Templates.", "warning");
      openModal({
        title: "Fill empty week",
        maxWidth: "460px",
        body: `<div style="display:grid;gap:14px;">
          ${note(`This gives the same shift to the ${idle.length} ${idle.length === 1 ? "person" : "people"} with nothing planned this week. You can change any day afterwards.`)}
          ${field("Shift", `<select id="fill-shift" class="z-input" style="${FIELD}">${data.shifts.map((s) => `<option value="${esc(s.shiftId)}">${esc(s.name)} (${s.startTime}–${s.endTime})</option>`).join("")}</select>`)}
          ${field("Weekly day off", `<select id="fill-off" class="z-input" style="${FIELD}"><option value="spread">A different day for each person</option>${[0, 1, 2, 3, 4, 5, 6].map((n) => `<option value="${n}">${dayText(addDays(view.week, n), { weekday: "long" })}</option>`).join("")}<option value="none">No day off</option></select>`)}
        </div>`,
        saveLabel: "Fill the week",
        onSave: async (modal) => {
          const shift = data.shifts.find((s) => s.shiftId === modal.querySelector("#fill-shift").value);
          const off = modal.querySelector("#fill-off").value;
          const added = idle.flatMap((person, index) =>
            [0, 1, 2, 3, 4, 5, 6]
              .filter((n) => off === "none" || n !== (off === "spread" ? index % 7 : Number(off)))
              .map((n) => addDays(view.week, n))
              .filter((date) => !data.leave.some((l) => l.userId === person.userId && l.startDate <= date && l.endDate >= date))
              .map((date) => ({ userId: person.userId, date, startTime: shift.startTime, endTime: shift.endTime, breakMinutes: 30, shiftTemplateId: shift.shiftId, shiftName: shift.name }))
          );
          await rosterPanel.save(data, [...data.roster.assignments, ...added], "Week filled. Check it, then publish.");
          await reload();
          return true;
        },
      });
    },

    async copy(data, _el, reload) {
      const last = await apiGet(`/attendance/roster?cafeId=${encodeURIComponent(view.cafeId)}&weekStartDate=${addDays(view.week, -7)}`);
      const working = new Set(data.staff.map((p) => p.userId));
      const copied = last.data.roster.assignments
        .filter((a) => working.has(a.userId))
        .map((a) => ({ ...a, date: addDays(a.date, 7) }));
      if (!copied.length) return showToast("Last week has no shifts to copy.", "info");
      if (data.roster.assignments.length && !(await sure("Replace this week's shifts with last week's?", { confirmLabel: "Replace" }))) return;
      await rosterPanel.save(data, copied, "Last week's shifts copied.");
      await reload();
    },

    async clear(data, _el, reload) {
      if (!(await sure("Remove every shift from this week?", { confirmLabel: "Clear week", danger: true }))) return;
      await rosterPanel.save(data, [], "Week cleared.");
      await reload();
    },

    async publish(data, _el, reload) {
      const clash = data.roster.assignments.filter((a) => data.leave.some((l) => l.userId === a.userId && l.startDate <= a.date && l.endDate >= a.date));
      const warning = clash.length ? ` ${clash.length} ${clash.length === 1 ? "shift is" : "shifts are"} on a day when the person has approved leave.` : "";
      if (!(await sure(`Publish this roster? Everyone on it will see their shifts in the app.${warning}`, { confirmLabel: "Publish" }))) return;
      await apiPost(`/attendance/roster/${encodeURIComponent(data.roster.rosterId)}/publish`, {});
      showToast("Roster published. Staff can see it now.", "success");
      await reload();
    },

    export(data) {
      const days = [0, 1, 2, 3, 4, 5, 6].map((n) => addDays(view.week, n));
      exportGrid({
        title: `Roster ${cafeName(view.cafeId)} ${view.week}`,
        headers: ["Employee", ...days.map((date) => dayText(date, { weekday: "short", day: "numeric", month: "short" }))],
        rows: data.staff.map((p) => [p.name, ...days.map((date) => data.roster.assignments.filter((a) => a.userId === p.userId && a.date === date).map((a) => `${a.startTime}-${a.endTime}`).join(", ") || "Off")]),
      });
    },
  },
};

/* ── Attendance history ────────────────────────────────────────────────── */

const historyPanel = {
  async load() {
    const cafeId = await chooseCafe();
    if (!cafeId) return { noCafe: true };
    const res = await apiGet(`/attendance/roster?cafeId=${encodeURIComponent(cafeId)}`);
    const staff = res.data.staff;
    if (view.userId && !staff.some((p) => p.userId === view.userId)) {
      staff.push({ userId: view.userId, name: view.userId, designation: "" });
    }
    if (!view.userId) view.userId = staff[0]?.userId || "";
    if (!view.userId) return { staff, records: [] };
    const [year, month] = view.month.split("-");
    const history = await apiGet(`/attendance/calendar-360/${encodeURIComponent(view.userId)}?year=${year}&month=${Number(month)}`);
    return { staff, ...history.data };
  },

  render(data) {
    if (data.noCafe) return `<div class="z-card">${empty("No café yet", "Add a café under Administration first.")}</div>`;
    const byDate = new Map(data.records.map((r) => [r.businessDate, r]));
    const first = `${view.month}-01`;
    const total = new Date(Date.UTC(Number(view.month.slice(0, 4)), Number(view.month.slice(5)), 0)).getUTCDate();
    const lead = (new Date(`${first}T00:00:00Z`).getUTCDay() + 6) % 7;
    const cells = Array.from({ length: total }, (_, n) => {
      const date = addDays(first, n);
      const r = byDate.get(date);
      const colour = !r ? "transparent" : ["ABSENT", "MISSED_PUNCH"].includes(r.status) ? "rgba(220,38,38,.09)" : r.status === "ON_LEAVE" ? "rgba(59,130,246,.09)" : r.isLate ? "rgba(245,158,11,.12)" : "rgba(16,185,129,.1)";
      return `<button type="button" data-act="day" data-date="${date}" aria-label="${dayText(date, { day: "numeric", month: "long" })}" style="min-height:76px;text-align:left;padding:8px;border:1px solid var(--line);border-radius:8px;background:${colour};cursor:pointer;color:var(--ink);font-size:12px;line-height:1.4;">
        <strong>${n + 1}</strong>${r ? `<div>${STATUS_LABELS[r.status] || r.status}${r.isLate ? ", late" : ""}</div><div style="color:var(--muted);font-size:11.5px;">${r.checkInAt ? `${clock(r.checkInAt)}–${clock(r.checkOutAt) || "?"}` : ""}</div>` : ""}</button>`;
    });
    const s = data.summary || {};
    return `<div style="display:grid;gap:14px;"><div class="z-card" style="padding:20px;">
      ${bar(`${cafePicker()}<select class="z-input" data-pick="user" aria-label="Employee" style="font-size:13px;width:auto;">${data.staff.map((p) => `<option value="${esc(p.userId)}" ${p.userId === view.userId ? "selected" : ""}>${esc(p.name)}</option>`).join("") || "<option value=''>No staff yet</option>"}</select>${monthPicker()}`, button("export", "Download"))}
      ${data.staff.length ? `<div style="overflow-x:auto;"><div style="display:grid;grid-template-columns:repeat(7,minmax(92px,1fr));gap:6px;">${["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => `<div style="font-size:12px;color:var(--muted);font-weight:600;">${d}</div>`).join("")}${"<div></div>".repeat(lead)}${cells.join("")}</div></div>` : empty("No staff at this café yet", "Add employees and assign them to this café under Employees.")}
    </div>
    ${tiles([tile("Days worked", s.daysPresent || 0), tile("Late arrivals", s.daysLate || 0), tile("Absent", s.daysAbsent || 0), tile("Hours worked", s.totalHoursWorked || "0.0"), tile("Approved overtime", `${s.totalOvertimeHours || "0.0"} h`)])}</div>`;
  },

  actions: {
    day(data, el, reload) {
      const { date } = el.dataset;
      const record = data.records.find((r) => r.businessDate === date);
      const person = data.staff.find((p) => p.userId === view.userId);
      if (!record) {
        if (date > istToday()) return showToast("That day has not happened yet.", "info");
        if (canEdit()) openManualAttendance({ cafeId: view.cafeId, userId: view.userId, date, onDone: reload });
        else showToast("Nothing was recorded that day.", "info");
        return;
      }
      openAttendanceDay({ record, name: person?.name, onDone: reload });
    },
    export(data) {
      const person = data.staff.find((p) => p.userId === view.userId);
      if (!data.records.length) return showToast("There is nothing recorded for this month.", "info");
      exportGrid({
        title: `Attendance ${person?.name || view.userId} ${view.month}`,
        headers: ["Date", "Status", "In", "Out", "Break (min)", "Worked", "Late (min)", "Approved overtime (min)"],
        rows: data.records.map((r) => [r.businessDate, STATUS_LABELS[r.status] || r.status, clock(r.checkInAt), clock(r.checkOutAt), r.breakMinutes || 0, hours(r.totalWorkedMinutes), r.lateMinutes || 0, r.approvedOvertimeMinutes || 0]),
      });
    },
  },
};

export function openAttendanceDay({ record, name, onDone }) {
  const row = (label, value) => `<div style="display:flex;justify-content:space-between;gap:12px;border-bottom:1px solid var(--line);padding:7px 0;font-size:13px;"><span style="color:var(--muted);">${label}</span><strong style="text-align:right;">${value}</strong></div>`;
  openModal({
    title: `${esc(name || record.userId)}, ${dayText(record.businessDate, { day: "numeric", month: "long", year: "numeric" })}`,
    maxWidth: "460px",
    body: `<div>${row("Status", STATUS_LABELS[record.status] || record.status)}${row("Shift", esc(record.shiftName || "No shift planned"))}${row("Check-in", clock(record.checkInAt) || "None")}${row("Check-out", clock(record.checkOutAt) || "None")}${row("Break", `${record.breakMinutes || 0} min`)}${row("Worked", hours(record.totalWorkedMinutes))}${record.isLate ? row("Late by", `${record.lateMinutes} min`) : ""}${row("Recorded by", record.isManualEntry ? "A manager" : "The employee")}${record.correctionReason ? row("Correction note", esc(record.correctionReason)) : ""}
      ${record.attendanceEvidence?.checkIn ? `<button type="button" class="z-btn z-btn-ghost z-btn-sm" id="att-proof" style="margin-top:12px;">See photo and location proof</button>` : ""}</div>`,
    cancelLabel: "Close",
    ...(canEdit() ? { saveLabel: "Correct this day", onSave: async () => { setTimeout(() => openAttendanceEdit({ record, name, onDone }), 0); } } : {}),
  });
  document.querySelector("#att-proof")?.addEventListener("click", () => openAttendanceEvidenceViewer({ attendanceId: record.attendanceId }));
}

const dayClock = (businessDate, start, end) => {
  const inAt = start ? `${businessDate}T${start}:00+05:30` : null;
  const outAt = end ? `${start && end <= start ? addDays(businessDate, 1) : businessDate}T${end}:00+05:30` : null;
  return { checkInAt: inAt, checkOutAt: outAt };
};

/** Correct a day that already has a record. All times are India time. */
export function openAttendanceEdit({ record, name, onDone }) {
  const options = ["CHECKED_OUT", "CHECKED_IN", "HALF_DAY", "ON_LEAVE", "ABSENT", "WEEKLY_OFF", "HOLIDAY"];
  if (!options.includes(record.status)) options.unshift(record.status);
  openModal({
    title: `Correct ${esc(name || record.name || record.userId)}, ${dayText(record.businessDate, { day: "numeric", month: "long" })}`,
    maxWidth: "500px",
    body: `<div style="display:grid;gap:14px;">
      ${field("Status", `<select id="att-status" class="z-input" style="${FIELD}">${options.map((o) => `<option value="${o}" ${o === record.status ? "selected" : ""}>${STATUS_LABELS[o] || o}</option>`).join("")}</select>`)}
      <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px;">
        ${field("Check-in", `<input type="time" id="att-in" class="z-input" style="${FIELD}" value="${clock(record.checkInAt)}" />`)}
        ${field("Check-out", `<input type="time" id="att-out" class="z-input" style="${FIELD}" value="${clock(record.checkOutAt)}" />`)}
        ${field("Break (min)", `<input type="number" id="att-break" class="z-input" style="${FIELD}" min="0" value="${record.breakMinutes || 0}" />`)}
      </div>
      ${isMaster() ? field("Approved overtime (min)", `<input type="number" id="att-ot" class="z-input" style="${FIELD}" min="0" value="${record.approvedOvertimeMinutes || 0}" />`) : ""}
      ${field("Reason", `<textarea id="att-reason" class="z-input" rows="2" style="${FIELD}" placeholder="Why is this being changed?"></textarea>`)}
      ${note("A check-out earlier than the check-in counts as the next morning. The change is kept in the audit history.")}
    </div>`,
    saveLabel: "Save correction",
    onSave: async (modal) => {
      const get = (id) => modal.querySelector(id)?.value.trim();
      if (!get("#att-reason")) {
        showToast("Write a short reason for the change.", "warning");
        return false;
      }
      const ot = get("#att-ot");
      await apiPatch(`/attendance/${encodeURIComponent(record.attendanceId)}`, {
        status: get("#att-status") === "CHECKED_IN" && get("#att-out") ? "CHECKED_OUT" : get("#att-status"),
        ...dayClock(record.businessDate, get("#att-in"), get("#att-out")),
        breakMinutes: Number(get("#att-break")) || 0,
        ...(ot !== undefined && Number(ot) !== (record.approvedOvertimeMinutes || 0) ? { approvedOvertimeMinutes: Number(ot) || 0 } : {}),
        reason: get("#att-reason"),
      });
      showToast("Attendance corrected.", "success");
      await onDone?.();
      return true;
    },
  });
}

/** Record a day for someone who could not check in themselves. */
export async function openManualAttendance({ cafeId, userId, date, onDone } = {}) {
  await chooseCafe();
  if (!cafes.length) return showToast("Add a café first.", "warning");
  const startCafe = cafeId || view.cafeId;
  const staffOf = async (id) => (await apiGet(`/attendance/roster?cafeId=${encodeURIComponent(id)}`)).data.staff;
  const options = (list) => list.map((p) => `<option value="${esc(p.userId)}" ${p.userId === userId ? "selected" : ""}>${esc(p.name)}</option>`).join("") || `<option value="">No staff at this café yet</option>`;
  const staff = await staffOf(startCafe);
  openModal({
    title: "Record attendance",
    maxWidth: "480px",
    body: `<div style="display:grid;gap:14px;">
      ${cafes.length > 1 ? field("Café", `<select id="man-cafe" class="z-input" style="${FIELD}">${cafes.map((c) => `<option value="${esc(c.id)}" ${c.id === startCafe ? "selected" : ""}>${esc(c.name)}</option>`).join("")}</select>`) : ""}
      ${field("Employee", `<select id="man-user" class="z-input" style="${FIELD}">${options(staff)}</select>`)}
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
        ${field("Date", `<input type="date" id="man-date" class="z-input" style="${FIELD}" max="${istToday()}" value="${date || istToday()}" />`)}
        ${field("What to record", `<select id="man-type" class="z-input" style="${FIELD}"><option value="CHECK_IN">Check-in</option><option value="CHECK_OUT">Check-out</option><option value="FULL_DAY" ${date && date < istToday() ? "selected" : ""}>Full day</option><option value="ON_LEAVE">On leave</option></select>`)}
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
        <div id="man-in-box">${field("Check-in time", `<input type="time" id="man-in" class="z-input" style="${FIELD}" />`)}</div>
        <div id="man-out-box">${field("Check-out time", `<input type="time" id="man-out" class="z-input" style="${FIELD}" />`)}</div>
      </div>
      ${field("Reason", `<textarea id="man-reason" class="z-input" rows="2" style="${FIELD}" placeholder="For example: phone battery was dead"></textarea>`)}
    </div>`,
    saveLabel: "Record",
    onSave: async (modal) => {
      const get = (id) => modal.querySelector(id)?.value.trim() || "";
      const type = get("#man-type");
      const needIn = ["CHECK_IN", "FULL_DAY"].includes(type);
      const needOut = ["CHECK_OUT", "FULL_DAY"].includes(type);
      const problem = !get("#man-user") ? "Choose an employee." : (needIn && !get("#man-in")) || (needOut && !get("#man-out")) ? "Enter the time." : !get("#man-reason") ? "Write a short reason." : "";
      if (problem) {
        showToast(problem, "warning");
        return false;
      }
      await apiPost("/attendance/master-manual", {
        cafeId: get("#man-cafe") || startCafe,
        userId: get("#man-user"),
        businessDate: get("#man-date"),
        eventType: type,
        ...(needIn ? { checkInTime: get("#man-in") } : {}),
        ...(needOut ? { checkOutTime: get("#man-out") } : {}),
        reason: get("#man-reason"),
      });
      showToast("Attendance recorded.", "success");
      await onDone?.();
      return true;
    },
  });
  const type = document.querySelector("#man-type");
  const sync = () => {
    document.querySelector("#man-in-box").style.display = ["CHECK_IN", "FULL_DAY"].includes(type.value) ? "" : "none";
    document.querySelector("#man-out-box").style.display = ["CHECK_OUT", "FULL_DAY"].includes(type.value) ? "" : "none";
  };
  type.addEventListener("change", sync);
  sync();
  document.querySelector("#man-cafe")?.addEventListener("change", async (event) => {
    document.querySelector("#man-user").innerHTML = options(await staffOf(event.target.value));
  });
}

/* ── Month closing, analytics and rules ────────────────────────────────── */

const loadSummary = async () => {
  await loadCafes();
  const cafe = view.cafeId ? `&cafeId=${encodeURIComponent(view.cafeId)}` : "";
  return (await apiGet(`/attendance/summary?month=${view.month}${cafe}`)).data;
};
const exportSummary = (data) => {
  if (!data.employees.length) return showToast("There is nothing recorded for this month.", "info");
  exportGrid({
    title: `Attendance summary ${data.month}`,
    headers: ["Employee", "Café", "Days worked", "Late", "Absent", "On leave", "Missing check-outs", "Hours worked", "Approved overtime (h)"],
    rows: data.employees.map((r) => [r.name, cafeName(r.cafeId), r.daysWorked, r.daysLate, r.daysAbsent, r.daysOnLeave, r.missingCheckouts, (r.workedMinutes / 60).toFixed(1), (r.approvedOvertimeMinutes / 60).toFixed(1)]),
  });
};

const closingPanel = {
  async load() {
    view.cafeId = "";
    return loadSummary();
  },
  render(data) {
    const t = data.totals;
    const locked = data.period.status === "LOCKED";
    const checks = [
      ["Missing check-outs", t.missingCheckouts], ["Open attendance problems", t.openExceptions],
      ["Corrections waiting for an answer", t.pendingCorrections], ["Overtime waiting for approval", t.pendingOvertime],
    ];
    const open = checks.reduce((sum, [, count]) => sum + count, 0);
    const action = !isPrimary() ? "" : locked ? button("reopen", "Reopen month") : button("close", "Close month", "primary", data.monthEnded ? "" : "disabled");
    return `<div style="display:grid;gap:14px;"><div class="z-card" style="padding:20px;">
      ${bar(`${monthPicker()}<span class="z-badge ${locked ? "success" : "warning"}">${locked ? "Closed" : "Open"}</span>`, `${button("export", "Download")}${action}`)}
      ${note(locked ? `${monthText(data.month)} was closed${data.period.lockedAt ? ` on ${new Date(data.period.lockedAt).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "long" })}` : ""}. Attendance for that month cannot be changed unless the main owner account reopens it.` : data.monthEnded ? "Close the month when the items below are settled. After closing, attendance can no longer be changed and payroll uses these hours." : `${monthText(data.month)} has not ended yet. You can close it once the month is over.`)}
      ${!isPrimary() ? note("Only the primary master account can close or reopen a month.") : ""}
      <div style="margin-top:14px;">${checks.map(([label, count]) => `<div style="display:flex;justify-content:space-between;padding:9px 0;border-bottom:1px solid var(--line);font-size:13px;"><span>${label}</span><strong style="color:${count ? "var(--warning)" : "var(--ink)"};">${count || "None"}</strong></div>`).join("")}</div>
      ${open && !locked ? `<p style="font-size:12.5px;margin:12px 0 0;"><a href="#attendance/exceptions">Open problems and overtime</a> · <a href="#approvals">Open staff requests</a></p>` : ""}
    </div>
    ${tiles([tile("Employees", t.employees), tile("Days worked", t.daysWorked), tile("Hours worked", hours(t.workedMinutes)), tile("Approved overtime", hours(t.approvedOvertimeMinutes))])}
    <div class="z-card" style="padding:20px;">${data.employees.length ? table(["Employee", "Café", "Days", "Late", "Absent", "Leave", "No check-out", "Hours"], data.employees.map((r) => `<tr style="border-bottom:1px solid var(--line);"><td style="${TD}"><strong>${esc(r.name)}</strong></td><td style="${TD}">${esc(cafeName(r.cafeId))}</td><td style="${TD}">${r.daysWorked}</td><td style="${TD}">${r.daysLate}</td><td style="${TD}">${r.daysAbsent}</td><td style="${TD}">${r.daysOnLeave}</td><td style="${TD}">${r.missingCheckouts}</td><td style="${TD}">${hours(r.workedMinutes)}</td></tr>`)) : empty("Nothing recorded", `No attendance was recorded in ${monthText(data.month)}.`)}</div></div>`;
  },
  actions: {
    export: exportSummary,
    async close(data, _el, reload) {
      const t = data.totals;
      const open = t.missingCheckouts + t.openExceptions + t.pendingCorrections + t.pendingOvertime;
      const warning = open ? ` ${open} ${open === 1 ? "item is" : "items are"} still open and will be closed as they stand.` : "";
      if (!(await sure(`Close attendance for ${monthText(data.month)}? No one can change it after this.${warning}`, { confirmLabel: "Close month" }))) return;
      await apiPost(`/attendance/periods/PER-${data.month}/close`, {});
      showToast(`${monthText(data.month)} is closed.`, "success");
      await reload();
    },
    reopen(data, _el, reload) {
      openModal({
        title: `Reopen ${monthText(data.month)}`,
        maxWidth: "440px",
        body: field("Reason", `<textarea id="reopen-reason" class="z-input" rows="3" style="${FIELD}" placeholder="What needs to be corrected?"></textarea>`),
        saveLabel: "Reopen month",
        onSave: async (modal) => {
          const reason = modal.querySelector("#reopen-reason").value.trim();
          if (!reason) {
            showToast("Write a short reason.", "warning");
            return false;
          }
          await apiPost(`/attendance/periods/PER-${data.month}/reopen`, { reason });
          showToast(`${monthText(data.month)} is open again.`, "success");
          await reload();
          return true;
        },
      });
    },
  },
};

const analyticsPanel = {
  load: loadSummary,
  render(data) {
    const t = data.totals;
    const share = (part, whole) => (whole ? `${Math.round((part / whole) * 100)}%` : "No data");
    const late = [...data.employees].filter((r) => r.daysLate).sort((a, b) => b.daysLate - a.daysLate).slice(0, 10);
    return `<div style="display:grid;gap:14px;"><div class="z-card" style="padding:20px;">${bar(`${cafePicker(true)}${monthPicker()}`, button("export", "Download"))}
      ${tiles([tile("On time", share(t.daysWorked - t.daysLate, t.daysWorked), `${t.daysLate} late of ${t.daysWorked} days worked`), tile("Absence", share(t.daysAbsent, t.daysWorked + t.daysAbsent), `${t.daysAbsent} days absent`), tile("Average day", t.daysWorked ? hours(t.workedMinutes / t.daysWorked) : "No data"), tile("Hours worked", hours(t.workedMinutes)), tile("Approved overtime", hours(t.approvedOvertimeMinutes))])}</div>
      <div class="z-card" style="padding:20px;"><h3 style="font-size:15px;margin:0 0 10px;">By café</h3>${data.cafes.length ? table(["Café", "Employees", "Days worked", "On time", "Absent", "Hours", "Overtime"], data.cafes.map((r) => `<tr style="border-bottom:1px solid var(--line);"><td style="${TD}"><strong>${esc(cafeName(r.cafeId))}</strong></td><td style="${TD}">${r.employees}</td><td style="${TD}">${r.daysWorked}</td><td style="${TD}">${share(r.daysWorked - r.daysLate, r.daysWorked)}</td><td style="${TD}">${r.daysAbsent}</td><td style="${TD}">${hours(r.workedMinutes)}</td><td style="${TD}">${hours(r.approvedOvertimeMinutes)}</td></tr>`)) : empty("Nothing recorded", `No attendance was recorded in ${monthText(data.month)}.`)}</div>
      ${late.length ? `<div class="z-card" style="padding:20px;"><h3 style="font-size:15px;margin:0 0 10px;">Most often late</h3>${table(["Employee", "Café", "Late days", "Days worked"], late.map((r) => `<tr style="border-bottom:1px solid var(--line);"><td style="${TD}"><strong>${esc(r.name)}</strong></td><td style="${TD}">${esc(cafeName(r.cafeId))}</td><td style="${TD}">${r.daysLate}</td><td style="${TD}">${r.daysWorked}</td></tr>`))}</div>` : ""}</div>`;
  },
  actions: { export: exportSummary },
};

const rulesPanel = {
  load: loadSummary,
  render({ evidence }) {
    const row = (label, value) => `<div style="display:flex;justify-content:space-between;gap:14px;padding:9px 0;border-bottom:1px solid var(--line);font-size:13px;"><span style="color:var(--muted);">${label}</span><strong style="text-align:right;">${value}</strong></div>`;
    return `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:14px;">
      <div class="z-card" style="padding:20px;"><h3 style="font-size:15px;margin:0 0 8px;">How check-in works</h3>
        ${row("Distance from the café", "Within 100 metres, unless the café has its own limit")}
        ${row("QR code", "Changes every 45 seconds on the café screen")}
        ${row("Photo", "A live selfie is needed")}
        ${row("Late after", "The grace time of the shift, 15 minutes if none is set")}
        ${row("Overtime", "Time over the planned shift, paid only after approval")}
      </div>
      <div class="z-card" style="padding:20px;"><h3 style="font-size:15px;margin:0 0 8px;">Check-in photos</h3>
        ${row("Kept for", `${evidence.retentionDays} days`)}
        ${row("Photos stored now", evidence.storedSelfies)}
        ${row("Kept longer for a dispute", evidence.heldSelfies)}
        ${row("Older than the limit", evidence.purgeableSelfies)}
        ${isPrimary() ? `<div style="margin-top:12px;">${button("purge", "Remove photos older than the limit", "secondary", evidence.purgeableSelfies ? "" : "disabled")}</div>` : ""}
      </div></div>`;
  },
  actions: {
    async purge({ evidence }, _el, reload) {
      if (!(await sure(`Remove ${evidence.purgeableSelfies} check-in photos older than ${evidence.retentionDays} days? This cannot be undone. Attendance times are kept.`, { confirmLabel: "Remove photos", danger: true }))) return;
      await apiPost("/attendance/evidence/purge", {});
      showToast("Old check-in photos removed.", "success");
      await reload();
    },
  },
};

const PANELS = { roster: rosterPanel, calendar360: historyPanel, closure: closingPanel, analytics: analyticsPanel, policies: rulesPanel };

export const attendancePanelHtml = (name) => `<div data-attendance-panel="${name}">${note("Loading…")}</div>`;
export const showEmployeeHistory = (userId, cafeId) => {
  view.userId = userId;
  if (cafeId) view.cafeId = cafeId;
};

let openPanel = "";
/** Fills the panel placeholder inside `root`, if there is one. */
export function mountAttendancePanel(root) {
  const host = root.querySelector("[data-attendance-panel]");
  if (!host || host.dataset.mounted) return;
  host.dataset.mounted = "1";
  const name = host.dataset.attendancePanel;
  const panel = PANELS[name];
  // Closing starts on the month that just ended; the other pages start on this month.
  if (name !== openPanel) {
    if (name === "closure") view.month = addMonths(istToday().slice(0, 7), -1);
    else if (openPanel === "closure") view.month = istToday().slice(0, 7);
    openPanel = name;
  }
  let data = null;
  let run = 0;

  const reload = async () => {
    const mine = ++run;
    host.style.opacity = "0.6";
    try {
      const next = await panel.load();
      if (mine !== run) return;
      data = next;
      host.innerHTML = panel.render(data);
    } catch (error) {
      if (mine !== run) return;
      host.innerHTML = `<div class="z-card" style="padding:20px;">${empty("This could not be loaded", esc(error.message))}<div style="text-align:center;">${button("retry", "Try again")}</div></div>`;
    } finally {
      if (mine === run) host.style.opacity = "";
    }
  };

  host.addEventListener("click", async (event) => {
    const el = event.target.closest("[data-act]");
    if (!el || el.disabled) return;
    const act = el.dataset.act;
    if (act === "retry") return reload();
    if (act === "month-back" || act === "month-next") {
      view.month = addMonths(view.month, act === "month-back" ? -1 : 1);
      return reload();
    }
    try {
      await panel.actions[act]?.(data, el, reload);
      if (act.startsWith("week-")) await reload();
    } catch (error) {
      showToast(error.message || "That did not work. Try again.", "error");
    }
  });
  host.addEventListener("change", (event) => {
    const pick = event.target.dataset.pick;
    if (!pick || (pick === "month" && !event.target.value)) return;
    view[{ cafe: "cafeId", month: "month", user: "userId" }[pick]] = event.target.value;
    if (pick === "cafe") view.userId = "";
    reload();
  });
  reload();
}
