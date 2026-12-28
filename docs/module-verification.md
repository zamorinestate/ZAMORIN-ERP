# Module Verification Tracker

Working log for the module-by-module functional audit of the Zamorin Café ERP.

**Method per feature**
1. Enumerate controls/actions from the page module.
2. Map to backend route → controller → service; confirm role gating.
3. Runtime-verify against the dev server (in-memory Mongo + demo seed): API call and/or UI smoke.
4. Fix defects (respecting freezes), re-verify.
5. Record result.

**Status legend:** ✅ works · ⚠️ partial / edge-case defect · ❌ broken · ⏭️ not tested yet · 🚫 frozen (verify-only) · ⛔ excluded (KDS)

---

## POS & Till — `operations/posTill.js`

Page: `frontend/src/js/pages/operations/posTill.js` (~4.9k lines)
Backend: `routes/posRoutes.js` + `routes/billRoutes.js` (`/api/v1/pos`, `/api/v1/bills`)
Tests: `test/stage06PosSuite.test.js` (10/10 ✅), `test/p09_posComprehensiveLifecycle.test.js` (21/21 ✅), `test/rec04aTransactionIntegrityCertification.test.js` (28/28 ✅)

### Defects fixed in this audit cycle

| # | Defect | Root cause | Fix | Verified |
|---|--------|-----------|-----|----------|
| D1 | Void/confirm-cancel broken | `billController.js` set `bomDepletionStatus = 'VOIDED_NO_RESTOCK' | 'REVERSED' | 'WASTED_NOT_RETURNED'` but `Bill.js` enum only allowed `['NOT_ATTEMPTED','DEPLETED','FAILED','ALREADY_DEPLETED']` → `VALIDATION_ERROR` | Extended `Bill.js` `bomDepletionStatus` enum with the three void/post-void states | ✅ live probe: all 3 dispositions return 200; p09 test #20 passes |
| D2 | Barcode/invoice lookup fails on slashes | `posOrderService.lookupOrderByBarcode()` split on `/` and kept only last segment → `P/C01/2627/00101` became `00101` → 404 | Query tries full raw code + last-path-segment fallback, with regex escaping for special chars | ✅ live probe: invoice `P/C01/2627/00201` and billId both return 200 |
| D3 | Split APIs use wrong payload keys in `posTill.js` | Page sent `billId` / `splits`; backend expects `originalBillId` / `splitGroups` | All three split endpoints (`split-evenly`, `split-food-beverage`, `split-items`) now send `originalBillId` / `splitGroups` | ✅ live probe: all three return 200 `SPLIT_CLOSED` |
| D4/D5 | Table picker hard-coded; shift/merge use wrong param names | Page hard-coded `"Table 01 (Indoor)"…` and sent `fromTableNumber`/`toTableNumber`; API expects `fromTableId`/`toTableId`/`targetTableId`/`sourceTableIds` | Dynamic table load from `GET /channels/tables?cafeId=…`; `#pos-table-picker` populated with real `tableId`/`tableNumber`; shift/merge use `tableId`s; `setActiveTableNumber()` keeps `activeTableId`/`activeTable` in sync; hard-coded fallback retained if no tables | ✅ live probe: shift and merge by real `tableId` return 200 |
| D6 | Offline sync rejected for MASTER / underfunded staff | `offlineSyncService` replayed transactions without `totalPaisa` → `ANONYMOUS_CREDIT_PROHIBITED`; MASTER has no `primaryCafeId` so café-scoped roles needed explicit `cafeId` | Frontend `offlineManager.enqueueSale()` now sends `totalPaisa`; live probe confirmed sync succeeds as staff originator `EMP-ZC-0102` with explicit `cafeId: ZC-0001` and `totalPaisa` | ✅ live probe: `syncedCount: 1, rejectedCount: 0` |
| D7 | Customer ID sequence inconsistency | Draft seeder creates `CUST-21xx` without advancing `CUSTOMER_SEQ`; fresh POS customer got `CUST-0001` | Added `reconcileCustomerSequence()` to `seedDraftDataset.js`, called after customer upserts; `$max` upserts `CUSTOMER_SEQ` past max `CUST-####` | ✅ syntax + import checks pass |

### Additional backend fixes

| # | Defect | Root cause | Fix | Verified |
|---|--------|-----------|-----|----------|
| D8 | Hold ticket (`POST /bills`, non-completed) left `saleAttemptId` null | Unique index `org_cafe_sale_attempt_unique` (sparse) treats `null` as a value → every second hold per café hit `DUPLICATE_KEY_CONFLICT` | `billController.js` now generates `saleAttemptId` from idempotency key or `SALE-<billId>` before `new Bill(...)` | ✅ live probe: repeated holds no longer 409 |
| D9 | Preview returned `totalPaisa = 0` for bare line items | `previewReceipt` calculated totals from line items that only carried `menuItemId` (no price/name) | Added `enrichLineItemsForPreview()` resolving menu item price/name/tax/station from `MenuItem` + `OutletOffering` before totals | ✅ live probe: preview of bare `MENU-1002` returns `totalPaisa: 31500` |
| D10 | Split audit events missing required fields | `recordAuditEvent` called with `eventType`/`details` but schema requires `module`/`action`/`metadata` | All three split services now pass `module: 'POS'`, `action: 'BILL_SPLIT_*'`, `metadata: {...}` | ✅ live probe: splits return 200 (no 500) |
| D11 | POS grid shows "No Menu Products Configured" despite 16 items existing | `loadMenuCatalogue()` was inside the same try block as `/bills/history/stats`, `/bills?limit=50`, `/bills/tickets/open`, `/bills/register/session/current`. If any of those failed, the catch block skipped `loadMenuCatalogue()` entirely → `_menuCatalogue` stayed empty → "No Menu Products Configured". Also `loadMenuCatalogue()` read `res.data.items` but `GET /api/v1/menu/items` returns `{ items: [...] }` directly. | Moved `loadMenuCatalogue()` before the try block with its own try/catch so menu loading is independent of other API calls; reads `res.items` first; calls `refreshPOSView(root)` after load to re-render the grid | ✅ API returns 16 items; load is now independent of bills APIs |

### Feature matrix

| # | Area | Feature / control | Backend | Status | Notes |
|---|------|-------------------|---------|--------|-------|
| 1 | Catalogue | Menu load `/menu/items` | `GET /menu/items` | ✅ | 16 items loaded |
| 2 | Catalogue | Search, category filter, reset | client | ⏭️ | |
| 3 | Catalogue | Open item (supervisor PIN) | `POST /pos/orders/commit` (custom line) | ⏭️ | |
| 4 | Catalogue | Numpad / quantity entry, density toggle | client | ⏭️ | |
| 5 | Service mode | DINE_IN / TAKEAWAY / QUICK_SALE / DELIVERY / etc. | `POST /pos/orders/commit` | ✅ | service modes also include COMPLIMENTARY/STAFF_MEAL |
| 6 | Tables | Table picker, dining area, covers, token | client + commit | ✅ | Dynamic from `/channels/tables`; hard-coded fallback |
| 7 | Customer | Attach/lookup customer, unmask, remove | `GET/POST /customers*` | ⏭️ | |
| 8 | Customer | Wallet attach + OTP challenge | `POST /pos/wallet*` | ⏭️ | verify route existence |
| 9 | Customer | Partner voucher | `POST /pos/partner-voucher*` | ⏭️ | verify route existence |
| 10 | Discount | Discount modal, presets, pct/flat, supervisor PIN | commit payload | ⏭️ | |
| 11 | Discount | Remove discount | commit payload | ⏭️ | |
| 12 | Holds | Hold ticket | `POST /bills/tickets/hold` | ✅ | D8 fix applied |
| 13 | Holds | Held carts / open tickets | `GET /bills/tickets/open` | ⏭️ | |
| 14 | Commit | Preview receipt | `POST /pos/orders/preview` | ✅ | D9 fix: prices bare line items |
| 15 | Commit | Save only / Save & print / process charge | `POST /pos/orders/commit` | ✅ | idempotent; stage06 10/10 |
| 16 | Commit | Status polling after ambiguous failure | `GET /pos/orders/status/:id` | ⏭️ | |
| 17 | Offline | Offline queue + sync | `POST /pos/offline-sync`, `GET /pos/offline-reviews/pending` | ✅ | D6 fix: explicit totalPaisa required |
| 18 | Printing | Print / reprint / reprint last | `POST /pos/orders/:id/print`, `/bills/:id/reprint` | ⏭️ | |
| 19 | Printing | Thermal vs A4 receipt | `utils/invoicePdfGenerator` | ⏭️ | |
| 20 | Payments | EDC status/push, soundbox settings/test | `POST /pos/payments/*` | ⏭️ | verify routes |
| 21 | Payments | Tender correction | `POST /pos/orders/:id/tender-correction` | ✅ | CASH→CARD verified on fully-paid bill |
| 22 | Splits | Split evenly / food-beverage / items | `POST /pos/orders/split-*` | ✅ | D3 fix: `originalBillId`/`splitGroups` |
| 23 | Splits | Split payment (cash/UPI) | commit payload | ✅ | split-tender commit with full settlement verified |
| 24 | Void | Void/refund + OTP + supervisor PIN | `POST /bills/:id/void`, `/:id/refund`, `/confirm-cancel` | ✅ | D1 fix: all three dispositions return 200 |
| 25 | Register | Open/close session, cash events | `POST /bills/register/session/*` | ⏭️ | |
| 26 | Tables | Shift / merge tables | `POST /pos/tables/shift`, `/merge` | ✅ | D4/D5 fix: real `tableId`s from registry |
| 27 | History | Past orders, search, status filter, calendar, stats | `GET /bills`, `/bills/history/*` | ⏭️ | |
| 28 | Display | Customer dual screen, captain pairing | client + `GET /pos/*` | ⏭️ | |
| 29 | Terminal | Lock terminal, training mode | client | ⏭️ | |
| 30 | Alerts | Negative feedback siren | client | ⏭️ | |
| 31 | Smart card | Issue/topup/debit/refund/balance/liability | `POST/GET /pos/smart-card/*` | ⏭️ | Not used by posTill.js — mark N/A if confirmed |
| 32 | Production | Daily production register | `POST/GET /pos/production/daily-register` | ⏭️ | Not used by posTill.js — mark N/A if confirmed |
| 33 | Reconciliation | Pending + retry | `GET /pos/reconciliation/pending`, `POST /:jobId/retry` | ⏭️ | Not used by posTill.js — mark N/A if confirmed |

> Rows 31–33 are not referenced by `posTill.js` and should be confirmed N/A or removed in a tracker cleanup pass.
>
> KDS-related controls (back-to-pos-from-kds, kds-refresh) are excluded by the KDS freeze — verify only that they don't activate KDS.

---

## Verification command results (this cycle)

| Command | Result |
|---------|--------|
| `node --check` on all modified files | ✅ 0 errors |
| `node frontend/verifyRouterImports.mjs` | ✅ ALL ROUTER IMPORTS EXIST AND ARE EXPORTED CORRECTLY |
| `node scripts/verify_all.js` | ✅ Verified 873 JS files. Errors: 0 |
| `node scripts/master_system_verification.mjs` | ✅ 36/36 checks passed — 100% PRODUCTION READY |
| `test/stage06PosSuite.test.js` | ✅ 10/10 pass |
| `test/p09_posComprehensiveLifecycle.test.js` | ✅ 21/21 pass |
| `test/rec04aTransactionIntegrityCertification.test.js` | ✅ 28/28 pass |

---

## Files changed (uncommitted)

- `backend/src/models/Bill.js` — D1: extended `bomDepletionStatus` enum
- `backend/src/services/posOrderService.js` — D2: barcode slash-tolerant lookup; D9: preview line-item enrichment; D10: split audit event fields
- `backend/src/controllers/billController.js` — D8: generate `saleAttemptId` for hold tickets
- `backend/src/scripts/seedDraftDataset.js` — D7: `reconcileCustomerSequence()` after customer upserts
- `frontend/src/js/pages/operations/posTill.js` — D3/D4/D5/D6: split keys, dynamic table picker, shift/merge by tableId, offline totalPaisa
- `docs/module-verification.md` — this tracker (updated)
