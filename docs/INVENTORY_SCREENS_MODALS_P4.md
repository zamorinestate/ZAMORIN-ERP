# ZAMORIN CAFÉ ERP — MASTER MENU & CONTROL INVENTORY (Part 8e: Payroll, Staff Self-Service, Owner Modules, Vendor Portal, Terminal/Auth, Settings)
**STATUS: Documentation only. Zero fixes applied.**
**Source:** `docs/ZAMORIN_CAFE_ERP_COMPLETE_UI_UX_MASTER_SPECIFICATION.md` Section 12 + page code.

---

## 9.14 Payroll (payrollManagement.js — 1,556 lines | payrollPayslips.js — 1,005 lines)

Buttons: Sync Payroll Data, View Integrity Cert, tab toggles, View All Runs, Payslips, Calculate, Submit, Approve, Issue, Record Pay, Void, Audit Trace, Export NEFT Format, Edit draft, Cancel edit, Save/Add payslip, Refresh, Close, Retry

Payslip buttons: View Statement, Open Payslip 360°, Download PDF, View Detailed Component Comparison, Print/Download, Print Statutory Form V, Download Tax Computation, Download Form No. 130, Download Form 16, View Passbook, Raise Payroll Inquiry, Close

Payroll inputs: search field (payslips), query subject, query period, query category
Payroll selects: year (All Years/FY 2026-27/FY 2025-26), status (All/Paid/Issued), category (Overtime Calculation/Attendance LOP/TDS Clarification/Loan Advance Deduction/General Salary)

---

## 9.15 Staff Self-Service

### Staff Home (staffHome.js — 1,216 lines, 33 buttons)
Buttons: Schedule Request, Toggle Privacy, Check Out, View Timesheet, Check In, Resolve, View Full Weekly Schedule, Apply Leave, Regularize Punch, Review Timecard, My Payslips, Request Advance, Upload Document, Full Roster
Inputs: schedule date, advance amount, doc file, doc expiry
Selects: employee switcher, problem category (Attendance/Shift/Leave/Payslip/App Hardware/Other), schedule request type, schedule pref time, advance type, advance instalments, doc category

### Staff Attendance (staffAttendance.js)
### Staff Leave (staffLeave.js — 1,128 lines, 17 buttons)
Buttons: tab toggles, Submit Leave Request, View All, Withdraw, calendar prev/next, Details, Cancel, Export CSV, Print Full Statement, Done & Return, modal close
Inputs: start date, end date, half-day radios, file upload
Selects: leave type (Casual/Sick/Earned/Comp-off/Restricted/LWP with balances), status filter (All/Pending/Approved/Rejected)

### Staff Loans & Advances (staffLoansAdvances.js — 1,239 lines, 32 buttons)
Buttons: Toggle Privacy, Request Loan, Request Advance, tab toggles, Loan 360 Details, Early Settlement Quote, Request Deferment, View All, Withdraw, View 360, Settlement Quote, Print Schedule, View Payslip, Details, Withdraw
Inputs: loan amount, renewal amount, advance amount
Selects: tenure (3/6/12/18/24 Months), category (General Welfare/Medical Emergency/Education), tenure modal (6/12/18/24 Months)

### Staff Documents (staffDocuments.js — 549 lines, 12 buttons)
Buttons: Export Profile Summary, Upload Document, tab pills (All Records/HR Letters/Statutory & IDs/Certificates), Upload First Document, Close, Cancel, Upload File, download doc, delete doc
Inputs: search, upload title, doc number, expiry date, file upload
Selects: category (Identity Document/Food Safety Cert/Experience Cert/Policy Acknowledgement/Other)

---

## 9.16 Owner Governance Modules (12 modules)

Food Safety (ownerFoodSafety.js — 898 lines): Export Report, Initiate Recall, tabs, Add Licence, Forward Trace, Backward Trace, CAPA, Save & Register Licence, Submit Recall Initiation
- Inputs: trace query, licence number, licence responsible, recall title, recall lot
- Selects: cafe, licence cafe, licence regime (2026 Perpetual/Legacy Expiring), recall severity (Class I/II/III/Internal Precautionary)

Risk Audit (ownerRiskAudit.js — 871 lines): Register Risk, Log Audit Finding, tabs, Review Case, Save Risk, Log Finding, Submit Review Disposition
Planning (ownerPlanning.js — 940 lines): New Budget, Submit CAPEX, tabs, New Version, Generate Forecast, Simulate Scenario, New CAPEX, Approve CAPEX, New Feasibility, Create Budget, Compute Forecast, Simulate Sandbox, Submit CAPEX, Compute Feasibility
Compliance (ownerCompliance.js — 323 lines): New Obligation, Draft Contract, tabs
Supplier Intelligence (ownerSupplierIntelligence.js — 476 lines): New Action Plan, tabs, Retry, Fetch 360 Dossier
Academy (ownerAcademy.js — 315 lines): Create New SOP, tabs, Retry
Asset Reliability (ownerAssetReliability.js — 424 lines): Log Breakdown, Create Work Order, tabs, Submit Breakdown, Create Work Order
Privacy Cyber (ownerPrivacyCyber.js — 424 lines): Log Privacy Incident, Register RoPA, tabs, Submit Incident, Save RoPA
BCDR (ownerBcdr.js — 426 lines): Schedule DR Drill, Register BIA, tabs, Schedule Drill, Save Process
Master Data (ownerMasterData.js — 376 lines): Submit Change Request, Match Duplicate, tabs, Record Candidate, Submit Request
Complaints (ownerComplaints.js — 314 lines): Log New Complaint, tabs, Cancel, Submit Complaint
Menu Pricing (ownerMenuPricing.js — 236 lines): Simulate Price Scenario, tabs, Close, Calculate Projection
Customer Loyalty (ownerCustomerLoyalty.js — 228 lines): Export, tabs
Utilities Waste (ownerUtilitiesWaste.js — 292 lines): Log UCO, Record Meter Reading, tabs, Record UCO, Submit Reading
Governance Delegation (ownerGovernanceDelegation.js — 297 lines): Grant Delegation, Schedule Meeting, tabs, Grant Delegation, Schedule Meeting

---

## 9.17 Vendor Portal (vendorPortal.js — 652 lines, read-only)
Buttons: View (per PO), icon, modal closes (×3)
Inputs: order search
Selects: status filter (All Statuses/Ordered/Dispatched/Partly Received/Received/Closed)
Tables: 5

---

## 9.18 Terminal / Auth Screens

Login 2.0 (login2.js — 2,093 lines, FROZEN design): 4 auth mode tabs (password/pin/passkey/emergency), identifier, password with reveal toggle, cafe selector, remember device, sign in submit, PIN panel with 3x4 keypad + 6 bullet indicators, passkey trigger, MFA challenge modal, forgot password modal
Cafe Terminal Welcome: Operator Sign-In, Master Sign-In, Register Device, Attendance Kiosk
Cafe Operator Sign-In: employee ID, PIN, Sign In, Forgot PIN, Return to Kiosk
Cafe Master Sign-In: identifier, password, reason select, Continue, Verify, back links
Cafe Device Enroll: enrollment code, device name, Register Device, help/back/continue/retry
Cafe Device State: primary + secondary action buttons
Cafe Gateway: setup code submit, keypad digits (0-9, CLEAR, ⌫), sign in submit, change location, staff login

---

## 9.19 Remaining Operational Screens

Channels & Front Service (channelsFrontService.js — 1,474 lines): Refresh, New Booking, Waitlist, tabs (Dining Tables/Host Desk/Live Channel Orders/Pickup Tokens/Channel Config), Add Table, Resume/Pause/Off channel, Save Channel Policies
Reports (reportsAnalytics.js — 9,474 lines, largest module): Run Report, Export, Reset, Refresh, ZURF Export, Analytics Health, Metric Dictionary, 25 report categories
POS Till: covered in 9.1
Cash Book: covered in 9.5
Inventory: covered in 9.2
Procurement: covered in 9.3
Tasks & Approvals (tasksApprovals.js — 1,902 lines): Assign Task, Run Recurring Tasks, Compliance Report, Shift SOP Checklist, Refresh, tabs (Needs Attention/All/In Progress/Verification/Completed), Clear Filters, View Details, Verify, pagination
Dashboard Master/Owner/Admin: KPI cards, refresh, period filters, save view
Revenue Share (revenueShare.js — 2,242 lines): ZURF Export, Refresh, Add Space/Operator/Agreement, Submit Sales, Run Settlement, Record Payment, Record Meter Reading, Record Deposit, Register Dispute, Add Outlet
Passbook: covered in 9.5
Personal Ledger: covered in 9.5
Settings (settingsShared.js — 4,586 lines, 18 sub-sections): profile, employment, access, delegation, security, devices, recovery, notifications, language, appearance, accessibility, workspace, privacy, connected, updates, help, trash, admin
Notifications (notificationCentre.js — 142 lines): Mark all read, tab toggles (All/Unread/Action Required), Open
Trash Bin (trashBin.js — 724 lines): Refresh, Pause/Resume Disposition, Try Again, Details, Restore, Hold, Release, Purge, View ZURF Proof, Confirm Domain Restore
Administration: covered in 9.6
System Health: covered in 9.6
Onboarding Migration (onboardingMigration.js — 646 lines): Download Template, New Outlet Wizard, tabs (Onboarding/Templates/Migration/Audit), Preview Diff, Apply Copy, Load Sample, Dry-Run, Commit Migration
Organisation Identity: covered in 9.6
Employee Profile (employeeProfile.js — 1,450 lines): Edit Profile, More Actions, Report Incorrect Info, Download Summary, Confirm Current, Diagnostics, Take Action, Security Sessions, Compliance Docs, Edit Personal Info, Request Bank Change, Upload Document, Download, Report Issue
Performance (cafePerformance.js — 1,342 lines): Add Cafe, Export CSV, ZURF Pack, Refresh, Clear Scope, period buttons, export modal (CSV/PDF/Excel), date modal
MailOps (mailOpsCommandCentre.js — 1,386 lines): Refresh, Compose Email, 13 subnav tabs (Overview/Inbox/Outbox/Threads/Drafts/Cases/Security/Templates/Automation/Sender Identities/Provider Health/Integrity/Reports)
Forecasts (forecastsInsights.js — 914 lines): Generate Forecast, Evaluate Accuracy, tabs (Sales/Demand/Stockout/Supplier Price/Accuracy/Assisted Inquiry), Load Stockout Risks, Analyze Supplier Prices, Run Holdout Evaluation
Portfolio Governance (portfolioGovernance.js — 652 lines): Refresh, Propose Decision, tabs (Decision Pipeline/Budgets/CAPEX/Scenarios/Risk), Submit/Approve/Progress/Verify Close per decision, Run Strategic Simulation
Department Orders (departmentOrders.js — 1,456 lines): Refresh, New Dept Order, Create Quote, Sync Schedule, Add Institution, Export Receivables, ZURF Export, View 360, Fulfil, Settle, Order Sheet, Create Quote, Convert to Order
Assets: covered in 9.8
Quality: covered in 9.7
Vendors: covered in 9.9
Customers: covered in 9.10
Menu: covered in 9.11
Bills: covered in 9.12
Finance: covered in 9.13

---

**INVENTORY COMPLETE — All 84 page modules, 127 routes, 5 roles, 18 settings sections, 25 report categories, 77 API endpoint groups documented. Zero fixes applied.**
**Next phase: triage and fix, one menu/screen at a time.**