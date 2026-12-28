# ZAMORIN CAFÉ ERP — MASTER MENU & CONTROL INVENTORY (Part 6b: Backend API Endpoints)
**STATUS: Documentation only. Zero fixes applied.**
**Source:** `docs/ZAMORIN_CAFE_ERP_COMPLETE_UI_UX_MASTER_SPECIFICATION.md` Section 17.  
All endpoints under `/api/v1/*`, serviced across 77 route controller modules. Express 5 + Mongoose, CommonJS.

---

## 1. Authentication & Session Services

- POST /api/v1/auth/login — Primary credential auth (returns JWT Bearer + refresh token)
- POST /api/v1/auth/mfa/verify — Verify 6-digit TOTP challenge code
- POST /api/v1/auth/logout — Session revocation + token blacklisting in Redis
- GET /api/v1/auth/me — Bootstraps session state, permissions, display name, avatar
- POST /api/v1/cafe-operations/operator/signin — Fast cashier PIN sign-in for registered station
- POST /api/v1/cafe-operations/operator/signin-master — Master on-premise emergency supervisor override

---

## 2. POS, Bills & Channels

- POST /api/v1/pos/order — Create or update active table order ticket
- POST /api/v1/pos/kot — Generate Kitchen Order Ticket + trigger print dispatch
- POST /api/v1/pos/cancel-item — Item cancellation with supervisor PIN audit
- POST /api/v1/pos/settle — Tender settlement, tax calculation, bill closure
- GET /api/v1/bills — Query bill history (filters: date, cafeId, tender, billNo)
- GET /api/v1/channels/tables — Live dining room floor plan + table occupancy status
- POST /api/v1/pos/sync-offline — Flush offline orders (chronological, idempotent)

---

## 3. Inventory & Recipes

- GET /api/v1/inventory/items — Stock balance list per outlet with low-stock warnings
- POST /api/v1/inventory/adjust — Manual stock adjustment with reason logging
- POST /api/v1/inventory/transfer — Inter-cafe stock transfer dispatch + receipt
- GET /api/v1/menu/items — Menu catalogue with variants + modifiers
- POST /api/v1/menu/items/toggle-availability — 86-ing menu item availability per café

---

## 4. Procurement & Vendors

- GET /api/v1/procurement/orders — List purchase orders
- POST /api/v1/procurement/orders — Draft or issue new purchase order
- POST /api/v1/procurement/orders/:id/approve — Master/Owner authorization of PO
- POST /api/v1/procurement/inward — Inward Goods Receipt (GRN) verification
- GET /api/v1/vendor-portal/dashboard — Vendor self-service portal overview
- GET /api/v1/vendor-portal/orders — Orders issued to authenticated vendor
- GET /api/v1/vendor-portal/statements — Outstanding payables + payment history

---

## 5. Finance, Ledgers & Treasury

- GET /api/v1/cash/daily-book — Current daily cash book + till balances
- POST /api/v1/cash/safe-custody-drop — Cash drop from counter till to safe custody
- POST /api/v1/cash/bank-deposit — Record cash deposit into bank account
- GET /api/v1/passbook/summary — Bank accounts balance + physical ledger reconciliation
- GET /api/v1/personal-ledger/summary — Owner personal account + capital drawings
- GET /api/v1/revenue-share/summary — Franchise + outlet royalty calculations

---

## 6. Staff, Shifts & Payroll

- POST /api/v1/shifts/clock-in — Staff punch in with geofence validation
- POST /api/v1/shifts/clock-out — Staff punch out with break duration deduction
- GET /api/v1/leave/requests — Leave application queue + balance tracker
- GET /api/v1/payroll/runs — Monthly payroll calculation register
- GET /api/v1/payroll/payslips/:id — Generate authenticated payslip PDF

---

## 7. Owner Governance Services (12 modules)

Dedicated REST APIs for: ownerFoodSafetyRoutes, ownerRiskAuditRoutes, ownerPlanningRoutes, ownerComplianceRoutes, ownerSupplierIntelligenceRoutes, ownerAcademyRoutes, ownerAssetReliabilityRoutes, ownerPrivacyCyberRoutes, ownerBcdrRoutes, ownerMasterDataRoutes, ownerComplaintsRoutes, ownerGovernanceDelegationRoutes

---

## 8. Additional frontend-invoked endpoints (observed in page code)

- /api/v1/cafe-ops/devices/enroll — Device station enrollment (cafeDeviceEnroll.js)
- /api/v1/auth/mfa/verify — MFA verify (cafeMasterSignIn.js)
- /api/v1/cafes/public-list — Public cafe list for login context selector (login2.js)

---

**Total route modules: 77** (backend `src/routes/`)
**End Part 6b.**