# Zamorin Café ERP — Core Agent Rules & Architectural Freezes

This document establishes the mandatory, locked architectural constraints for the Zamorin Café ERP project. All AI agents, contributors, and scripts working in this repository must strictly adhere to these rules without exception.

## Permanent Design & Workflow Freezes

1. **Vendor Procurement & Order Verification Lifecycle**:
   - **Rule File**: [.agents/rules/vendor_order_lifecycle_freeze.md](file:///.agents/rules/vendor_order_lifecycle_freeze.md)
   - **Directive**: The end-to-end lifecycle between Café Staff (Cashier / Café Admin) and Master (Primary & Normal Master) is **permanently locked**.
   - **Key Guarantees**:
     - Cashier order request creation with Same Day (Today) / Next Day (Tomorrow) timing.
     - Arriving delivery physical counting with automatic shortage calculation and mandatory discrepancy reasons.
     - Vendor bill and receipt submission in PDF or JPEG/PNG format.
     - Dual immediate automatic actions on GRN verification submission:
       1. Instant auto-inventory addition to `CafeInventoryConfig`, `StockMovement`, and `InventoryLot` (keeping stock live and responsive).
       2. Instant Master review notification and transition to `VERIFIED_PENDING_MASTER_APPROVAL`.
     - Master approval and direct bill download (`📥 Download Vendor Bill for Accounts`) for Accounts payable handoff.
     - Edit tracking before and after approval (`✏️ X edits pre-approval | ⚠️ Y edits post-approval`). Any edit after Master approval automatically revokes approval and mandates Master re-approval.
   - **Non-Negotiable Constraint**: Even if consolidated options, new screens, or bulk actions are introduced tomorrow or in future iterations, this foundational workflow and every single one of its guarantees **MUST REMAIN AS-IS AND UNTOUCHED**.

2. **Auth & Login Page 2.0 Design Freeze**:
   - **Rule File**: [.agents/rules/auth_design_freeze.md](file:///.agents/rules/auth_design_freeze.md)
   - **Directive**: The visual layout, styling, dimensions, card size, and branding of Login 2.0 (`frontend/src/js/pages/login2.js`, `frontend/src/styles/login2.css`) are strictly finalized and frozen. Zero modifications permitted.

3. **Performance Optimization & Complexity Rules**:
   - **Rule File**: [.agents/rules/performance_optimization.md](file:///.agents/rules/performance_optimization.md)
   - **Directive**: All new or modified code must follow the mandatory performance rules: bounded queries (pagination/aggregation, never unbounded `find()`), `.lean()` + projections, batched DB access (≤ 5 sequential roundtrips per handler, no queries in loops), atomic writes for counters/balances, indexed sort/search fields, no base64 binaries in JSON, date-bounded report queries, and the per-endpoint complexity budgets in §7 of the rule file.
   - **Freeze Interplay**: These rules never override the vendor lifecycle or Login 2.0 freezes — optimization may change *how* data is fetched/batched, never the frozen workflow guarantees or visuals.
   - **Status**: v1.1 — Tier 0 (perf harness repaired, p50/p95 baseline recorded) and Tier 1 (async compression, parallel auth, RBAC cache, N+1 batching, receipt storage) landed 2026-12-21; p50 13.1 → 10.8 ms, p95 25.7 → 21.5 ms, 27/27 endpoints PASS. Items still marked ⏳ await scaled-data validation / Tier 2; all other rules are in force immediately.

4. **General System Constraints**:
   - Zero Kitchen Display System (KDS) files or tickets (strictly excluded by user mandate).
   - Core design tokens (`tokens.css`) and navigation topology across all five windows must remain preserved.
