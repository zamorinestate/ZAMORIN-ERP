# Excel demo dataset

The seven `ZAMORIN_*.xlsx` workbooks in this folder are the canonical demo
dataset for Zamorin Café ERP. They describe one operating day
(**2026-10-14**) for *Zamorin Speciality Coffee & Kitchens Pvt. Ltd.*
(Kerala GSTIN `32AAACZ1234K1Z5`) across **Calicut Flagship** and
**Kochi Downtown**.

Runtime files:

| File | Purpose |
| --- | --- |
| `xlsxReader.js` | Dependency-free ZIP + SpreadsheetML reader (no `xlsx` package). |
| `excelSourceLoader.js` | Locates sheets by header tokens and normalizes every record. |
| `seedExcelDataset.js` (`../seedExcelDataset.js`) | Writes the dataset into MongoDB through the production models. |
| `source/*.xlsx` | Copy of the seven root workbooks, kept here so the Docker image can read them at boot. |

## Enabling

`seedInitialData.js` runs the importer when either:

- `SEED_EXCEL_DATASET=true`, or
- `SEED_DEMO_DATA=true` (demo default) unless `SEED_EXCEL_DATASET=false`.

In demo mode the fictional inventory/menu seed is skipped, and the Excel
importer becomes the source of cafés, staff, menu, recipes, inventory, bills,
attendance and till reconciliation.

When the importer runs with `NODE_ENV=production` it also creates the café +
demo-account shell, because the normal production bootstrap is minimal.

## Business-date rebasing

The source day is `SEED_BUSINESS_DATE` when set, otherwise **today in IST**.
Each boot checks for the anchor bill (`ZC-CAL-261014-001`) on the target date:

- present → no-op (idempotent restart),
- absent → the previous importer rows are removed and the day is re-based onto
  the new target date, so today-scoped dashboards are populated.

Set `SEED_EXCEL_REFRESH=true` to force a rebuild for the current date.
Override the workbook directory with `SEED_EXCEL_DIR` if the sources move.

## What is imported

- Company identity (legal name, GSTIN, FSSAI) and the two cafés (`ZC-0001`,
  `ZC-0002`).
- Employees `EMP-102/104/114/201/208` (stored as `EMP-ZC-####` users with the
  workbook code in `customFields.employeeCode`).
- Menu items (SKU kept as `itemCode`; `menuItemId` uses the required
  `MENU-####` form), recipes + food-cost figures, outlet offerings.
- Inventory items, café stock configs, opening movements, lots and expiry data.
- Bills from the audit register, GSTR-1 outward supplies and the multi-branch
  sales sheets (source invoice numbers preserved; line items reconcile to the
  printed total).
- Attendance, shift templates/roster, till reconciliation and cash transactions.
- A finance store-day audit carrying the executive KPI totals for the day.

---

# Draft data + client correction loop

The seven workbooks cover one operating day. They do **not** contain vendors,
customers, assets, expenses, leave, maintenance history, front-service data or
the food-safety / quality registers, so those screens would be empty. Instead of
asking the client to export them, we generate a realistic draft and ask them to
correct it.

## What is generated

| Domain | Rows | Notes |
| --- | --- | --- |
| Vendors | 8 | Typical Kerala café supply categories (coffee, dairy, packaging, spice, cleaning, equipment, bakery, POS). |
| Customers | 120 | Masked phone numbers, tiered by spend, last visit within 75 days. |
| Assets | 32 | 16 equipment types per outlet (`ZC-0001`, `ZC-0002`), each with warranty and next-service dates spread so the backlog shows overdue / due soon / upcoming rows. |
| Expenses | 28 | 14 recurring running-cost lines per outlet (rent, power, water, internet, LPG, cleaning, repairs, marketing, licences, transport, packaging, pest control, laundry, staff welfare) across `PAID` / `APPROVED` / `SUBMITTED`. |
| Leave | 11 | Requests across the team, mixed `APPROVED` / `PENDING` / `REJECTED` / `WITHDRAWN`; the master persona sees its own two. |
| Maintenance | 18 | Completed service history per outlet plus one open job per outlet. |
| Tables | 18 | 10 tables at Calicut, 8 at Kochi, one blocked per outlet. |
| Reservations | 18 | Today's host-desk bookings across both outlets, mixed statuses and channels. |
| Temperature rules | 8 | Statutory FSSAI Schedule 4 rules (cooking, reheating, hot/cold holding, cooling, receiving) plus a frozen-storage rule. Seeded once; configuration, not client data. |
| Temperature logs | 56 | 4 monitoring points × 7 days × 2 outlets, with three deliberate excursions and their corrective actions. |
| Quality checklists | 10 | Five checklist runs per outlet (opening, closing, espresso deep clean, chiller check, pest control), one deliberately failing with an action. |
| Hygiene templates | 2 | Versioned Schedule 4 Part V opening/closing templates. Configuration, not client data. |
| Hygiene inspections | 8 | Four inspections per outlet, including one `FAILED_WITH_ACTION` with an open corrective action. |
| Cleaning tasks | 14 | Seven sanitation tasks per outlet, mixed `COMPLETED` / `IN_PROGRESS` / `MISSED` / `VERIFICATION_REQUIRED` / `DUE`. |
| Wastage | 12 | Spoilage, spillage, packaging damage and prep loss against the Excel inventory items. |

Generation is deterministic (`mulberry32`), so re-running produces the same
values and a corrected workbook can be diffed against the original.

Reservations are anchored to the **server's UTC date**, because the host-desk
endpoint (`getHostDeskSummary`) filters on the UTC day. That matches the IST
business date except between 00:00 and 05:30 IST.

Every generated row is stamped with:

```js
dataProvenance: 'GENERATED'
reviewStatus: 'DRAFT'
draftSeed: 'DRAFT-<businessDate>'
```

Each seeded model declares these fields; existing records default to
`CLIENT` / `CONFIRMED`, so real data is never mistaken for a draft.

Covered models: `Vendor`, `Customer`, `Asset`, `Expense`, `LeaveRequest`,
`MaintenanceJob`, `DiningTable`, `Reservation`, `TemperatureLog`,
`QualityChecklist`, `CleaningTask`, `HygieneInspection`, `WastageRecord`, plus
the configuration models `FoodSafetyTemperatureRule` and
`HygieneChecklistTemplate`.

The temperature rules reuse the canonical `TRULE-FSSAI-*` ids from
`TemperatureRuleService.seedDefaultFssaiRules()`, so the draft seed and the
on-demand statutory seeding converge instead of colliding on the
one-active-rule-per-process/category unique index.

## Enable

`SEED_DRAFT_DATASET=true`, or automatically when `SEED_DEMO_DATA=true`
(opt out with `SEED_DRAFT_DATASET=false`). The seed runs at the end of
`runSeed()`.

## Correction Pack

```bash
cd backend
npm run seed:draft -- --export=./review/Zamorin_Draft_Correction_Pack.xlsx
```

The workbook has one tab per domain plus a cover sheet:

- `READ ME` — what the pack is, how to review, unit/date rules, what we assumed.
- One tab per correctable domain — `Vendors`, `Customers`, `Assets`, `Expenses`,
  `Leave`, `Maintenance`, `Tables`, `Reservations`, `Temperature Logs`,
  `Quality Checklists`, `Hygiene Inspections`, `Cleaning Tasks`, `Wastage` — with
  one row per record, an `OK?` dropdown (`OK` / `WRONG`) and a `note` column.
- `Temperature Rules` and `Hygiene Templates` are **not** in the pack: they are
  statutory configuration, and a café should not rewrite them by spreadsheet.

Dates are `YYYY-MM-DD`, money is INR with two decimals, and date-times are
`YYYY-MM-DD HH:mm` in IST.

The client picks `OK` for correct rows, edits only the wrong cells, deletes rows
that should not exist, and returns the file.

## Apply a returned pack

```bash
npm run seed:draft -- --apply=./review/returned.xlsx
```

For each row it compares the workbook against the database and:

| Input | Result |
| --- | --- |
| Cells changed | Row updated, `dataProvenance: 'CLIENT_CORRECTED'`, `reviewStatus: 'CONFIRMED'` |
| `OK?` = `OK`, no changes | `reviewStatus: 'CONFIRMED'` (provenance unchanged) |
| `OK?` = `WRONG`, no changes | Recorded as `FLAGGED_WITHOUT_VALUE` in the review log |
| Row deleted | Left untouched (deletions are applied manually after review) |

A `<file>.review.json` audit log is written next to the returned workbook.

Dates are compared at day resolution so re-importing a pack never shifts the
stored time-of-day. Amounts travel as INR in the sheet and are stored in paise.

## Never overwritten

`upsertDomain` skips any row whose `reviewStatus` is `CONFIRMED` or whose
`dataProvenance` is `CLIENT_CORRECTED`, so a daily re-base cannot undo a client
correction.

## Deliberately not generated

Payroll net pay, PF/ESI/TDS, bank balances, GST return figures, licence numbers
and statutory IDs stay empty until the client supplies them. A wrong price is a
demo bug; a wrong statutory filing looks like a compliance failure.
