# ZAMORIN CAFÉ ERP — MASTER MENU & CONTROL INVENTORY (Part 8c: Screens/Forms/Modals — Employees, Financial, System Admin)
**STATUS: Documentation only. Zero fixes applied.**
**Source:** `docs/ZAMORIN_CAFE_ERP_COMPLETE_UI_UX_MASTER_SPECIFICATION.md` Section 12.

---

## 9.4 Employees & Shift Management (employees.js — 1,954 lines | attendanceShifts.js — 1,902 lines)

1. New Employee Onboarding Wizard (#wizard-add-employee):
   - Step 1: Personal Profile (Full Name, DOB, Gender, Mobile, Email, Permanent Address)
   - Step 2: Employment Details (Employee ID, Cafe Assignment, Role, Department, Joining Date)
   - Step 3: Compensation & Payroll (Basic Pay, HRA, Special Allowance, PF/ESI eligibility, Bank Account & IFSC)
   - Step 4: Identity & KYC Documents (Aadhaar, PAN, Photo upload)
2. Leave Request Submission Dialog (#modal-apply-leave):
   - Leave Type (Casual/Sick/Earned/Comp-off), Date pickers (Start/End, Half-Day toggle), Reason textarea, Emergency contact phone

**Employee onboarding selects:** cafe filter (All Cafes), dept filter (All/Barista/Kitchen/Service/Management), status filter (All/Active/Probation/Preboarding/Notice Period/Exited), ob-cafe, ob-dept (Barista Operations/Kitchen & Culinary/Front of House/Management), ob-worker-type (Permanent/Fixed-Term/Trainee/Contingent), sr-cafe, sr-dept, sr-reason (Replacement/Volume Expansion/Seasonal Peak), cp-dept

**Employee inputs:** search, ob-name, ob-preferred, ob-email, ob-phone, ob-title, sr-title, sr-count, sr-date, cp-title, cp-capacity, tr-date, pr-knowledge, pr-service, pr-reliability

---

## 9.5 Financial Vouchers & Cash Custody (expenses.js — 1,618 lines | cashBook.js — 1,774 lines | passbook.js — 1,443 lines | personalLedger.js — 1,681 lines)

### Expenses
1. Add Operating Expense Voucher Modal (#modal-add-expense): Expense Category (Utilities/Kitchen Supplies/Maintenance/Transport/Marketing/Miscellaneous), Paid By (Petty Cash Drawer/Primary Bank Account/Credit Card), Amount, Vendor name, Tax invoice toggle, Receipt photo upload
2. Expense categories: Coffee & Raw Ingredients | Dairy & Fresh Milk | Equipment & Maintenance | Packaging & Disposables | Utilities & Power | Staff Welfare & Refreshments
3. Expense source: Company Bank UPI | Petty Cash | Corporate Card | Employee Reimbursement
4. Expense status: All Statuses | Submitted (Pending Approval) | Approved | Paid/Settled | Rejected

### Cash Book
1. Daily Safe Custody Cash Drop Drawer (#drawer-cash-drop): Cash denomination counter (₹2000/₹500/₹200/₹100/₹50/₹20/₹10/Coins), Physical drop box (Drop Safe 1/Manager Safe 2), Dual witness sign-off (Cashier signature + Witnessing Manager PIN)
2. Bank Deposit Challan Reconciliation Dialog: Bank name, Deposit slip reference, Deposited cash amount, Date-stamped receipt upload
3. Cash Book tabs: Cash Ledger Entries | Drawer Count & Reconciliation | Cash Movements & Safe Drops | Multi-Tender Breakdown | EOD Closing Checklist | Session History & Audit

### Passbook
1. Create Treasury Account, Post Manual Entry, Execute Direct Balance Adjustment, Save Cash Count Sign-Off, Add Tender Mapping, Export Day Book, Record Day Close, Initiate Transfer, Replenish Store Float, Add Liquidity Earmark, Execute Formal Month-End Treasury Lock, Run Live Invariant Audit
2. Passbook account types: Bank Operating Account | Bank POS / Aggregator Settlement | Store Petty Cash Float | Central Vault Cash
3. Transaction direction: Credit (Inflow) | Debit (Outflow)
4. Cash denominations: 500, 200, 100, 50, 20, coins

### Personal Ledger
1. Record Transaction, Mask/Reveal Balances, Refresh, Settle Disbursements, Confirm Balance, Breakdown
2. Ledger tabs: Transaction Journal | Review Queue | Reimbursements & Recoveries | Funding & Director Loans | GL Reconciliation | Balance Confirmations | Audit Trail & Reports
3. Ledger accounts: Owner Current Account | Primary Master Personal Ledger | Director/Shareholder Loan | Owner Funding Account | Reimbursement Payable
4. Period: FY 2026-2027 | FY 2025-2026 | All Fiscal Periods
5. Treatment: Personal Only | Business Expense | Business Asset | Owner Loan | Prepaid Expense
6. Category: Business Expense Paid Personally by Owner (Due to Owner) | Personal Expense Paid via Company (Due from Owner) | Director/Owner Bridging Loan to Company | Emergency Operating Advance to Company
7. Source: Personal Card (HDFC) | Personal UPI/NetBanking | Company Corporate Card (ICICI) | Company Current Account
8. GL Classification: Operating Business Expense (P&L) | Fixed/Capital Asset (Balance Sheet) | Inventory/Raw Materials | Prepaid Expense (Deferred) | Director/Shareholder Loan Liability
9. GL codes: 5100 Direct Operating Expenses | 5200 Travel & Hospitality | 5300 Raw Material Sourcing | 1500 Roastery Equipment & Machinery | 1400 Prepaid Insurance & Licenses | 2100 Director Loan Payable
10. Cafe scope: Global Portfolio (Head Office) | Calicut Flagship Roastery | Kochi Seaport Branch | Bangalore Central
11. Settle source: Company Primary Bank Account | Company Business UPI | Central Office Petty Cash

---

## 9.6 System Administration & Cafe Creation (cafeCreateModal.js — 930 lines | administration.js — 2,377 lines | organisationIdentity.js — 602 lines | systemHealth.js — 966 lines)

### Cafe Creation Wizard
Outlet Code (e.g. ZC-0003), Display Name, Outlet Type (Cafe/Restaurant/Cafe & Restaurant/Bakery/QSR/Kiosk/Food Court), Address, City, Pincode, Coordinates (Lat/Long for geofencing), FSSAI License Number, GSTIN, Default Tax Slabs, Initial Manager Assignment, Default Till Float

**Cafe wizard selects:** type (10 options: Cafe/Restaurant/etc.), diet (Mixed/Pure Vegetarian), status (ACTIVE/CONFIGURING/DRAFT), constitution (Private Limited/Sole Proprietorship/Partnership/LLP/Public Limited/Trust), possession (Rented/Owned/Franchise), taxpayer (Regular/Composition), FSSAI KOB (Food Services/Food Vending/Club Canteen), FSSAI type (Registration/State Licence/Central Licence)

### Administration
Cafe management (search, filter status/city, add cafe, edit cafe fields: name/display/city/manager/phone/address, status dropdown ACTIVE/SETUP/TEMPORARILY_CLOSED/DEACTIVATED), User management (search, filter role/status, add user, role dropdown MASTER/OWNER/CAFE_ADMIN/STAFF), Audit logs (search, filter module/result), Security policies, Custom fields, Export audit, Refresh trash, Trash bin

### Organisation Identity (Primary Master / Owner only)
Legal Name, Brand Name, Tagline, Address lines 1-2, City, State, Pincode, Country, PAN, CIN, UDYAM; tabs for identity sections; Unlock to Edit / Save & Version / Cancel Edit

### System Health
Tabs: Telemetry Storage & Backups (P20) | External Services & Benchmark Scope (P21); buttons: Refresh Telemetry, Reconcile Metadata & Files, Create Manual Backup, Enable Maintenance Mode, Enable Read-Only Mode, Suspend Uploads/Exports/Sync, Probe Adapter

---

**End Part 8c.**