# ZAMORIN CAFÉ ERP — MASTER MENU & CONTROL INVENTORY (Part 8d: Screens/Forms/Modals — Quality, Assets, Vendors, Customers, Menu, Bills, Finance)
**STATUS: Documentation only. Zero fixes applied.**
**Source:** `docs/ZAMORIN_CAFE_ERP_COMPLETE_UI_UX_MASTER_SPECIFICATION.md` Section 12 + page code.

---

## 9.7 Quality & Compliance (quality.js — 1,849 lines, 53 buttons, 21 inputs, 8 selects, 8 tables)

Buttons: Sync Quality Logs, Quality Health, Start Check, New PRP Schedule, Log Temperature, Place Quality Hold, Report NCR Issue, Initiate CAPA, Run Mock Recall, Record Audit, Upload Audit/Lab Cert, Add License, Upload License Document, Export Report (CSV)

Modals:
- PRP Schedule: title, standard, category (Sanitation & Hygiene / Cold Chain Integrity / Water & Ice Filtration / Pest Prevention / Allergen Containment / Cross-Contamination Prevention)
- Temperature: reading, notes, asset (Main Walk-In Chiller #1 / Display Prep Chiller / Deep Storage Freezer #1)
- Quality Hold: lot, name, qty, reason (Temperature Deviation / Supplier Quality Issue / Damaged Packaging Seal / Allergen Contamination Concern / Incoming Inspection Pending)
- Hold disposition: RELEASE | RETURN_TO_VENDOR | DISPOSE
- NCR Issue: title, severity (CRITICAL/MAJOR/MINOR)
- CAPA: title, verification effective (EFFECTIVE / NOT_EFFECTIVE)
- License: title, authority, category (Statutory License / Environmental Test / Workforce Compliance / Equipment Calibration)
- Audit: standard (FSSAI Schedule 4 / ISO 22000 FSMS / Internal Zamorin SOP)

---

## 9.8 Assets & Maintenance (assets.js — 1,941 lines, 38 buttons, 22 inputs, 20 selects, 4 tables)

Buttons: Refresh Assets, Register New Asset, New Maintenance Plan, Create Work Order, Record Inspection, Export Reliability Report, Take Action, View, Work Order, Evaluate Alerts, Complete, Reschedule, New Plan

Asset wizard: name, serial, manufacturer, model, area, warranty; category select, cafe select, condition (Excellent/Good/Fair/Poor), criticality (Critical/High/Medium/Low), op status (In Service/Setup), strategy (Preventative Time-Based / Inspection Based / Reactive Only), transfer destination cafe

Work order: asset id, title, hours, cost; type (PREVENTIVE_MAINTENANCE/CORRECTIVE_REPAIR/INSPECTION/CALIBRATION)
Inspection: pressure, temp

Asset filter selects: category, status (All/In Service/Under Maintenance/Out of Service/Setup/Retired), condition (All/Excellent/Good/Fair/Poor/Critical)

---

## 9.9 Vendors (vendors.js — 2,722 lines, 48 buttons, 28 inputs, 12 selects, 7 tables)

Buttons: Onboard New Supplier, Upload Vendor Docs, Export ZURF v1, Refresh, Back to Suppliers Hub, 360° Profile, Edit, Holds, Dispatch/Place Order, Record Supplier Ack, Record Goods Arrival (GRN), Send to Accounts, Capture Supplier Invoice, Recalculate 3-Way Match

Vendor onboarding inputs: name, phone, email, GSTIN; category (Food & Beverage/Dairy/Packaging/Equipment & Spares/Cleaning & Hygiene), type (Goods/Service/Hybrid), terms (Immediate/COD/Net 7/15/30/45 Days)

GRN inputs: DC number, carrier, vehicle; QC result (Passed/Partial Acceptance/Rejected at Dock)
Invoice inputs: number, date, total, IRN
Ack inputs: ETA date, reference no; status (Accepted In Full/Accepted With Changes/Rejected by Supplier)

Vendor filter selects: category, type, status (All/Active/Suspended/On Hold)

---

## 9.10 Customers & Loyalty (customers.js — 1,109 lines, 26 buttons, 14 inputs, 5 selects, 2 tables)

Buttons: Refresh Customers, Register New Guest, Add Reward Tier, Create Segment, Record Feedback, Run Audit Invariant, DPDP Settings, Back to Customers Hub, Merge Duplicates, Customer 360, Adjust Pts, Register Guest, Close

Customer inputs: search, name, phone, email, points adjustment, reason, merge primary id, merge dup id, reward name, reward points, segment name, segment visits, segment spend, feedback customer

Customer selects: tier filter (All/Bronze/Silver/Gold/Platinum VIP), cafe filter, reward category (Beverage/Bakery & Food/Merchandise & Beans/Bill Discount), feedback rating (10 Promoter … 5 Detractor)

---

## 9.11 Menu Management (menuManagement.js — 2,038 lines, 64 buttons, 25 inputs, 7 selects, 8 tables)

Buttons: concept filters (All/Zamorin Café/Zamorin Restaurant), Refresh Catalog, Add Menu Item, Create Menu, Formulate Recipe, Recipe Workbook, Bulk Add-on Mapper, Add Modifier Group, Build Combo Set, Assign Packaging, Save Price Overrides, Reset All 86, Publish to POS

Menu inputs: search, item name, price, description, modifier name, variant prices, combo name, add-on options

Menu selects: concept (Zamorin Café/Restaurant/Shared), category (Coffee/Tea/Bakery/Snacks/Main Course/Desserts), diet (Veg/Non-Veg/Vegan), outlet concept, packaging (Hot Cup/Cold Cup/Bakery Box/Carrier Bag), workbook filter type

---

## 9.12 Bills & Receipts (ownerBills.js — 2,114 lines, 34 buttons, 8 inputs, 11 selects, 5 tables)

Buttons: Refresh, Upload Invoice/Receipt, EOD Billing Close, Review EOD Readiness, Back to Bills Hub, Clear, Save & Ingest Bill, view document attachments, View Bill, Upload Receipt, Export CSV, Reconciliation Details

Bill inputs: business date, vendor, invoice number, invoice date, due date, subtotal, total, search

Bill selects: cafe scope (All Authorized / specific), period (Today/Yesterday/Last 7D/Last 30D/This Month/This Quarter/This Year/Custom), comparison (vs Yesterday/Previous Period/Week/Month/Quarter/Year), doc type (Vendor Tax Invoice/Electricity-Water-Rent/Store Purchase/Vendor Credit Note/GST Challan), doc cafe, GST rate (5%/18%/12%/0% Exempt), category (Coffee Beans/Dairy/Packaging/Bakery/Equipment/Electricity-Water-Internet), pay status (Unpaid/Paid/Partially Paid), bills status filter, bills payment filter

---

## 9.13 Finance & Accounts (financeAccounts.js — 1,770 lines, 51 buttons, 23 inputs, 3 selects, 6 tables)

Buttons: Sync Ledgers, Sync POS Sales, New Journal Entry, Record AP Bill, Record AR Collection, Fetch Settlements, Add Bank Account, Allocate Budget, Generate GSTR-3B, Execute Month-End Close, Export Statements (CSV), Run Audit Verification, Back to Finance Hub

Finance inputs: dates, text fields (memo, debit/credit account codes), numbers (debit/credit amounts), vendor name, invoice number

Finance selects: cafe (Global/Corporate HQ), cafe list (No Active Cafes), bank account (HDFC Primary/ICICI Operations)

---

**End Part 8d.**