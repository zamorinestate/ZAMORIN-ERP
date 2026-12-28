# ZAMORIN CAFÉ ERP — MASTER MENU & CONTROL INVENTORY (Part 8: Responsive + Design System)
**STATUS: Documentation only. Zero fixes applied.**
**Source:** `docs/ZAMORIN_CAFE_ERP_COMPLETE_UI_UX_MASTER_SPECIFICATION.md` Sections 20–21.

---

## 8.1 Responsive Breakpoints (4 viewports)

Mobile (< 768px):
- Sidebar collapses off-screen; slides in as overlay drawer with backdrop blur
- Global Topbar collapses into compact mode with hamburger button
- Multi-column tables reflow into mobile-friendly stacked cards
- Bottom navigation bar (--bottom-nav: 68px) for thumb access

Tablet (768px–1024px):
- Sidebar auto-enters compact icon-rail mode (68px width)
- POS order screen shifts from 3-pane to 2-pane collapsible split view
- Touch targets minimum height 44px (--min-touch-target: 44px)

Standard Desktop (1024px–1440px):
- Full expanded sidebar (264px width)
- 3-column dashboard grid, expanded table views with full column sets

Wide Display (> 1440px):
- Max container width 1600px, centered alignment

---

## 8.2 Design System Tokens (tokens.css) — "Ledger & Roastery"

Brand Ink:
- --color-brand-primary: #101a30 | --color-brand-secondary: #1a2740 | --color-brand-tint: #b17d38

Ink scale:
- --ink-950: #0b1424 | --ink-900: #101a30 | --ink-800: #1a2740 | --ink-700: #29374f | --ink-600: #445064

Bronze Accent:
- --bronze-700: #7c5322 | --bronze-600: #9a6a2c | --bronze-500: #b17d38 | --bronze-400: #c99a5c | --bronze-300: #ddb87a | --bronze-100: #f4e7d2 | --bronze-050: #faf1e2

Surfaces & Ground:
- --paper: #faf9f5 | --surface: #ffffff | --surface-sunken: #f2f0e9 | --surface-raised: #ffffff | --surface-hover: #f7f5ef

Functional Colors:
- --color-success: #1e7a4c | --color-warning: #a9741a | --color-danger: #b23b35 | --color-info: #2c5c9e | --color-purple: #6a4e9e

Typography:
- --font-ui: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif
- --font-display: "Fraunces", Georgia, "Times New Roman", serif
- --font-mono: "IBM Plex Mono", SFMono-Regular, Menlo, Monaco, Consolas, monospace

Elevation Shadows:
- --shadow-xs, --shadow-sm, --shadow-md, --shadow-lg

Radii:
- --radius-xs: 8px | --radius-sm: 12px | --radius-md: 16px | --radius-lg: 22px | --radius-card: 18px | --radius-control: 12px | --radius-pill: 999px

---

## 8.3 Reusable Component Primitives

Buttons (.btn): variants .btn-primary (Deep ink + bronze sheen), .btn-secondary (Porcelain + line border), .btn-ghost (Transparent), .btn-danger (Muted crimson)
Cards (.card): 1px line border, 18px corner radius, soft elevation shadow
Form Controls (.input, .select): 40px height, inset border, bronze outline focus ring (0 0 0 3px rgba(177,125,56,0.22))
Data Tables (.table-container): fixed header, alternating row shading, row hover, inline action buttons
Status Pills (.pill): .pill-success, .pill-warning, .pill-danger, .pill-info

Global Toast Stack (#toast-root): Success (Emerald), Danger (Crimson), Warning (Amber), Info (Cobalt); auto-dismiss 4,000ms with progress bar
Global Modal Root (#modal-root): backdrop blur, focus trap, Escape key, click-outside dismiss

---

**End Part 8.**