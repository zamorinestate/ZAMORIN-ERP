# ZAMORIN CAFÉ ERP — MASTER MENU & CONTROL INVENTORY (Part 8b: Screens/Forms/Modals — POS, Inventory, Procurement)
**STATUS: Documentation only. Zero fixes applied.**
**Source:** `docs/ZAMORIN_CAFE_ERP_COMPLETE_UI_UX_MASTER_SPECIFICATION.md` Section 12.

---

## 9.1 POS Billing Workspace (posTill.js — 4,879 lines, 102 buttons, 33 inputs, 13 selects, 1 table)

Layout: Table selector | Service: Dine-In | Waiter | Search | TICKET # | item lines | Subtotal/GST/Total | Category buttons | Tender buttons (CASH, UPI, CARD, ROOM/DEPT)

Major Interactive Modals in POS:
1. Split Bill Modal (#modal-split-bill): divide order items into 2–5 sub-bills by item count or equal percentage; separate checkout per split sub-ticket
2. Table Merge & Shift Modal (#modal-table-shift): select destination table from active floor plan; transfer open order tickets
3. Cashier Cancel / Void Item OTP Modal (#modal-cancel-otp): triggered when cashier removes item after KOT printing; enforces 4-digit Manager PIN or OTP verification
4. Discount / Complimentary Item Modal (#modal-discount): preset percentages 5%, 10%, 15%, 20%, 100% Comp; mandatory "Reason for Discount" textarea
5. Customer Loyalty Lookup Modal (#modal-customer-lookup): phone number input with real-time lookup; displays accrued reward points + one-click redemption
6. Refund & Void Bill Dialog (#modal-void-bill): supervisor authorization + refund tender selection (Cash refund vs Store credit)

**POS inputs:** menu search, past orders search, barcode lookup, voucher code, unlock PIN, addon checkboxes (extra shot/vanilla/caramel), mod notes, split cash/upi, refund amount, void reason notes, void supervisor PIN, void OTP
**POS selects:** dining area (Main/Rooftop/Garden), table picker (Table 01–05), covers picker, past orders status filter, voucher platform, refund reason, void reason, open-item tax (5%/0%/12%/18%), open-item station, discount reason

---

## 9.2 Inventory Management Forms & Modals (inventory.js — 3,409 lines, 49 buttons, 37 inputs, 26 selects, 17 tables)

1. Add / Edit Stock Item Drawer (#drawer-stock-item): Item Name, SKU/Barcode, Category dropdown, UOM (kg/g/l/ml/pcs/box), Reorder Level, Min Stock Threshold, Standard Purchase Price, Tax Rate (GST %), Perishable toggle with shelf-life days
2. Stock Inward / GRN Verification Form: Vendor select, PO linkage dropdown, Invoice number, Challan date; dynamic item table: Ordered Qty, Received Qty, Damaged/Rejected Qty, Expiry Date, Batch Code
3. Stock Adjustment & Wastage Modal (#modal-stock-adjustment): SKU selector, Adjustment Type (Spoilage/Expiry/Theft/Physical Count Variance/Transfer), Qty change (+/-), Notes textarea, Attachment upload for damaged goods proof
4. Physical Count Audit Reconciliation Drawer: multi-row table comparing System Expected Qty vs Physical Counted Qty; calculates financial variance value; posts auto-reconciling journal entries upon Master sign-off

**Inventory inputs:** search stock, low-stock checkbox, search global, replenishment search, receipt item, qty, receipt lot, date, search movements, item SKU, qty, notes, location code, item name, UOM
**Inventory selects:** cafe stock, category filter (All/Coffee/Dairy/Syrups/Packaging), replenishment cafe, replenishment status (Active Needs P07/Blocked/All), storage location (Main Store/Cold Store/Bar Counter/Packaging Rack), movement cafe, movement type (Purchase Receipts/POS Consumption/Transfers/Wastage/Cycle Adjustments), lots cafe, lots status (All/Available/Near Expiry/Quarantine Hold)

---

## 9.3 Procurement & Purchase Orders (procurement.js — 3,655 lines, 85 buttons, 56 inputs, 6 selects, 18 tables)

1. Create Purchase Order Form: Supplier selection, Delivery Destination (Central Warehouse/Beach Cafe/Town Center), Delivery Date Picker; line items: SKU, Packaging unit, Order Qty, Expected Rate, Tax rate, Total Estimate; actions: Save Draft / Submit for Approval / Cancel
2. PO Dispatch & Vendor Notification Dialog: dispatch via WhatsApp Business API, PDF Email, or manual printout
3. Delivery Verification & Acceptance Modal: inward acceptance checklist — package integrity, vehicle temperature, seal number verification

**Procurement inputs:** orders search, SKU, numeric fields, timing radio (Today/Tomorrow/Custom), delivery date, vendor, cafe, edit date, edit timing (SAME_DAY/NEXT_DAY)
**Procurement selects:** orders status filter (All/Draft/Submitted/Escalated to Master/Approved & Queued/Sent to Vendor/Partially Received/Received), UOM (liter/kg/pack/box/units), attach doc type (Supplier Invoice/Delivery Challan/Purchase Receipt/Supplier Quotation/Credit Note/Debit Note/Packing List/Quality Certificate COA), supplier category, RTV reason

**Procurement buttons:** Sync Procurement, Purchase Request, Refresh Catalogue, Create RFQ, Order from Vendor, Blanket Agreement, Track Inbound, Intake GRN, Upload Delivery Challan, Upload Vendor Invoice, Re-run 3-Way Match, Add Supplier, Record Return, View Spend Analytics

---

**End Part 8b.**