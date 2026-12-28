# ZAMORIN CAFÉ ERP — MASTER MENU & CONTROL INVENTORY
**STATUS: Documentation only. Zero fixes applied in this pass.**  
**Source of truth:** `frontend/src/js/router.js`, `frontend/src/js/navigation.js`, `frontend/src/js/pages/`, `docs/ZAMORIN_CAFE_ERP_COMPLETE_UI_UX_MASTER_SPECIFICATION.md`, `docs/ui_control_inventory.json`  
**Persona topology (locked):** Primary MASTER, OWNER, CAFE_ADMIN (Cafe Operations), STAFF, VENDOR (read-only). Normal Master decommissioned (403 ROLE_RETIRED). KDS excluded.

---

## SECTION 1 — ROUTE & ROLE NAVIGATION INVENTORY

### 1.1 Five Authorized Windows & Route Groups

| Window | Role Key | Sidebar Label | Groups |
|--------|----------|---------------|--------|
| Primary Master Window | `master` | Primary Master | COMMAND, OPERATIONS, PEOPLE, FINANCE, COMMERCIAL, INSIGHTS, ADMINISTRATION, SYSTEM |
| Owner Window | `owner` | Owner Portal | COMMAND, OPERATIONS, GOVERNANCE, COMMERCIAL, INSIGHTS, PEOPLE, FINANCE, SYSTEM |
| Café Operations Window | `cafe_admin` | Cafe Operations | COMMAND, OPERATIONS, PEOPLE, FINANCE, COMMERCIAL, INSIGHTS, SYSTEM |
| Staff Window | `staff` | Staff Self-Service | COMMAND, SELF, SYSTEM |
| Vendor Window | `vendor` | Vendor Portal | PORTAL, PURCHASING, FINANCE |

### 1.2 Primary Master Navigation Items (PRIMARY_MASTER_ITEMS — 32 items)

| Group | ID | Label | Route | Note |
|-------|----|-------|-------|------|
| COMMAND | dashboard | Command Centre | dashboard | |
| OPERATIONS | pos | POS & Billing | pos | |
| OPERATIONS | channels | Channels & Front Service | channels | |
| OPERATIONS | approvals | Tasks & Oversight | approvals | |
| OPERATIONS | attendance | Attendance & Shifts | attendance | |
| OPERATIONS | dept-orders | Department Orders | dept-orders | |
| OPERATIONS | inventory | Inventory | inventory | |
| OPERATIONS | procurement | Procurement | procurement | |
| OPERATIONS | assets | Assets & Maintenance | assets | |
| OPERATIONS | quality | Quality & Compliance | quality | |
| OPERATIONS | mailops | MailOps Communications | mailops | primaryMasterOnly |
| PEOPLE | employees | Employees | employees | |
| PEOPLE | staff-home | Staff Self-Service | staff-home | |
| PEOPLE | payroll | Payroll & Payslips | payroll | primaryMasterOnly |
| FINANCE | bills | Bills & Receipts | bills | |
| FINANCE | expenses | Expenses | expenses | |
| FINANCE | sales-cash | Sales & Cash Book | sales-cash | |
| FINANCE | finance | Finance & Accounts | finance | |
| FINANCE | passbook | Passbook & Treasury | passbook | primaryMasterOnly |
| FINANCE | ledger | Personal Ledger & Owner Account | ledger | primaryMasterOnly |
| COMMERCIAL | customers | Customers & Loyalty | customers | |
| COMMERCIAL | menu | Menu Management | menu | |
| COMMERCIAL | vendors | Vendors | vendors | |
| COMMERCIAL | revenue-share | Revenue Share & Outlets | revenue-share | primaryMasterOnly |
| INSIGHTS | reports | Reports & Analytics | reports | |
| INSIGHTS | forecasts-insights | Forecasts & Insights | forecasts-insights | |
| INSIGHTS | portfolio-governance | Portfolio Governance | portfolio-governance | |
| ADMINISTRATION | admin | Administration | admin | |
| ADMINISTRATION | onboarding-migration | Onboarding & Migration | onboarding-migration | |
| SYSTEM | cafe-ops-devices | Devices & Sessions | cafe-ops-devices | |
| SYSTEM | system-health | System Health & Ops | system-health | |
| SYSTEM | settings | Settings | settings | |

### 1.3 Owner Navigation Items (33 items)

| Group | ID | Label | Route | Note |
|-------|----|-------|-------|------|
| COMMAND | dashboard | Overview | dashboard | |
| OPERATIONS | approvals | Tasks & Oversight | approvals | |
| OPERATIONS | owner-food-safety | Food Safety & Recall | owner-food-safety | |
| GOVERNANCE | owner-risk-audit | Risk, Audit & Fraud Control | owner-risk-audit | |
| GOVERNANCE | owner-planning | Planning, Budget & CAPEX | owner-planning | |
| GOVERNANCE | owner-compliance | Compliance, Licence & Insurance | owner-compliance | |
| GOVERNANCE | owner-supplier-intelligence | Supplier & Procurement Intelligence | owner-supplier-intelligence | |
| GOVERNANCE | owner-academy | SOP, Training & Academy | owner-academy | |
| GOVERNANCE | owner-asset-reliability | Asset Reliability & Maintenance | owner-asset-reliability | |
| GOVERNANCE | owner-privacy-cyber | Privacy & Cybersecurity | owner-privacy-cyber | |
| GOVERNANCE | owner-bcdr | Continuity & Disaster Recovery | owner-bcdr | |
| GOVERNANCE | owner-master-data | Master Data Governance | owner-master-data | |
| OPERATIONS | owner-complaints | Complaints & Recovery | owner-complaints | |
| COMMERCIAL | owner-menu-pricing | Menu Engineering & Pricing | owner-menu-pricing | |
| COMMERCIAL | owner-customer-loyalty | Customer & Loyalty Intelligence | owner-customer-loyalty | |
| OPERATIONS | owner-utilities-waste | Utilities, Waste & Energy | owner-utilities-waste | |
| GOVERNANCE | owner-governance-delegation | Corporate Governance & Delegation | owner-governance-delegation | |
| OPERATIONS (READ-ONLY) | owner-drilldown-dept-orders | Department Orders (Read-Only) | dept-orders | |
| OPERATIONS (READ-ONLY) | owner-drilldown-inventory | Inventory (Read-Only) | inventory | |
| OPERATIONS (READ-ONLY) | owner-drilldown-procurement | Procurement (Read-Only) | procurement | |
| OPERATIONS (READ-ONLY) | owner-drilldown-expenses | Expenses (Read-Only) | expenses | |
| OPERATIONS (READ-ONLY) | owner-drilldown-customers | Customers (Read-Only) | customers | |
| COMMERCIAL | owner-channels | Channels & Tables (Read-Only) | channels | |
| FINANCE | bills | Bills & Receipts | bills | |
| FINANCE | sales-cash | Sales & Cash Book | sales-cash | |
| INSIGHTS | performance | Café Performance | performance | |
| PEOPLE | employees | Employees | employees | |
| PEOPLE | attendance | Attendance & Shifts | attendance | |
| FINANCE | finance | Finance Summary | finance | |
| FINANCE | passbook | Passbook & Treasury | passbook | |
| FINANCE | ledger | Personal Ledger & Owner Account | ledger | |
| PEOPLE | payroll | Payroll & Payslips | payroll | |
| COMMERCIAL | revenue-share | Revenue Share & Outlets | revenue-share | |
| INSIGHTS | reports | Reports | reports | |
| INSIGHTS | forecasts-insights | Forecasts & Insights | forecasts-insights | |
| INSIGHTS | portfolio-governance | Portfolio Governance | portfolio-governance | |
| INSIGHTS | onboarding-migration | Onboarding & Migration | onboarding-migration | |
| SYSTEM | system-health | System Health & Ops | system-health | |
| SYSTEM | settings | Settings | settings | |

### 1.4 CAFE_ADMIN (Cafe Operations) Navigation Items (22 items)

| Group | ID | Label | Route | Note |
|-------|----|-------|-------|------|
| COMMAND | dashboard | Cafe Operations Dashboard | dashboard | |
| OPERATIONS | pos | POS & Billing | pos | |
| OPERATIONS | channels | Channels & Front Service | channels | |
| OPERATIONS | attendance | Attendance & Shifts | attendance | |
| OPERATIONS | dept-orders | Department Orders | dept-orders | |
| OPERATIONS | inventory | Inventory | inventory | |
| OPERATIONS | procurement | Procurement | procurement | |
| OPERATIONS | assets | Assets & Maintenance | assets | |
| OPERATIONS | quality | Quality & Compliance | quality | |
| PEOPLE | employees | Café Staff Team | employees | |
| FINANCE | expenses | Expenses | expenses | |
| FINANCE | sales-cash | Sales & Cash | sales-cash | |
| COMMERCIAL | customers | Customers & Loyalty | customers | |
| COMMERCIAL | menu | Menu & Availability | menu | |
| COMMERCIAL | vendors | Vendors & Catalogue | vendors | |
| INSIGHTS | reports | Reports (this café) | reports | |
| INSIGHTS | forecasts-insights | Forecasts & Insights | forecasts-insights | |
| INSIGHTS | tasks | Action Centre | tasks | |
| SYSTEM | cafe-ops-devices | Devices & Sessions | cafe-ops-devices | |
| SYSTEM | settings | Settings | settings | |

### 1.5 STAFF Navigation Items (8 items)

| Group | ID | Label | Route | Note |
|-------|----|-------|-------|------|
| COMMAND | home | Home | staff-home | |
| COMMAND | announcements | Announcements | announcements | |
| SELF | attendance | My Attendance | staff-attendance | |
| SELF | leave | My Leave | staff-leave | |
| SELF | payslips | My Payslips | staff-payslips | |
| SELF | loans | My Loans & Advances | staff-loans-advances | |
| SELF | documents | My Documents | staff-documents | |
| SYSTEM | settings | Settings | staff-settings | |

### 1.6 VENDOR Navigation Items (5 items)

| Group | ID | Label | Route | Note |
|-------|----|-------|-------|------|
| PORTAL | vendor-dashboard | Supplier Overview | vendor-dashboard | |
| PURCHASING | vendor-orders | Issued Orders | vendor-orders | |
| PURCHASING | vendor-deliveries | Delivery Receipts | vendor-deliveries | |
| FINANCE | vendor-statements | Account Statements | vendor-statements | |
| PORTAL | vendor-profile | Business Profile | vendor-profile | |

### 1.7 Primary-Master-Only Routes (Set — 7 routes)

`passbook`, `ledger`, `payroll`, `revenue-share`, `org-identity`, `organisation-identity`, `mailops`

### 1.8 Implicit Routes — All Authenticated Users (12 routes)

`notifications`, `kiosk-attendance`, `staff-attendance`, `staff-leave`, `staff-payslips`, `staff-loans-advances`, `staff-documents`, `staff-settings`, `staff-home`, `announcements`, `employee-profile`, `emergency-terminal`

### 1.9 Implicit Routes — Terminal / Operational (15 routes)

`waiter`, `captain`, `qr`, `qr-order`, `token-display`, `pickup-display`, `dual-screen`, `customer-screen`, `menu-board`, `digital-signage`, `call-center`, `phone-orders`, `retail-cpg`, `cpg-invoice`

### 1.10 Implicit Routes — CAFE_ADMIN Auth-Context (4 routes)

`cafe-operator-signin`, `cafe-device-state`, `cafe-master-signin`, `cafe-device-enroll`, `cafe-terminal-welcome`

### 1.11 All 127 Unique Hash Routes (canonical list)

`academy`, `admin`, `announcements`, `approvals`, `asset-reliability`, `assets`, `attendance`, `attendance-qr-scanner`, `bcdr`, `bills`, `c`, `cafe`, `cafe-access`, `cafe-device-enroll`, `cafe-device-state`, `cafe-gateway`, `cafe-master-signin`, `cafe-operator-signin`, `cafe-ops-devices`, `cafe-terminal-welcome`, `call-center`, `captain`, `channels`, `channels-front-service`, `complaints`, `compliance`, `cpg-invoice`, `customer-loyalty`, `customer-screen`, `customers`, `dashboard`, `department-orders`, `dept-orders`, `devices`, `digital-signage`, `dual-screen`, `emergency-terminal`, `employee-profile`, `employees`, `employment`, `expenses`, `finance`, `food-safety`, `forecasts`, `forecasts-insights`, `governance-delegation`, `integration-scope`, `inventory`, `kiosk-attendance`, `ledger`, `mailops`, `master-data`, `menu`, `menu-board`, `menu-pricing`, `my-employment`, `my-profile`, `not-built`, `notifications`, `onboarding`, `onboarding-migration`, `ops`, `org-identity`, `organisation-identity`, `owner-academy`, `owner-asset-reliability`, `owner-bcdr`, `owner-complaints`, `owner-compliance`, `owner-customer-loyalty`, `owner-food-safety`, `owner-governance-delegation`, `owner-master-data`, `owner-menu-pricing`, `owner-planning`, `owner-privacy-cyber`, `owner-risk-audit`, `owner-supplier-intelligence`, `owner-utilities-waste`, `passbook`, `passbook-treasury`, `payroll`, `performance`, `personal-ledger`, `phone-orders`, `pickup-display`, `planning`, `portfolio`, `portfolio-governance`, `pos`, `privacy-cyber`, `procurement`, `profile`, `qr`, `qr-order`, `quality`, `reports`, `reservations`, `retail-cpg`, `revenue-share`, `risk-audit`, `sales-cash`, `settings`, `staff-attendance`, `staff-documents`, `staff-home`, `staff-leave`, `staff-loans`, `staff-loans-advances`, `staff-payslips`, `staff-settings`, `supplier-intelligence`, `system-health`, `tables`, `tasks`, `templates-migration`, `token-display`, `trash`, `utilities-waste`, `vendor-dashboard`, `vendor-deliveries`, `vendor-orders`, `vendor-portal`, `vendor-profile`, `vendor-statements`, `vendors`, `waiter`

---

## SECTION 2 — SETTINGS SUB-SECTIONS (18 sections)

From `router.js` sectionMap (lines 259-301): profile, my-profile, employment, my-employment, access, my-access, delegation, delegations, security, security-settings, devices, sessions, recovery, account-recovery, notifications, notification-preferences, language, language-region, appearance, themes, accessibility, a11y, workspace, navigation-workspace, privacy, privacy-data, connected, connected-apps, updates, app-updates, releases, version-updates, help, diagnostics, help-diagnostics, trash, data-recovery, admin, system-administration, templates, cafe-templates.

Canonical 18 settings sections (from inventory summary): profile, employment, access, delegation, security, devices, recovery, notifications, language, appearance, accessibility, workspace, privacy, connected, updates, help, trash, admin.

---

**Section complete. Ready for Section 3 (Page Module Control Census by file) in the next piece.**