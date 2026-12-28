# ZAMORIN CAFÉ ERP — MASTER MENU & CONTROL INVENTORY (Part 7: Validation, Error States, Reports)
**STATUS: Documentation only. Zero fixes applied.**
**Source:** `docs/ZAMORIN_CAFE_ERP_COMPLETE_UI_UX_MASTER_SPECIFICATION.md` Sections 18–19.

---

## 7.1 Frontend Form Validation Rules

- GSTIN: `^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$`
- PAN: `^[A-Z]{5}[0-9]{4}[A-Z]{1}$`
- Phone: 10-digit Indian `^[6-9][0-9]{9}$` with optional +91 prefix
- Email: RFC 5322 format
- Bill discount cannot exceed 100% or subtotal amount
- Cash denominations must be positive integers
- Reorder thresholds must be positive numbers

---

## 7.2 Destructive Action Confirmation Prompts (mandatory modals)

- Voiding or cancelling a settled tax invoice
- Permanently deleting an employee, vendor, or menu item
- Revoking a hardware device trust token
- Submitting end-of-day till reconciliation with cash variance > ₹50
- Executing emergency break-glass Master override

---

## 7.3 Error Boundaries & Recovery

- Module mount failure → `renderModuleErrorState` in router.js
- Visual alert banner with error code + description
- Single-click action button: `#btn-retry-router-mount` ("Retry Loading Workspace")

---

## 7.4 The 25 Core Report Categories (reportsAnalytics.js — 9,474 lines, 140 buttons, 67 tables)

1. Daily Sales & Revenue Summary — gross sales, net sales, taxes, discounts, tender breakdown per café
2. Multi-Outlet Benchmark Report — comparative revenue, ticket size, table turns across outlets
3. Product & Menu Engineering (BCG Matrix) — volume vs margin classification (Stars, Plowhorses, Puzzles, Dogs)
4. Hourly Sales & Rush Hour Density — hourly sales heatmap, peak rush intervals
5. Payment Tender Breakdown — share of Cash, UPI, Credit Card, Room/Dept accounts
6. Cash Reconciliation & Till Variance — expected vs counted cash per shift and cashier
7. Statutory Tax / GST Register — GSTR-1 and GSTR-3B monthly tax computation registers
8. Inventory Consumption & COGS — theoretical vs actual ingredient usage, food cost %
9. Stock Valuation & Wastage Audit — current inventory asset value, scrap/spoilage losses
10. Supplier Procurement & Price Fluctuation — purchase volume by supplier, ingredient inflation
11. Staff Attendance & Punctuality — work hours, late clock-ins, early exits, overtime
12. Staff Assignee Sales Performance — revenue per floor captain and server
13. Payroll & Allowance Register — salary breakdown, statutory deductions (PF/ESI/TDS), net payouts
14. Operating Expense Category Breakdown — OPEX distribution (utilities, maintenance, supplies, marketing)
15. Petty Cash & Float Audit — counter float disbursements, supervisor reimbursements
16. Customer Loyalty & Retention Cohorts — repeat visitor frequency, point redemption velocity
17. Table Turnover & Occupancy Rate — average dining duration, table utilization %
18. Aggregator / Online Channel Reconciliation — Swiggy/Zomato gross sales vs net bank payout
19. Safe Custody & Bank Deposit Audit — cash transfers till → safe → bank deposit slips
20. Discounts & Complimentary Items Report — management discounts, promos, VIP comps by staff
21. Cancelled & Voided Items Audit — voided items log with supervisor OTP sign-offs
22. Asset Reliability & Maintenance Log — equipment breakdowns, repair costs, servicing history
23. Utilities, Energy & Waste Tracking — electricity/water billing, food waste measurements
24. Food Safety & Temperature Compliance — cold room, chiller, hot-holding temperature logs
25. Master Enterprise Audit Trail — chronological log of logins, rate changes, deletions, overrides

---

## 7.5 Export & Printing Capabilities

Export formats: Excel Workbook (.xlsx), CSV, PDF
Thermal receipt printing: ESC/POS standard (80mm and 58mm thermal printers), bold headers, divider rules, item tables, tax breakdown, paper cutter commands

---

**End Part 7.**