# ZAMORIN CAFÉ ERP — MASTER MENU & CONTROL INVENTORY (Part 5: End-to-End Workflows)
**STATUS: Documentation only. Zero fixes applied.**
**Source:** `docs/ZAMORIN_CAFE_ERP_COMPLETE_UI_UX_MASTER_SPECIFICATION.md` Section 15.

---

## 5.1 Workflow 1 — POS Dining Order, KOT Generation, Settlement

1. Cashier selects Table (e.g. T-04) from Floor Plan
2. Cashier taps Menu Categories & adds items to Cart
3. Cashier selects Item Modifiers (e.g. "Less Sugar", "Oat Milk")
4. Cashier taps "Send to Kitchen / KOT" → POST /api/v1/pos/kot
5. POS triggers ESC/POS Thermal Print (KOT Receipt) to Kitchen
6. Food prepared & served
7. Customer requests Bill → Cashier opens Table T-04, taps "Settle Bill"
8. Cashier selects Payment Tender (e.g. Dynamic UPI QR)
9. Customer scans QR & authorizes payment
10. POS → POST /api/v1/pos/settle (close ticket)
11. POS prints Final Tax Invoice; Table T-04 resets to Green (Available)

**POS service mode buttons:** Shift, Merge, Exit Training, Training Mode toggle, Open Tickets, Cash Drawer, Reprint Last, Past Orders, Compact/Visual toggle, Numpad toggle, Siren Test, 30m Snooze, Voucher, Captain QR pairing

---

## 5.2 Workflow 2 — Cashier Item Cancellation & Manager OTP Ceremony

1. Trigger: Cashier removes item from active order after KOT transmission
2. System Guard: halts removal, displays #modal-cancel-otp
3. Manager Intervention: on-duty manager enters 4-digit security PIN or SMS/Email OTP
4. Mandatory Reason Selection: Customer Changed Mind / Kitchen Out of Stock / Punch Error / Quality Defect
5. Audit Record: item removed, Void Ticket prints to kitchen, permanent event appended to /api/v1/audit/cancellations

**Void reason options:** Mistake/Duplicate Order Entry | Customer Left/Walkout | Food/Drink Quality Issue | Customer Changed Mind | Test/Training Bill | Other Operational Reason

**Refund reason options:** Customer Complaint/Quality Issue | Incorrect Item Prepared | Order Entry Error | Customer Changed Mind

**Discount reason options:** Customer Goodwill/Hospitality | Staff Meal/Partner Allowance | Manager Discretion | Happy Hour/Promotional Campaign | Food/Service Quality Goodwill | Other (Audit Specified)

---

## 5.3 Workflow 3 — Purchase Requisition to Inward Delivery & Invoice Acceptance

1. Requisition: Cafe Operations identifies low raw material stock, drafts Purchase Requisition
2. Approval Gate: Master/Owner reviews quantities & unit rates in #approvals, clicks "Approve & Issue PO"
3. Vendor Notification: Formal PO generated with unique PO number, dispatched to supplier
4. Inward Receiving: Supplier arrives with delivery goods + physical delivery challan
5. Physical Inspection: Storekeeper opens #procurement, selects PO, records Received Qty vs Ordered Qty, Rejection Qty with defect codes, Batch numbers & expiry dates
6. 3-Way Matching: system matches PO, GRN, Supplier Invoice. If variance < ₹1.00, invoice moves directly to Accounts Payable

**PO statuses:** DRAFT, SUBMITTED, PENDING_APPROVAL, APPROVED, REJECTED, ISSUED_TO_VENDOR, PARTIALLY_DELIVERED, FULLY_DELIVERED, CANCELLED

**GRN statuses:** PENDING_INSPECTION, ACCEPTED, ACCEPTED_WITH_DISCREPANCY, REJECTED

**RTV reasons:** Damaged in Transit | Near Expiry/Expired Lot | Wrong SKU/Specification | Failed QC Cupping/Moisture

**GRN QC results:** Passed Quality & Temperature Check | Partial Acceptance (Some Damaged) | Rejected at Dock

**Attach doc types (10):** Supplier Invoice (Bill) | Delivery Challan | Purchase Receipt | Supplier Quotation | Credit Note | Debit Note | Packing List | Quality Certificate / COA

**UOM options (5):** liter | kg | pack | box | units

---

## 5.4 Workflow 4 — Daily Shift Opening, Till Float, End-of-Day Z-Report Reconciliation

1. Shift Opening: Cashier logs in morning shift, enters opening float cash (e.g. ₹2,000), confirms
2. Trading Day: normal trading with cash, card, UPI collections
3. Mid-Day Safe Custody Drop: when drawer cash exceeds ₹15,000, cashier performs Safe Custody Drop transferring excess notes to secure drop safe with witness PIN
4. Shift Close (Z-Report):
   - Cashier clicks "Close Till / Z-Report"
   - Cashier enters physical cash denomination count without viewing system expected total (Blind Close)
   - System calculates variance: Variance = Actual Count − (Opening Float + Cash Sales − Drops − Cash Expenses)
   - If variance > ₹50, supervisor sign-off mandatory
   - Comprehensive Z-Report prints and syncs to Master Command Centre

**Cash denominations:** ₹2000, ₹500, ₹200, ₹100, ₹50, ₹20, ₹10, Coins

---

## 5.5 Workflow 5 — Safe Custody Cash to Bank Deposit

1. Custody Audit: Master/authorized manager opens #sales-cash, inspects Safe Custody balance
2. Challan Preparation: Manager creates Bank Deposit Challan listing seal numbers + denomination breakdown
3. Physical Bank Deposit: cash deposited at physical bank branch
4. Slip Upload: Deposit receipt uploaded to #sales-cash
5. Passbook Integration: Passbook ledger updates to reflect funds transferred from Safe Custody to Bank Account

---

## 5.6 Workflow 6 — Emergency Mobile Order Intake & Background Sync

1. Network Disruption: internet drops; global status badge turns to "Offline Mode"
2. Terminal Fallback: system switches to LocalStorage/IndexedDB cache
3. Order Intake: Cashier continues adding orders, taking cash payments, generating offline KOT tokens with temporary sequence numbers (OFF-001, OFF-002)
4. Network Reconnection: background service worker flushes offline orders to /api/v1/pos/sync-offline in strict chronological order with duplicate idempotency checks

---

**End Part 5.**