# MANDATORY RULES: PERFORMANCE OPTIMIZATION & COMPLEXITY BUDGETS

> **Status**: v1.1 — Tier 0 (perf harness) + Tier 1 (hot-path fixes) landed 2026-12-21
> (see §8 for before/after numbers, §10 for the change log).
> **Validation**: Baseline recorded and re-measured after Tier 1. Remaining ⏳ markers await
> scaled-data measurement and Tier 2+ work. All unmarked rules are evidence-backed by
> file:line findings and are **in force immediately**.
> **Scope**: Every new or modified file in `backend/src/`, `frontend/src/`, and `scripts/`.
> **Freeze interplay**: This file NEVER overrides `.agents/rules/vendor_order_lifecycle_freeze.md`
> or `.agents/rules/auth_design_freeze.md` — see §0.

---

## 0. Relationship to Existing Freezes (read first)

1. **Vendor / GRN lifecycle freeze is absolute.** Optimization work inside
   `procurementController.js` / `grnDeliveryService.js` / `bomDepletionService.js` may ONLY change
   *how* data is fetched/batched internally. The observable workflow — Same Day/Next Day ordering,
   physical counting + shortage reasons, PDF/JPEG bill upload, dual auto-actions on GRN verification
   (instant inventory + Master notification), `VERIFIED_PENDING_MASTER_APPROVAL`, Master approval +
   bill download, edit-count tracking, approval revocation on post-approval edit — is **untouched**.
   Any refactor must keep all tests for the lifecycle green without modification.
2. **Auth/Login 2.0 files are frozen** (`login2.js`, `login2.css`) — no perf changes there.
3. **`tokens.css` and five-window navigation topology** remain preserved.
4. Where this file and a freeze conflict, the freeze wins.

---

## 1. Database Query Rules (MANDATORY)

### 1.1 Pagination & bounds
- **Every list/summary endpoint MUST bound its data.** No `Model.find()` without
  `.limit()` (hard cap `≤ 200` default) or an explicit server-computed aggregation.
  Unbounded full-collection reads are the #1 defect class in this codebase
  (e.g. `billController.js:1401`, `procurementController.js:2275`, `inventoryController.js:142`).
- **Summary/KPI endpoints MUST use `$match` + `$group` aggregations — never load raw
  documents and reduce in JS.** Pattern: `dashboardController.js:208-491` (correct) vs
  `getPastOrdersSummary` (incorrect).
- Reports over time MUST always apply a date filter in `$match` — never make it conditional
  on optional params (anti-pattern: `diagnosticCalculations.js:611`).

### 1.2 Query shape
- **`.lean()` on every read** that isn't mutating the doc afterward (today ~53% coverage; new code = 100%).
- **`.select()` projection on every read** — never return `lineItems`, `grnReceipts`,
  `receiptAttachments`, or base64 blobs from a list endpoint.
- **No queries inside `for`/`forEach`/`map` loops.** Batch with `find({field: {$in: [...]}})`,
  `bulkWrite`, or at minimum `Promise.all` (bounded concurrency). Budget: **≤ 5 sequential
  DB roundtrips per request handler** unless the handler is a documented batch job.
  Current offenders to avoid copying: `bomDepletionService.js:135-188`,
  `attendanceController.js:647-682`, `leaveReconciliationService.js:73-148`
  (the procurement per-line config loops were batched 2026-12-21 — copy that
  preload-map pattern instead).
- Independent awaits MUST be wrapped in `Promise.all` (anti-pattern: `inventoryController.js:2063-2093`
  — 6 serial finds where 5 are independent).
- **Writes: use `$inc` / `$push` / `findOneAndUpdate` atomics — never read-modify-`save()`.**
  Required for any balance, counter, or appended array (races today: `customerWalletService.js:84-101`,
  `dailyProductionService.js:127-162`, `posOrderService.js:1577-1599`).
- Prefer `insertMany`/`bulkWrite` for multi-doc creation (1 `bulkWrite` exists in the whole
  codebase; there should be many).

### 1.3 Indexing
- **Any field used in `sort()` of a list endpoint MUST be in a schema index** (today: 124 sort
  sites vs 25 models with `createdAt` index — do not add to the debt).
- New query shapes MUST declare their index in the model schema in the same PR.
- **Search: use the pre-lowercased indexed fields** — `MenuItem.nameLower`, `Vendor.nameLower`,
  `User.employeeSearchTerms` — never case-insensitive `$regex` on the raw field
  (80 existing sites; new code adds zero).
- Anchored prefix regex (`^2026-12`) only where the compound index has the preceding fields.
- `$where` remains banned (currently 0 occurrences — keep it that way).
- The R02 index manifest (`config/cafeOpsR02Indexes.json`) and schema `.index()` calls must not
  drift: if you add one, add both. ⏳ (enforcement once Tier 0 baseline exists)

### 1.4 Joins
- **No in-memory nested joins.** `arr.find(x => x.id === y.id)` inside a loop → build a `Map`
  once (O(n)) or use `$lookup` (current offender: `workforceCalculations.js:431,792-858`).
- `$lookup` is allowed for report pipelines where it replaces an O(n·m) JS join.

---

## 2. Transaction & Concurrency Rules

1. **Transaction length budget: ≤ 10 DB roundtrips inside any single transaction.**
   All per-line-item work must be pre-fetched/batched *before* or collapsed *within*
   the transaction. **Enforced since 2026-12-21**: GRN verify, receiveOrder and the
   incoming-inspection flow preload `CafeInventoryConfig` in ONE query and refresh the
   map from each `$inc` result (so repeated itemIds keep read-after-write semantics);
   sequence IDs come from the 50-block `SequenceCounter` pool. Remaining per-line
   in-txn work is only the unavoidable movement/lot writes.
2. **Never grow a transaction with report/read-only work.** Read models (`financialSummary`
   recompute in `vendorLedgerService.js:156-223`) must be computed outside the write
   transaction or maintained incrementally.
3. **Single-winner semantics via conditional updates** — keep the existing pattern
   (`findOneAndUpdate` + precondition: FEFO `$gte`, wallet `$gte`, register `status:'OPEN'`).
   New multi-writer resources MUST have one of: atomic conditional update, unique index, or
   distributed lock (Redis — already available via `redisClientFactory`).
4. **Idempotency** on every mutating endpoint: follow the POS 3-layer pattern
   (in-memory Map fast path → DB unique index → conditional unique field). Do not invent new schemes.
5. **Embedded arrays that grow per transaction** (e.g. `RegisterSession.cashEvents`) MUST have a
   rollover/rotation plan before they can exceed safe document size; they must never be folded
   over unbounded history at read time.

---

## 3. API & Middleware Rules

1. **Auth/RBAC reads are budgeted at ≤ 1 RTT per request** — **enforced since 2026-12-21**:
   `verifyAccessToken` fetches session + user concurrently in one `Promise.all` batch, and
   `RolePermission.findEffectiveRules` serves from a 10 s read-through cache (rows are
   seed-time-static; cache auto-disabled under `NODE_TEST_CONTEXT`; rules are cached as
   hydrated docs because `authorize()` calls `rule.isCurrentlyEffective()` — never switch
   this to `.lean()` without inlining that date check). New route files MUST NOT add extra
   per-request DB lookups beyond the standard `authenticate` + `authorize` chain; if you
   need org/role context, take it from `req`.
2. **Compression stays non-blocking** — never call `*Sync` zlib functions on the event loop.
   **Enforced since 2026-12-21**: the zero-dep compressor in `server.js` uses async
   `zlib.brotliCompress` / `zlib.gzip` (libuv threadpool) with an in-flight guard against
   duplicate sends. New response helpers must use async/streaming compression.
3. **Audit writes: fire-and-forget or `Promise.all` after the response decision** — never add a
   new `await recordRequestAudit(...)` that delays `return response` by a full insert roundtrip
   when the audit result isn't needed for the response.
4. **Response payloads**: no base64 binaries inside JSON (exports and receipts must stream or use
   a storage reference). **Receipts enforced since 2026-12-21**: GRN / vendor-bill attachments
   persist through `documentStorageAdapter` (opaque `storageKey`, no raw filenames in keys) and
   download via the adapter stream; legacy inline `dataBase64` documents are still served
   (do not re-inline new bytes — fallback only fires when durable storage is down).
   Remaining offender: `reportController.js:3716` (exports, see §5.3). Uploads keep the
   15 MB cap.
5. **Every new list endpoint ships with**: `page`/`limit` (server-side capped), `.lean()`,
   `.select()`, indexed `sort`, and a `countDocuments` in `Promise.all` with the find —
   copy `listOrders` (`procurementController.js:430-466`).

---

## 4. Caching Rules

1. **Server-side result caching is REQUIRED for dashboard/report/overview endpoints**
   (Redis adapter exists; today zero query caches). TTL guidance: KPI dashboards 15–60 s,
   reference data 5–15 min, per-user sensitive data (payroll, passbook, POS) **no cache** —
   mirror the frontend's `SENSITIVE_NO_CACHE` list.
2. **Cache keys MUST be tenant-scoped** (`orgId:...:role:...`) and invalidated (or short-TTL'd)
   on mutation — copy `apiClient.js:294-369` semantics server-side.
3. In-memory caches MUST declare a size bound + TTL + eviction (anti-pattern:
   `zurfService.js:34 exportArtifacts` never evicted; `deviceContext.js:6` unbounded Map).
4. Recomputation-that-could-be-incremental is banned for balances: **stored/incremental
   balances are the pattern** (wallet `$inc`, vendor running balance from newest entry) —
   never re-derive from full history on write.

---

## 5. Reporting & Export Rules

1. New metrics MUST be computed via Mongo aggregation over date-bounded `$match`, not raw
   `find()` + JS reduce. The `metricRegistry` `calculationType` field is metadata only —
   do not assume an engine executes it.
2. **Forecast/model-selection budget: O(N) per fit, O(M·N) total** — ⏳ current
   `runRollingOriginBacktest` is O(M·N²) (`forecastCalculations.js:434-509`); cap backtest
   folds or subsample before enabling larger histories.
3. Exports MUST go through `exportJobQueueService` (exists, 50 MB cap) with streamed download —
   no synchronous render + base64-in-JSON in the request path.
4. Heavy reports MUST be bounded by an explicit date range; "all history" queries require a
   documented reason in code.

---

## 6. Frontend Rules

1. **New page modules MUST be dynamically imported** in `router.js` (84 of 86 pages are
   statically imported today; new pages add to the dynamic count only).
2. **New list tables MUST be data-paginated** (`apiGet` with `page`/`limit`) — 371 of 373
   existing calls send neither, so the client only ever sees page 1. The global DOM auto-pager
   (`zui.js`) is presentation-only and does NOT reduce fetch or DOM-build cost; for tables that
   can exceed ~500 rows, fetch a page of data, don't slice client-side after a full fetch.
3. Rendering: keep the shell-once/`#page-content`-swap model; reuse the API read cache
   (TTL policy + SWR + single-flight) instead of ad-hoc `fetch`; parallelize independent
   hydrations with `Promise.all`.
4. Never build unbounded `innerHTML` from an unbounded array — cap or paginate before `.join('')`.

---

## 7. Complexity Budgets (per request, unless documented batch job)

| Endpoint class | Time | DB roundtrips | Payload |
|---|---|---|---|
| Auth'd CRUD read | O(limit) | ≤ 3 (incl. auth+RBAC) | ≤ 200 docs, projected |
| List + search | O(limit log limit) | ≤ 4 | one page + count |
| Dashboard / KPI | O(aggregations) | ≤ 20 parallel | fixed-size JSON |
| Report (dated) | O(docs in range) via `$group` | ≤ 10 | bounded arrays |
| Mutating workflow | O(workflow steps) | ≤ 10 in-txn | response doc only |
| Batch/backoffice job | O(n) with bulk ops | O(n/batch) | n/a |

Anti-quadratic guard: no new `O(n²)` pairwise scans over collections; `duplicateDetectionService`
(bounded `limit(5)` lookups) is the reference pattern, `stagingEvaluationEngine`-style pairwise
matching is offline-only.

---

## 8. Measurement Rules (Tier 0 — harness REPAIRED 2026-12-21)

1. **No performance claim without a baseline.** p50/p95 must come from
   `scripts/audit_api_performance.mjs` — repaired: real Bearer login (device-aware),
   endpoint list verified against routes, PASS = p95 ≤ 500 ms **and** 2xx status,
   self-contained boot via `startDev.js` + `FORCE_IN_MEMORY_DB=true`.
2. New endpoints that add heavy queries must be added to that audit script's endpoint list.
3. Keep emitting `Server-Timing` (`middleware/requestContext.js:42-50`); extend with
   db/compress breakdown when instrumented. ⏳
4. Known-broken perf scripts (do not cite as evidence): `audit_stage5_performance.mjs`
   (no-op asserts), `run_real_scalability_benchmark.mjs` (`Backend/` path fixed
   2026-12-21, otherwise unvalidated).

### Recorded baseline (2026-12-21, in-memory Mongo, seeded demo data, localhost)

| Metric | Value |
|---|---|
| Endpoints | 27/27 PASS, 0 WARN, 0 FAIL |
| p50 overall | **13.1 ms** (target ≤ 200 ms) |
| p95 overall | **25.7 ms** (target ≤ 500 ms) |
| Slowest p95 | Dashboard Overview 29.5 ms, Dashboard Metrics 27.7 ms, Expenses 21.2 ms |
| Login roundtrip | 530 ms (scrypt + session create, expected) |

⚠️ **Caveat**: this baseline runs on *small seeded data*, so it detects regressions but
does **not** expose the O(N) scaling defects (unbounded finds, N+1 loops). To measure
those, re-run against a scaled dataset (`scripts/generate_scalability_fixture.mjs`) —
the before/after gap between small and scaled data is the real optimization signal.

### After Tier 1 (2026-12-21, same harness, same machine)

| Metric | Baseline | After Tier 1 |
|---|---|---|
| Endpoints PASS | 27/27 | 27/27 |
| p50 overall | 13.1 ms | **10.8 ms (−18%)** |
| p95 overall | 25.7 ms | **21.5 ms (−16%)** |
| Slowest p95 | Dashboard Overview 29.5 ms | Dashboard Overview ~24 ms |

Landed in `0943dc8` (async compression, parallel auth, RBAC cache, tenant-scoped BOM
guard), `95aa11f` (7 per-line `CafeInventoryConfig` N+1 loops → batched preloads),
`6cbf05a` (receipts → document storage adapter). Canonical suite 552/552 and the frozen
`vendorOrderLifecycle` suite 5/5 stayed green throughout.

⚠️ **Process lesson**: the repaired harness caught a 12-endpoint 500-regression that the
552-test suite missed (tests mock `findEffectiveRules`; `.lean()` had stripped the
`isCurrentlyEffective()` instance method `authorize()` calls). For auth/RBAC/serialization
changes, the 2xx-checking benchmark is the required gate — unit tests alone are not.

---

## 9. PR Review Checklist (paste into review)

- [ ] No `find()` without `limit`/aggregation; no query inside a loop (≤ 5 sequential RTTs)
- [ ] `.lean()` + `.select()` on reads; `Promise.all` for independent awaits
- [ ] Index declared for every new filter/sort field; search uses lowercased indexed fields
- [ ] No read-modify-`save()` for counters/balances; atomic ops or unique-index guard present
- [ ] No base64 binaries in JSON; no `*Sync` compression/zlib on new code paths
- [ ] Date-bounded `$match` for any report/metric; no O(n²) in-request algorithms
- [ ] Freezes intact (vendor lifecycle observables, Login 2.0, tokens.css, navigation)
- [ ] Endpoint added to perf audit script if it adds a heavy query

---

## 10. Deferred / Pending (tracked for later revisions of this file)

- ✅ Baseline p50/p95 recorded 2026-12-21 (§8) on small seeded data; re-measured after
  Tier 1 (p50 13.1 → 10.8 ms, p95 25.7 → 21.5 ms, 27/27 PASS). §7 budgets confirmed for
  regression purposes; scaled-data baseline still ⏳ (see §8 caveat).
- ✅ Tier 1 landed 2026-12-21: async compression, parallel session+user verification,
  RBAC read-through cache, tenant-scoped BOM idempotency guard (`0943dc8`); GRN /
  receiveOrder / incoming-inspection / vendor-bill-posting / approval-revalidation /
  cycle-count N+1 batching (`95aa11f`); receipts → `documentStorageAdapter` storage
  references (`6cbf05a`). `StockMovement.referenceId` field index already existed
  (verified — earlier "missing index" claim was wrong); those queries are now org-scoped.
- ⏳ Tier 2 (next revision): unbounded finds (`billController.js:1401`,
  `procurementController.js` list endpoints without `limit`), export base64
  (`reportController.js:3716`), `attendanceController.js` / `leaveReconciliationService.js`
  per-line loops, `inventoryController.js` count-posting read-modify-save → `$inc`,
  dashboard/report result caching (§4.1 TTLs from real traffic).
- ⏳ R02 index manifest applied in production → flip §1.3 dual-source rule to strict.
