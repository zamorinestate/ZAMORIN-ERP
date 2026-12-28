# ZAMORIN CAFÉ ERP — MASTER MENU & CONTROL INVENTORY (Part 6: Role Permission Matrix)
**STATUS: Documentation only. Zero fixes applied.**
**Source:** `docs/ZAMORIN_CAFE_ERP_COMPLETE_UI_UX_MASTER_SPECIFICATION.md` Section 16 + `frontend/src/js/navigation.js` (PRIMARY_MASTER_ONLY_ROUTES set).

---

## 6.1 Primary-Master-Only Routes (7 routes — blocked for Normal Master, CAFE_ADMIN, STAFF, VENDOR)

`passbook` | `ledger` | `payroll` | `revenue-share` | `org-identity` | `organisation-identity` | `mailops`

---

## 6.2 Role Permission Matrix (13 feature rows × 5 roles)

| Feature / Action | Primary Master | Owner | Cafe Operations (cafe_admin) | Staff | Vendor |
|---|---|---|---|---|---|
| View Multi-Café Financials | Full Access | Full Access | No Access (Local Only) | No Access | No Access |
| Execute POS Billing & Settlement | Full Access | Read-Only | Full Access | No Access | No Access |
| Cancel POS Items (Manager Override) | Full Access | Read-Only | With Supervisor PIN | No Access | No Access |
| Create & Update Menu Pricing | Full Access | Read-Only | Availability Only | No Access | No Access |
| Approve Purchase Orders (CAPEX/OPEX) | Full Access | Full Access | Local Requisitions | No Access | No Access |
| Record Inward Goods Receiving (GRN) | Full Access | Read-Only | Local Receiving | No Access | No Access |
| Open / Close Till & Print Z-Report | Full Access | Read-Only | Full Access | No Access | No Access |
| Safe Custody Cash Movements | Full Access | Read-Only | Drop Recording | No Access | No Access |
| Personal Ledger & Owner Account | Full Access | Full Access | No Access | No Access | No Access |
| Passbook & Bank Accounts | Full Access | Full Access | No Access | No Access | No Access |
| Process Payroll & Salary Slips | Full Access | Full Access | No Access | View Own Slips | No Access |
| Apply for Leave / Advances | Yes | Yes | Yes | Yes (Self Only) | No Access |
| Staff Attendance Punch Clock | Full Access | Read-Only | Team Roster | Self Punch Only | No Access |
| System Administration & Outlets | Full Access | Read-Only | No Access | No Access | No Access |
| Hardware Device Enrollment | Full Access | No Access | Local Stations | No Access | No Access |
| Access Trash Bin & Data Recovery | Full Access | No Access | No Access | No Access | No Access |
| View Supplier Purchase Orders | Full Access | Full Access | Local Orders | No Access | Issued To Self |
| View Delivery Receipts & Statements | Full Access | Full Access | Local Receipts | No Access | Issued To Self |

---

## 6.3 Route Allowance by Role (from `isRouteAllowed()` in navigation.js)

**Vendor (strict isolation):** vendor-dashboard, vendor-orders, vendor-deliveries, vendor-statements, vendor-profile, vendor-portal, profile/my-profile, settings/{profile,notifications,appearance,security,help,accessibility,privacy}

**STAFF URL blocks:** call-center, phone-orders, retail-cpg, cpg-invoice, emergency-terminal denied by URL

**STAFF settings subroutes allowed:** profile, security, devices, notifications, appearance, accessibility, language, help, privacy

**MASTER-only settings subroutes:** trash, data-recovery, admin, system-administration, templates

**OWNER operational drilldown (read-only):** dept-orders, inventory, procurement, expenses, customers

**Implicit routes all roles:** notifications, kiosk-attendance, staff-attendance, staff-leave, staff-payslips, staff-loans-advances, staff-documents, staff-settings, staff-home, announcements, employee-profile, emergency-terminal

**Implicit CAFE_ADMIN routes:** cafe-operator-signin, cafe-device-state, cafe-master-signin, cafe-device-enroll, cafe-terminal-welcome

**Route aliases:** devices↔cafe-ops-devices, tasks↔approvals, personal-ledger↔ledger, org-identity/organisation-identity↔admin, settings↔staff-settings

---

**End Part 6.**