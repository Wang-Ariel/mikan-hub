# Orange Hub Frontend Design Guidelines

All Web & Android WebView UI work in `family-hub/` **must** comply with these rules, grounded in **Vercel Web Interface Guidelines**, **Apple Human Interface Guidelines (HIG)**, **Material Design 3**, and **Nielsen's Usability Heuristics**.

---

## 1. Iconography — Crisp Stroke SVGs Only (Zero Emoji UI)

- **Never use OS emojis** (`🔗`, `📱`, `🗑️`, `🔒`, `👨‍👩‍👧‍👦`, `🌍`, `🏠`, `📷`, `☁️`, `📤`, `↗`) as functional UI icons in buttons, navigation bars, badges, or segmented controls. OS emojis vary wildly across Android/Samsung/iOS/Windows, lack consistent stroke weight, and hurt instant recognition.
- **Single icon system**: Use the built-in Lucide-style 24×24 vector SVG library (`icon(name, size)` in `family-hub/public/app.js`) with uniform `stroke="currentColor"`, `stroke-width="1.9"`, `stroke-linecap="round"`, `stroke-linejoin="round"`, and `aria-hidden="true"`.
- **Semantic icon mapping (strict)**:
  - **Preview / View**: `eye` (standard eye icon) + explicit text label (`预览` / `查看`)
  - **Share (Link + Forward + QR)**: `share` (standard 3-node connected share icon) — **never** use a smartphone icon (`📱`) for QR codes!
  - **Delete**: `trash` (standard trash can with lid + ribs) in danger red tint, always with `aria-label="删除"` and confirmation dialog
  - **Visibility**: `lock` (`仅自己`), `users` (`家庭组`), `globe` (`公开`)
  - **Navigation**: Pure 3-tab bottom navigation for true top-level destinations only: `home` (`家庭广场`), `cloud` (`云相册`), `user` (`我的`). Never mix action buttons into bottom tabs.
  - **Upload & Utility Actions**: Use the dedicated `upload` icon (tray + upward arrow, paired symmetrically with `download` — never a generic `+` sign) as a single unified sticky topbar action (`上传`, alongside QR scanner `scan` and avatar) across both Mobile and Desktop — never place a permanent floating orange upload FAB over photos/cards or duplicate an extra upload button inside the Photos hero card.
  - **Smart Sticky Control Bars**: All three tabs (`家庭广场`, `云相册`, `我的`) open with a top control row (`.tab-control-bar.smart-sticky-bar`) holding floating frosted-white round pills (`.unified-seg-btn`, high-contrast `#0f172a` active pill, zero `mask-image` clipping on the pill scroller), paired on `云相册` and `我的` with an identical circular translucent `34–36px` gear button (`.tab-gear-btn`). The row itself stays transparent, but a `::before` **frosted fade backing** sits behind it: warm-white `rgba(250,248,244,≈0.95)` + `backdrop-filter: blur(14px) saturate(160%)` (with `-webkit-` prefix for Android WebView), covering the gap under the global topbar and feathering to `transparent` in a long, eased fade-out band below the pills — `--sticky-fade-tail`: **24px** mobile / **28px** desktop, near-opaque down to the bar edge then `0.82 → 0.55 → 0.22 → 0` stops, with the `mask-image` feathering the blur over the band's last 60%. The bar's bottom spacing equals the band, so at rest the band ends exactly where the next row (`全部 / 收藏 / 归档 / 选择`, search toolbar, cards) starts and never greys it out; only content that scrolls underneath dissolves through it. Content scrolling underneath must blur away and **never show through the gaps between pills**. Auto-hides on downward scroll and reveals on slight upward scroll. **One header surface**: the global topbar uses the very same material (`rgba(250,248,244,0.95)` + `blur(14px) saturate(160%)`); the page-opening bar rests exactly `--sticky-bar-gap` (**14px** mobile `<= 760px` / **18px** desktop) under the topbar both at `scrollTop = 0` and when stuck, and its backing reaches up behind the topbar and bleeds edge to edge (`--page-w`, scrollbar-free). While the bar is revealed the topbar drops its own fill, blur and hairline, so there is never a seam, colour step, page-gradient strip or inset rectangle between them; when the bar auto-hides the topbar takes its fill + hairline back. This unified mode applies **only when the bar directly follows the topbar** (it opens `main.container`, which follows the topbar or only an empty `#update-banner-slot`); any visible prepended banner (Android update banner incl. progress / error, sign-out alert, pending-share notice) turns it off by construction, so the topbar keeps its own fill and the backing never covers the banner.
  - **Back to Top**: Rely on tapping the active bottom-nav tab plus a single subtle frosted-white `顶部` (`arrowUpToLine`) pill in the bottom-right that appears only on deep scroll (`> 560px`).
  - **QR Code**: `qr` (actual QR matrix icon) inside the Share sheet header

## 2. Action Architecture — One Intent, One Button

- **Eliminate redundant triggers**: Never place two buttons side-by-side that serve overlapping intents (e.g. a separate "Copy Link" button next to a "QR Code" modal that also copies links). Consolidate Link Copy + System Forward + QR Code into **one unified `分享` button** that opens the Share sheet.
- **Label clarity over cryptic icon-only squares**:
  - Primary card/page actions **must** include concise text labels (`预览`, `查看`, `下载`, `分享`). Never ship an unlabelled `↗` or ambiguous icon square as a primary action.
  - Icon-only buttons are restricted to universally standard secondary/destructive icons (`trash`, `close`, `arrow-up`/`arrow-down`) and **must** carry both `aria-label` and `title`.
- **Uniform card anatomy**:
  - All cards in the same list (file shares & web apps) must share identical footer geometry and permission controls (`private / family / public`).
  - In **「我的」**, card footers use a deliberate two-row structure:
    1. Full-width 3-column visibility switcher (`仅自己` | `家庭组` | `公开`)
    2. Single clean action row: primary `[eye] 预览 / 查看` on the left, `[share] 分享` + `[trash]` on the right.

## 2b. Usage-Frequency Hierarchy & Progressive Disclosure

- **Never put rare/destructive actions in permanent global chrome**:
  - **`退出` (Sign Out)** and **Admin backend (`管理`)** must **never** sit permanently in the global topbar. Place account switching, sign-out, and admin links inside the **「我的」** account card; tapping the topbar avatar navigates straight to **「我的」**.
- **Align cross-device tab ordering**: Desktop topbar tabs and Mobile bottom nav tabs must share the exact same order (`家庭广场` · `云相册` · `我的`).
- **High-frequency content above the fold; low-frequency config collapsed or below**:
  - **家庭广场 (Mobile)**: Omit redundant page `<h1>` headers when the bottom nav already highlights the active tab, so filter pills and content cards appear immediately.
  - **我的**: Start with the unified 4-segment visibility bar (`全部 / 家庭组 / 仅自己 / 公开`) + top-right `[⚙]` button (matching Cloud Photos), followed by a compact Profile Card and personal shares (never bury settings at the bottom of an infinite file list!). Put all low-frequency settings (消息通知, 版本与更新, 切换账号 / 退出登录 / 管理后台) inside the dedicated `设置` sheet; show the App Update card inline on 「我的」 only when a newer version is actually available.
  - **云相册**: Elevate the primary **打开云相册** entry at the top; collapse set-and-forget backup rules (Wi-Fi / charging switches & folder picker) behind a 1-tap `备份设置` drawer once auto-backup is already enabled and authorized.
  - **分享详情**: Place high-frequency **文件清单** above low-frequency **权限与分类 / 删除** owner controls.
  - **上传弹窗**: Collapse optional metadata (`短链 / 分类 / 有效期 / 备注`) behind `更多选项` and keep the submit bar sticky at the bottom.

## 3. Accessibility, Focus & Touch Ergonomics

- Every icon-only button requires `aria-label`.
- Every decorative `<svg>` requires `aria-hidden="true"`.
- Use `<button>` for actions and `<a>` for navigation; never bare clickable `<div>` without semantic semantics where a button/link fits.
- Visible `:focus-visible` outlines (`2px solid var(--primary)`, `outline-offset: 2px`) on all interactive controls; never remove focus rings without replacement.
- Minimum touch target `36×36px` (compact card buttons) and `>= 44px` height on mobile bottom navigation. `.btn-sm` and `.btn-icon` share one fixed `36px` tier so text pills and icon squares in the same row line up; segmented controls (`.vis-opt`) keep `>= 36px` options.
- Set `touch-action: manipulation` on controls and `overscroll-behavior: contain` on modals/overlays.
- Toast notifications use `role="status"` and `aria-live="polite"`.

## 4. Motion, Typography & Layout Hygiene

- **No `transition: all`**: Always enumerate exact transitioned properties (`background-color`, `border-color`, `color`, `transform`, `box-shadow`, `opacity`).
- Honor `@media (prefers-reduced-motion: reduce)`.
- Use `font-variant-numeric: tabular-nums` for counters, file sizes, dates, and progress numbers.
- Keep copy minimal, scannable, and action-oriented; avoid filler paragraphs.
- Zero horizontal overflow on Mobile (`390×844`) and Desktop (`1280×800`), enforced automatically in CI Gate 4 (`tests/e2e-layout.mjs`).

## 5. Automated CI Enforcement

- `tests/static-and-contract.mjs` checks:
  - No raw functional OS emojis inside interactive buttons/tabs/switchers in `app.js`
  - No native browser `window.prompt()` / `window.confirm()` / `window.alert()` (always use in-app `#dialog-root` modal `showPromptDialog` / `showConfirmDialog` so Android WebView never shows raw URL system dialogs)
  - Every `.btn-icon` has `aria-label`
  - No `transition: all` in `styles.css`
  - `:focus-visible` and `prefers-reduced-motion` present in `styles.css`
- `tests/e2e-layout.mjs` verifies card footer structure, zero redundant share buttons, 3-tier alignment, and zero overflow on real Chromium Mobile & Desktop viewports.
