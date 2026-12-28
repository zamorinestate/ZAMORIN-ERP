# Zamorin Cafe ERP — Role Navigation Reference

**Source:** `frontend/src/js/navigation.js`  
**Purpose:** Single source of truth for what each role sees in the sidebar, which routes they can navigate to, and where access controls live. Use this during frontend restructuring so the frozen five-window topology is preserved exactly.

---

## 1. Roles defined

| Role constant | Value | Display label | Persona |
|---|---|---|---|
| `ROLES.MASTER` | `'master'` | Primary Master | Full enterprise control |
| `ROLES.OWNER` | `'owner'` | Owner Portal | Strategic governance |
| `ROLES.CAFE_ADMIN` | `'cafe_admin'` | Cafe Operations | Cafe-owned trusted device workspace |
| `ROLES.STAFF` | `'staff'` | Staff | Self-service only |
| `ROLES.VENDOR` | `'vendor'` | Vendor Portal | Strictly read-only supplier portal |

**Decommissioned:** `NORMAL_MASTER` — fails closed with `403 ROLE_RETIRED`. Non-primary masters are blocked from all routes.

---

## 2. Navigation items per role (exact from `navigation.js`)

### MASTER — Primary Master (full access)

Group: COMMAND
- `dashboard` — Command Centre

Group: OPERATIONS
- `pos` — POS & Billing
- `channels` — Channels & Front Service
- `approvals` — Tasks & Oversight
- `attendance` — Attendance & Shifts
- `dept-orders` — Department Orders
- `inventory` — Inventory
- `procurement` — Procurement
- `assets` — Assets & Maintenance
- `quality` — Quality & Compliance
- `mailops` — MailOps Communications (`primaryMasterOnly: true`)

Group: PEOPLE
- `employees` — Employees
- `staff-home` — Staff Self-Service
- `payroll` — Payroll & Payslips (`primaryMasterOnly: true`)

Group: FINANCE
- `bills` — Bills & Receipts
- `expenses` — Expenses
- `sales-cash` — Sales & Cash Book
- `finance` — Finance & Accounts
- `passbook` — Passbook & Treasury (`primaryMasterOnly: true`)
- `ledger` — Personal Ledger & Owner Account (`primaryMasterOnly: true`)

Group: COMMERCIAL
- `customers` — Customers & Loyalty
- `menu` — Menu Management
- `vendors` — Vendors
- `revenue-share` — Revenue Share & Outlets (`primaryMasterOnly: true`)

Group: INSIGHTS
- `reports` — Reports & Analytics
- `forecasts-insights` — Forecasts & Insights
- `portfolio-governance` — Portfolio Governance

Group: ADMINISTRATION
- `admin` — Administration
- `onboarding-migration` — Onboarding & Migration

Group: SYSTEM
- `cafe-ops-devices` — Devices & Sessions
- `system-health` — System Health & Ops
- `settings` — Settings

---

### OWNER — Owner Portal

Group: COMMAND
- `dashboard` — Overview

Group: OPERATIONS
- `approvals` — Tasks & Oversight
- `owner-food-safety` — Food Safety & Recall
- `owner-complaints` — Complaints & Recovery

Group: GOVERNANCE
- `owner-risk-audit` — Risk, Audit & Fraud Control
- `owner-planning` — Planning, Budget & CAPEX
- `owner-compliance` — Compliance, Licence & Insurance
- `owner-supplier-intelligence` — Supplier & Procurement Intelligence
- `owner-academy` — SOP, Training & Academy
- `owner-asset-reliability` — Asset Reliability & Maintenance
- `owner-privacy-cyber` — Privacy & Cybersecurity
- `owner-bcdr` — Continuity & Disaster Recovery
- `owner-master-data` — Master Data Governance
- `owner-governance-delegation` — Corporate Governance & Delegation

Group: OPERATIONS (READ-ONLY)
- `owner-drilldown-dept-orders` — Department Orders (Read-Only) → route: `dept-orders`
- `owner-drilldown-inventory` — Inventory (Read-Only) → route: `inventory`
- `owner-drilldown-procurement` — Procurement (Read-Only) → route: `procurement`
- `owner-drilldown-expenses` — Expenses (Read-Only) → route: `expenses`
- `owner-drilldown-customers` — Customers (Read-Only) → route: `customers`
- `owner-channels` — Channels & Tables (Read-Only) → route: `channels`

Group: COMMERCIAL
- `owner-menu-pricing` — Menu Engineering & Pricing
- `owner-customer-loyalty` — Customer & Loyalty Intelligence

Group: FINANCE
- `bills` — Bills & Receipts
- `sales-cash` — Sales & Cash Book
- `finance` — Finance Summary
- `passbook` — Passbook & Treasury
- `ledger` — Personal Ledger & Owner Account

Group: PEOPLE
- `employees` — Employees
- `attendance` — Attendance & Shifts
- `payroll` — Payroll & Payslips

Group: INSIGHTS
- `performance` — Café Performance
- `reports` — Reports
- `forecasts-insights` — Forecasts & Insights
- `portfolio-governance` — Portfolio Governance
- `onboarding-migration` — Onboarding & Migration

Group: SYSTEM
- `system-health` — System Health & Ops
- `settings` — Settings

---

### CAFE_ADMIN — Cafe Operations

Group: COMMAND
- `dashboard` — Cafe Operations Dashboard

Group: OPERATIONS
- `pos` — POS & Billing
- `channels` — Channels & Front Service
- `attendance` — Attendance & Shifts
- `dept-orders` — Department Orders
- `inventory` — Inventory
- `procurement` — Procurement
- `assets` — Assets & Maintenance
- `quality` — Quality & Compliance

Group: PEOPLE
- `employees` — Café Staff Team

Group: FINANCE
- `expenses` — Expenses
- `sales-cash` — Sales & Cash

Group: COMMERCIAL
- `customers` — Customers & Loyalty
- `menu` — Menu & Availability
- `vendors` — Vendors & Catalogue

Group: INSIGHTS
- `reports` — Reports (this café)
- `forecasts-insights` — Forecasts & Insights
- `tasks` — Action Centre

Group: SYSTEM
- `cafe-ops-devices` — Devices & Sessions
- `settings` — Settings

---

### STAFF — Staff Self-Service

Group: COMMAND
- `home` — Home → route: `staff-home`
- `announcements` — Announcements

Group: SELF
- `attendance` — My Attendance → route: `staff-attendance`
- `leave` — My Leave → route: `staff-leave`
- `payslips` — My Payslips → route: `staff-payslips`
- `loans` — My Loans & Advances → route: `staff-loans-advances`
- `documents` — My Documents → route: `staff-documents`

Group: SYSTEM
- `settings` — Settings → route: `staff-settings`

---

### VENDOR — Vendor Portal (strictly read-only)

Group: PORTAL
- `vendor-dashboard` — Supplier Overview
- `vendor-profile` — Business Profile

Group: PURCHASING
- `vendor-orders` — Issued Orders
- `vendor-deliveries` — Delivery Receipts

Group: FINANCE
- `vendor-statements` — Account Statements

---

## 3. Route allowlist rules (`isRouteAllowed` in `navigation.js`)

### Vendor strict isolation
Vendor roles are restricted to these routes only:
```
vendor-dashboard, vendor-orders, vendor-deliveries, vendor-statements, vendor-profile, vendor-portal
```
Plus `profile`, `my-profile`, and limited `settings/` subroutes (profile, notifications, appearance, security, help, accessibility, privacy). All other routes return `false`.

### STAFF URL blocks
STAFF is explicitly denied these routes even if typed manually:
```
call-center, phone-orders, retail-cpg, cpg-invoice, emergency-terminal
```

### Primary Master universal access
If `role === MASTER && isPrimaryMaster === true` → every route is allowed.

### Normal Master decommissioned
If `role === MASTER && isPrimaryMaster !== true` → all routes denied (`__blocked__`).

### Settings subroute restrictions
- `trash`, `data-recovery`, `admin`, `system-administration`, `templates` → MASTER only
- All other settings subroutes → all authenticated roles (STAFF limited to: profile, security, devices, notifications, appearance, accessibility, language, help, privacy)

### OWNER operational drill-down
OWNER can access these operational routes (read-only):
```
dept-orders, inventory, procurement, expenses, customers
```

### Route aliases (bidirectional)
```
devices ↔ cafe-ops-devices
tasks ↔ approvals
personal-ledger ↔ ledger
org-identity ↔ organisation-identity ↔ admin
settings ↔ staff-settings
```

---

## 4. Primary Master–only routes

These routes are exclusively accessible to Primary Master (for MASTER role):
```
passbook, ledger, payroll, revenue-share, org-identity, organisation-identity, mailops
```

---

## 5. Implicit routes (not in sidebar but accessible)

### All authenticated non-vendor roles
```
notifications, kiosk-attendance, staff-attendance, staff-leave, staff-payslips,
staff-loans-advances, staff-documents, staff-settings, staff-home, announcements,
employee-profile, emergency-terminal, waiter, captain, qr, qr-order,
token-display, pickup-display, dual-screen, customer-screen, menu-board,
digital-signage, call-center, phone-orders, retail-cpg, cpg-invoice
```
*Note: STAFF is blocked from call-center, phone-orders, retail-cpg, cpg-invoice, emergency-terminal despite being in this list.*

### CAFE_ADMIN auth-context routes
```
cafe-operator-signin, cafe-device-state, cafe-master-signin, cafe-device-enroll, cafe-terminal-welcome
```

---

## 6. Backend enforcement (the real, non-bypassable gate)

Frontend navigation is **UX-only**. Every backend route is guarded by:

1. `authenticate` middleware — verifies JWT/session, attaches `request.auth` (userId, role, organisationId, cafeIds).
2. `authorize('PERMISSION', { allowedRoles: [...] })` — checks role against required roles; returns `403` if not allowed.

Example from `backend/src/routes/procurementRoutes.js`:
```js
router.use(authenticate);
router.use(attachDeviceContext);

router.post('/orders',
  authorize('PROCUREMENT_WRITE', { allowedRoles: ['MASTER', 'CAFE_ADMIN'] }),
  createOrder
);
```

### Vendor Portal extra guard
`backend/src/routes/vendorPortalRoutes.js` — every route uses `authenticate` + `requireVendor`; a wildcard blocks all mutations (POST/PUT/DELETE/PATCH). GET only.

### Key middleware files
| File | Purpose |
|---|---|
| `backend/src/middleware/authenticate.js` | Session/token verification |
| `backend/src/middleware/authorize.js` | Role-based endpoint authorization |
| `backend/src/middleware/deviceContext.js` | Device/cafe context for cafe ops flows |
| `backend/src/middleware/errorHandler.js` | Central error formatting |

---

## 7. Files to preserve during frontend restructure

| File | Why it's frozen / critical |
|---|---|
| `frontend/src/js/navigation.js` | Defines `ROLES`, `NAVIGATION`, `isRouteAllowed()`, `PRIMARY_MASTER_ONLY_ROUTES` — the five-window topology is architecturally frozen |
| `frontend/src/js/router.js` | `navigate()` calls `isRouteAllowed()` before rendering; role-specific blocks in `renderPage()` switch |
| `frontend/src/js/apiClient.js` | Attaches Bearer tokens, device IDs, cafe-ops tokens to every API call |
| `frontend/src/js/pages/login2.js` | Login 2.0 visuals are architecturally frozen |
| `frontend/src/styles/login2.css` | Login 2.0 styling is architecturally frozen |
| `frontend/src/styles/tokens.css` | Core design tokens are frozen |
| `backend/src/middleware/authenticate.js` | Server-side auth enforcement |
| `backend/src/middleware/authorize.js` | Server-side role enforcement |

---

## 8. Quick checklist before restructuring

- [ ] Do not add, remove, or rename any route in `NAVIGATION` per role
- [ ] Do not change `isRouteAllowed()` logic
- [ ] Do not change `PRIMARY_MASTER_ONLY_ROUTES`
- [ ] Do not modify Login 2.0 (`login2.js`, `login2.css`)
- [ ] Do not modify `tokens.css`
- [ ] Keep Vendor Portal read-only (backend `vendorPortalRoutes.js` unchanged)
- [ ] Keep Normal Master decommissioned (`403 ROLE_RETIRED`)
- [ ] If you move page files, update imports in `router.js` and run `node frontend/verifyRouterImports.mjs`
