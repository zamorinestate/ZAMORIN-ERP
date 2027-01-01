// Reads the statement files that Indian banks let you download (.csv and .xlsx).
// Every bank lays them out differently, so columns are found by their headings.
import { readXlsxGrid } from "./xlsxRead.js";

const HEADINGS = {
  date: /^(txn|transaction|tran|trans|post(ing)?|value)?\s*\.?\s*date$/i,
  debit: /withdraw|^debit|^dr\.?$|paid out/i,
  credit: /deposit|^credit|^cr\.?$|paid in/i,
  amount: /^(transaction\s+)?amount/i,
  kind: /^(dr\s*\/\s*cr|cr\s*\/\s*dr|type|transaction type|dr\.?\s*cr\.?)$/i,
  balance: /balance/i,
  narration: /narration|description|particular|remark|details/i,
  reference: /ref|cheque|chq|utr/i,
};
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

export function parseCsv(text) {
  const clean = text.replace(/^\uFEFF/, "");
  const sample = clean.slice(0, 5000);
  const delimiter = ["\t", ";", "|", ","].reduce((best, d) => (sample.split(d).length > sample.split(best).length ? d : best), ",");
  const grid = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (quoted) {
      if (ch === '"' && clean[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === delimiter) { row.push(cell); cell = ""; }
    else if (ch === "\n") { row.push(cell); grid.push(row); row = []; cell = ""; }
    else if (ch !== "\r") cell += ch;
  }
  if (cell || row.length) { row.push(cell); grid.push(row); }
  return grid;
}

const isoDate = (y, m, d) => {
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return date.toISOString().slice(0, 10);
};

/** Day comes before month, as in India. Returns YYYY-MM-DD, or null when the cell is not a date. */
export function readDate(value) {
  if (typeof value === "number") {
    // Excel counts days from 30 December 1899.
    return value > 20000 && value < 80000 ? new Date(Math.round((Math.floor(value) - 25569) * 86400000)).toISOString().slice(0, 10) : null;
  }
  const text = String(value ?? "").trim();
  let m = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})\b/);
  if (m) return isoDate(+m[1], +m[2], +m[3]);
  m = text.match(/^(\d{1,2})[-/. ]([a-z]{3})[a-z]*[-/. ,]+(\d{4}|\d{2})\b/i);
  if (m) return isoDate(fullYear(m[3]), MONTHS.indexOf(m[2].toLowerCase()) + 1, +m[1]);
  m = text.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})\b/);
  if (m) return isoDate(fullYear(m[3]), +m[2], +m[1]);
  return null;
}
const fullYear = (y) => (y.length === 2 ? 2000 + Number(y) : Number(y));

/** "1,23,456.50 Cr" gives { value: 123456.5, side: "CR" }. Empty cells give null. */
export function readAmount(cell) {
  if (typeof cell === "number") return { value: cell, side: null };
  const text = String(cell ?? "").trim();
  const side = (text.match(/\b(cr|dr)\b\.?\s*\)?$/i) || [])[1]?.toUpperCase() || null;
  const digits = text.replace(/\b(cr|dr|inr|rs)\b\.?/gi, "").replace(/[₹,\s]/g, "");
  const negative = /^\(.*\)$/.test(digits) || digits.startsWith("-");
  const number = digits.replace(/[()+-]/g, "");
  if (!/^\d*\.?\d+$|^\d+\.$/.test(number)) return null;
  return { value: negative ? -Number(number) : Number(number), side };
}

function findColumns(row) {
  const columns = {};
  row.forEach((cell, index) => {
    const heading = String(cell ?? "").replace(/[\s_]+/g, " ").replace(/\((inr|rs\.?|₹|in rs\.?)\)/gi, "").trim();
    if (!heading || heading.length > 40) return;
    const name = Object.keys(HEADINGS).find((key) => HEADINGS[key].test(heading));
    if (name === "date" && columns.date !== undefined) return;
    if (name && columns[name] === undefined) columns[name] = index;
  });
  const hasAmounts = (columns.debit !== undefined && columns.credit !== undefined) || columns.amount !== undefined;
  return columns.date !== undefined && hasAmounts ? columns : null;
}

/** Turns the cells of a statement into { rows, openingBalance, closingBalance }. */
export function readStatementGrid(grid) {
  let columns = null;
  let start = 0;
  for (let i = 0; i < Math.min(grid.length, 80) && !columns; i++) {
    columns = findColumns(grid[i]);
    start = i + 1;
  }
  if (!columns) throw new Error("The date and amount columns were not found. Download the statement again as CSV or Excel (.xlsx).");

  const rows = [];
  for (let i = start; i < grid.length; i++) {
    const cells = grid[i];
    const date = readDate(cells[columns.date]);
    if (!date) continue; // totals, page headings and notes carry no date
    const narration = String(cells[columns.narration] ?? "").replace(/\s+/g, " ").trim();

    let debit = readAmount(cells[columns.debit])?.value || 0;
    let credit = readAmount(cells[columns.credit])?.value || 0;
    if (columns.debit === undefined || columns.credit === undefined) {
      const amount = readAmount(cells[columns.amount]);
      const kind = String(cells[columns.kind] ?? "").trim().toUpperCase();
      const side = amount?.side || (kind.startsWith("D") ? "DR" : kind.startsWith("C") ? "CR" : null);
      const isDebit = side ? side === "DR" : amount?.value < 0;
      if (amount?.value && !side && amount.value > 0 && columns.kind === undefined) {
        throw new Error("This file does not say which payments came in and which went out. Choose another download format at your bank.");
      }
      debit = isDebit ? Math.abs(amount?.value || 0) : 0;
      credit = isDebit ? 0 : Math.abs(amount?.value || 0);
    }
    debit = Math.abs(debit);
    credit = Math.abs(credit);
    if (!debit && !credit) continue; // opening balance lines

    const balance = readAmount(cells[columns.balance]);
    rows.push({
      date,
      narration,
      reference: String(cells[columns.reference] ?? "").trim().replace(/^-+$/, ""),
      debit,
      credit,
      balance: balance ? (balance.side === "DR" ? -Math.abs(balance.value) : balance.value) : null,
    });
  }
  if (!rows.length) throw new Error("No payments were found in this statement.");

  // Some banks list the newest payment first.
  if (rows[0].date > rows[rows.length - 1].date || (rows.length > 1 && !balancesFollow(rows) && balancesFollow([...rows].reverse()))) rows.reverse();

  if (rows.some((row) => row.balance === null)) return { rows, openingBalance: null, closingBalance: null };
  if (!balancesFollow(rows)) {
    throw new Error("The balances in this file do not add up, so a payment may be missing. Download the statement again.");
  }
  return {
    rows,
    openingBalance: Math.round((rows[0].balance - rows[0].credit + rows[0].debit) * 100) / 100,
    closingBalance: rows[rows.length - 1].balance,
  };
}

const balancesFollow = (rows) => rows.every((row, i) =>
  i === 0 || Math.abs(rows[i - 1].balance + row.credit - row.debit - row.balance) < 0.015);

export async function readBankStatement(file) {
  if (/\.pdf$/i.test(file.name)) throw new Error("PDF statements cannot be read. Download the statement as CSV or Excel (.xlsx).");
  const bytes = new Uint8Array(await file.arrayBuffer());
  // A real .xlsx is a zip file and starts with "PK"; an old .xls starts with D0 CF.
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf) throw new Error("This is an old Excel file (.xls). Open it, save it as .xlsx or CSV, and choose it again.");
  const isXlsx = bytes[0] === 0x50 && bytes[1] === 0x4b;
  const grid = isXlsx ? await readXlsxGrid(bytes) : parseCsv(new TextDecoder().decode(bytes));
  return { ...readStatementGrid(grid), fileType: isXlsx ? "XLSX" : "CSV" };
}
