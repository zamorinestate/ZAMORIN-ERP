# ZAMORIN CAFÉ ERP — MASTER MENU & CONTROL INVENTORY (Part 4: Settings Sub-Sections & Option Lists)
**STATUS: Documentation only. Zero fixes applied.**

---

## 4.1 Settings Sub-Sections (18 sections) — from `router.js` sectionMap (lines 259–301)

| Alias(s) | Canonical Section | Tab |
|----------|-------------------|-----|
| profile, my-profile | profile | Profile / My Profile |
| employment, my-employment | employment | My Employment |
| access, my-access | access | Access Requests |
| delegation, delegations | delegation | Delegation of Authority |
| security, security-settings | security | Security & Devices |
| devices, sessions | devices | Devices / Sessions |
| recovery, account-recovery | recovery | Account Recovery |
| notifications, notification-preferences | notifications | Notification Preferences |
| language, language-region | language | Language & Region |
| appearance, themes | appearance | Appearance / Themes |
| accessibility, a11y | accessibility | Accessibility |
| workspace, navigation-workspace | workspace | Workspace |
| privacy, privacy-data | privacy | Privacy |
| connected, connected-apps | connected | Connected Apps |
| updates, app-updates, releases, version-updates | updates | App Updates |
| help, diagnostics, help-diagnostics | help | Help & Diagnostics |
| trash, data-recovery | trash | Data Recovery / Trash Bin (MASTER only) |
| admin, system-administration | admin | System Administration (MASTER only) |
| templates, cafe-templates | templates | Templates |

---

## 4.2 Payment Tender Methods (10)

CASH | UPI_STATIC | UPI_DYNAMIC | CARD_CREDIT | CARD_DEBIT | NET_BANKING | DEPT_ACCOUNT | AGGREGATOR_SWIGGY | AGGREGATOR_ZOMATO | STORE_CREDIT | COMPLIMENTARY

---

## 4.3 Order, Billing & Lifecycle Statuses

- POS Bills: DRAFT, HELD, OPEN, KITCHEN_PREPARING, READY, SETTLED, SPLIT, REFUNDED, VOIDED
- Purchase Orders (PO): DRAFT, SUBMITTED, PENDING_APPROVAL, APPROVED, REJECTED, ISSUED_TO_VENDOR, PARTIALLY_DELIVERED, FULLY_DELIVERED, CANCELLED
- GRN (Inward Delivery Challans): PENDING_INSPECTION, ACCEPTED, ACCEPTED_WITH_DISCREPANCY, REJECTED
- Staff Leave Requests: PENDING_APPROVAL, APPROVED, REJECTED, CANCELLED_BY_EMPLOYEE
- Asset Maintenance: OPERATIONAL, SCHEDULED_MAINTENANCE, BREAKDOWN_REPAIR, DECOMMISSIONED

---

## 4.4 Tax Slabs & GST Classifications (5)

GST_0 (0% exempt) | GST_5 (5% dining/takeaway) | GST_12 (12% packaged/processed) | GST_18 (18% standard commercial) | GST_28 (28% luxury/carbonated)

---

## 4.5 Inventory Units of Measure (UOM)

Weight: kg, g | Volume: l, ml | Count/Packaging: pcs, box, pkt, tin, bundle, bag, ctn

---

## 4.6 User Roles (5)

master (Primary Master) | owner (Cafe Owner/Investor) | cafe_admin (Cafe Operations/Operator) | staff (Cafe Employee) | vendor (Supplier Partner, read-only)

---

## 4.7 Supported Languages (23)

en, ml, hi, ta, kn, te, ar, fr, de, es, bn, gu, mr, pa, ur, it, pt, ja, zh, ru, tr, ko, nl

---

## 4.8 Appearance / Theme / Density Options

Themes: paper (default), pearl, midnight, noir | Font scale: compact (0.9x), standard (1.0x), large (1.15x), extra-large (1.3x) | UI Density: compact, standard, comfortable

---

## 4.9 User-Visible Role Labels

MASTER → "Master" | OWNER → "Owner" | CAFE_ADMIN → "Cafe Operations" | STAFF → "Staff" | VENDOR → "Vendor Portal"

---

**End Part 4.**