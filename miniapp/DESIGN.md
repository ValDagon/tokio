# Design System — Quiet Precision 3.0

> Canonical visual and interaction contract for the Telegram Mini App (`core/miniapp/`).
> Grounded in Linear's crisp dark surface discipline and iOS native mobile ergonomics.

---

## 1. Overview & Design Dials

The Mini App is a **3-second calm mobile glance & 1-tap control surface** paired with the conversational Telegram bot. It prioritizes rapid visual scanning, zero guilt/anxiety triggers, and instant single-tap actions over dense admin chrome.

- **Design Dials:** `Variance 3/10` (structured mobile linearity, deliberate hierarchy) · `Motion 2/10` (`< 180ms` tactile feedback; `0ms` in Calm Mode) · `Density 5/10` (balanced breathing room on `360px–390px` viewports)
- **Primary Viewport:** Mobile Telegram WebView (`360px–390px` primary, `max-width: 600px` centered shell)
- **Theme Polarity:** Dark-first (`color-scheme: dark`) with a dedicated **Calm Mode** (`body.low-stimulation`)

---

## 2. Colors

### Surfaces & Canvas
| Role | Token | Value | Usage |
| :--- | :--- | :--- | :--- |
| Canvas | `--bg-canvas` | `#0a0b0e` | Root viewport background (`<html>`, `<body>`) |
| Surface | `--bg-surface` / `--card-bg` | `#12141a` | Standard cards, grouped list containers, input docks |
| Surface Elevated | `--bg-surface-elevated` | `#181b23` | Hero micro-step card, popovers, bottom sheets |
| Interactive Hover | `--card-hover` | `#1b1f29` | Hover/active row tint inside elevated surfaces |
| Secondary Control | `--secondary-bg` | `#151820` | Icon buttons, segmented pills, secondary chips |

### Borders & Specular Highlights
| Role | Token | Value | Usage |
| :--- | :--- | :--- | :--- |
| Hairline Border | `--border-hairline` | `rgba(255, 255, 255, 0.07)` | Internal dividers, nav dock top border |
| Card Border | `--card-border` | `rgba(255, 255, 255, 0.08)` | Outer container edges |
| Card Border Hover | `--card-border-hover` | `rgba(255, 255, 255, 0.16)` | Interactive card hover / active outline |
| Top Specular Edge | `--surface-specular` | `inset 0 1px 0 rgba(255, 255, 255, 0.05)` | Subtle top-edge highlight on elevated cards |

### Text Hierarchy (WCAG AA >= 4.5:1)
| Role | Token | Value | Usage |
| :--- | :--- | :--- | :--- |
| Primary | `--text-primary` | `#f3f4f6` | Task titles, primary figures, active headings |
| Secondary | `--text-secondary` | `#a1a7b3` | Subtitles, parent task labels, supporting copy |
| Muted | `--text-muted` | `#8b92a0` | Timestamps, secondary metadata, inactive tab labels |

### Semantic Accents
| Role | Token | Value | Usage |
| :--- | :--- | :--- | :--- |
| Focus / Primary CTA | `--accent-color` | `#f59e0b` | Next micro-step anchor, primary buttons, active nav accent (`--accent-text: #0a0b0e`) |
| Focus Hover | `--accent-hover` | `#fbbf24` | Hover state for primary amber controls |
| Focus Tint | `--accent-subtle` | `rgba(245, 158, 11, 0.12)` | Subtle amber badge/pill surface |
| Liquidity / Done | `--accent-emerald` | `#34d399` | Safe daily spend, completed states, Sunday recovery banner |
| Liquidity Tint | `--accent-emerald-subtle` | `rgba(16, 185, 129, 0.12)` | Recovery banner and positive status fills |
| Calendar Event | `--accent-sky` | `#38bdf8` | Scheduled calendar events (`item_type === 'event'`) — never hardcoded indigo |
| Calm Attention | `--attention-warm` | `#d97706` | Non-punitive overdue accordion (never red panic banners) |
| Destructive | `--danger-color` | `#f87171` | Explicit delete confirmations and error states |
| Focus Ring | `--focus-ring` | `rgba(245, 158, 11, 0.78)` | Keyboard `:focus-visible` outline (`>= 3:1` contrast) |

---

## 3. Typography

- **Sans Stack (`--font-sans`):** `-apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", "Segoe UI", Roboto, Helvetica, Arial, sans-serif`
- **Mono Stack (`--font-mono`):** `"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace`
- **Optical Floor:**
  - Base body text: `15px` (`line-height: 1.5`)
  - Hero micro-step title: `17.5px` (`font-weight: 600`, `line-height: 1.35`, `text-wrap: balance`)
  - Compact list row title: `14.5px` (`font-weight: 500`, `line-height: 1.4`, `text-wrap: pretty`)
  - Metadata, badges, secondary actions: `>= 12.5px` (never sub-`12px` for readable labels; bottom nav tab labels `>= 11.5px`)
- **Tabular Figures:** Every currency amount, date/time indicator, and counter must apply `.tabular-nums` (`font-variant-numeric: tabular-nums`).

---

## 4. Layout, Safe Areas & Navigation

- **Container:** Single-column `.app-container` (`max-width: 600px`, `margin: 0 auto`) with horizontal padding `max(16px, env(safe-area-inset-*), var(--tg-safe-area-inset-*))`.
- **Top Safe Area:** Respects `--tg-content-safe-area-inset-top`, `--tg-safe-area-inset-top`, and `env(safe-area-inset-top)` (plus `body.tg-fullscreen` clearance).
- **Pinned Bottom Tab Bar (`.nav-tabs`):**
  - Fixed dock at the bottom (`z-index: 40` — strictly below overlays/sheets at `z-index: 1000–1100`).
  - Translucent surface (`rgba(14, 16, 22, 0.86)` + `backdrop-filter: blur(18px) saturate(150%)`) with `border-top: 1px solid var(--border-hairline)` and bottom safe-area inset padding.
  - Content scroll container reserves `--nav-dock-height` (`68px`) + safe-area bottom + `28px` clearance, and `html` sets matching `scroll-padding-bottom` so focused inputs/buttons are never obscured behind the dock.
- **Tab Order & Visibility:** Driven by `uiConfig.miniapp.tabs` (`today`, `tasks`, `finances`, `notes`, `system`), always preserving `system` against lockout.

---

## 5. Shapes, Radii & Elevation

- **Radius Scale:** `--radius-xl: 18px` (sheets/hero shells), `--radius-lg: 14px` (primary cards & grouped lists), `--radius-md: 11px` (buttons, inputs, finance glance strip), `--radius-sm: 8px` (segmented pills & badges).
- **Depth Discipline:** No drop-shadow blobs or neon glows. Depth comes from stepped dark surfaces (`#0a0b0e` -> `#12141a` -> `#181b23`), `1px` hairline borders, and `--surface-specular`.

---

## 6. Components & Interaction Rules

1. **1 + 3 Focus Triangle (Today Screen):**
   - **Header Date Row:** Quiet borderless current date + subtle count pill.
   - **Primary Anchor (`.micro-step-hero`):** Elevated surface with subtle top amber edge, showing one actionable micro-step (or calm empty state) with a 1-tap checkbox.
   - **Remaining Focus List (`.today-list-group`):** Single bordered container with hairline-separated `.today-task-row` items (no nested cards inside cards), capped by `focusLimit`.
   - **Finance Glance Button (`<button class="today-finance-strip">`):** Semantic button showing free daily spend (`tabular-nums`) and next scheduled monthly payment; navigates to Finances on tap. Below `420px` it stacks into two rows (spend, then payment) so a long liability name is never squeezed into an ellipsis beside the amount.
   - **Quick Capture Dock (`.today-capture-bar`):** Accessible `<form>` with `aria-pressed` mode switcher (`task` / `note`), visually hidden `<label>`, `autoComplete="off"` input (IME-safe native form submission), and `42×42` primary submit button. Below `420px` the title and the mode switcher take separate rows and the two modes split the width 50/50.
2. **Account Differentiation (Finances Screen):**
   - Primary liquid resource accounts are visually separated from dedicated reserve accounts (obligations reserve, recurring subscriptions/loans, multi-currency services) via semantic theme badges (`.account-purpose-badge`), with debt queues tucked under a calm collapsible spoiler.
3. **Interactive States & Touch Targets:**
   - Every icon-only button has an `aria-label`; decorative `lucide-react` icons carry `aria-hidden="true"`.
   - Never use `<div onClick>` for interactive actions — use `<button type="button">` or `<a href>`.
   - Under `@media (pointer: coarse)`, controls meet `44×44` CSS px hit targets (compact visual checkboxes extend hit area via `::after { inset: -11px; }`).
   - Explicit CSS transitions only (`transition: background-color ..., border-color ..., color ..., transform ...`) — **never** `transition: all`.

---

## 7. Calm Mode (`body.low-stimulation`) & Reduced Motion

- `body.low-stimulation` disables all animations/transitions (`0s`), removes `backdrop-filter` and `--surface-specular`, flattens surfaces to calm matte graphite (`#121316` / `#181a1f` / `#20232a`), and mutes all accent tokens (amber, emerald, sky) to neutral slate (`#71717a` / `#9ca3af`).
- `@media (prefers-reduced-motion: reduce)` reduces animation and transition durations to `0.01ms`.

---

## 8. Do's and Don'ts

- **Do:** Use `lucide-react` (`strokeWidth={1.75}`), `tabular-nums`, `env(safe-area-inset-*)`, semantic `<button>` elements, and explicit `:focus-visible` rings.
- **Don't:** Use raw emoji characters as UI icons, purple/indigo AI-slop gradients, nested cards inside cards, `transition: all`, `outline: none` without replacement, or punitive red overdue banners.

---

## 9. Verification Gate

```bash
cd core/miniapp && npm run lint && npm test && npm run build
cd core && OVERLAY_DIR=../overlay npm run check:leaks
```
