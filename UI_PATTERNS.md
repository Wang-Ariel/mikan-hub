# Orange Hub — UI Patterns & Guardrail Enforcement

Companion to [`DESIGN_GUIDELINES.md`](DESIGN_GUIDELINES.md). Every change under `family-hub/public/` must follow these six patterns. Each section distinguishes **design/code-review conventions** from **properties automatically asserted by CI Gates 1 & 4**.

---

## 1. Standardized Equal-Width Action Grids (`.action-grid-2` / `.action-grid-3`)

- **Review convention**: Multi-button action rows must use equal-width CSS Grid utility classes `.action-grid-2` or `.action-grid-3` (defined in `family-hub/public/styles.css`) or equivalent `grid-template-columns: repeat(N, minmax(0, 1fr))` containers (such as `.photo-rec-dock-primary` and `.photo-select-bar-actions`). Ad-hoc `display: flex; gap: ...` action rows where label length dictates arbitrary button widths are forbidden. Inside grid buttons, keep icons/spinners `flex-shrink: 0` and wrap text in a `<span>` with `min-width: 0; overflow: hidden; text-overflow: ellipsis`.
- **Automated enforcement**: Gate 1 checks that `.action-grid-2` / `.action-grid-3` remain defined in `styles.css`. Gate 4 asserts equal widths (`<= 3.5px` spread) and single-row alignment on sampled recommendation docks (`.photo-rec-dock-primary`, `.photo-select-bar-actions`), plus zero clipped icons/buttons across all sampled views.

## 2. Short Verb-Only Action Button Labels

- **Review convention**: Action buttons must hold concise **2–4 CJK character** (or 1–2 short word) verb labels (e.g. `创建相册`, `加入相册`, `暂不推荐`, `下载原件`, `公开链接`, `重新加载`). Interpolating dynamic user-authored long strings (album names, filenames, recommendation titles) into action buttons is strictly forbidden — keep full titles in headers or confirmation dialogs.
- **Automated enforcement**: Gate 4 injects extreme synthetic long album names, filenames, and cluster titles at `390×844` and asserts zero horizontal overflow and zero button/icon clipping. Copy length itself is verified in code review and 390px screenshot inspection.

## 3. Compact Mobile Bottom Action Dock

- **Review convention**: Mobile bottom action areas (`.photo-select-bar`, modal footers) stay a **single compact Dock** with **≤ 3 buttons per row**, single-line `white-space: nowrap` labels, and safe container padding (`12px–16px` horizontal inset + bottom safe-area clearance) so elevated card and dock `box-shadow`s are never clipped. Never override `[hidden] { display: none !important; }` with `display: flex` or `display: grid`.
- **Automated enforcement**: Gate 4 asserts vertical and horizontal viewport containment (`top >= 0`, `bottom <= 844`), zero overlap with `.bottom-nav`, exact 2-col / 3-col single-row geometry on `.photo-select-bar.is-rec-dock`, zero sibling control overlap, and strict `[hidden]` enforcement (`display: none` or `0×0`) across sampled pages/modals.

## 4. Explicit Three-State Data Views (Loading / True Empty / Error)

- **Review convention**: Every async list or detail view must distinguish three states explicitly:
  1. `loaded === false && !loadFailed` -> skeleton or loading indicator (never render an empty-state message).
  2. `loaded === true && items.length === 0` -> verified true empty state (e.g. `共 0 个相册`).
  3. `!loaded && loadFailed` (or degraded empty response) -> explicit error state with a retry button (e.g. `重新加载`).
  Route UI Back and Android hardware Back through the same exit handler (e.g. `exitPhotoAlbumDetail()`).
- **Automated enforcement**: Gate 4 executes a multi-state Back-navigation matrix (UI Back, Android hardware Back, and real Chromium `history` Back) covering cold unloaded state, stale-empty SWR cache, HTTP 500 failure, degraded empty response, and verified empty response — asserting zero transient `共 0 个相册` flashes before verified empty data arrives.

## 5. Pre-Commit Verification & Sampled Views

Every change touching `family-hub/public/` (or HTML shell in `family-hub/server.js`) must:

1. Pass `bash scripts/ci-local.sh --ui-fast` while iterating and `REQUIRE_GATE4=1 bash scripts/ci-local.sh` (or `--full`) before merge.
2. Pass **Gate 1 (`tests/ui-static-guard.mjs`, `<1s`)**: zero undefined JS symbols across all `family-hub/public/*.js` and 100% closed bidirectional non-noop `data-action` dispatch loop across `family-hub/public/*.{js,html}` and `family-hub/server.js`.
3. Pass **Gate 4 (`tests/e2e-layout.mjs`)** geometric health checks across the sampled core views: `390×844` Home/Dashboard, Share Modal, Photo Albums List, Album Detail + Back matrix, Smart Organize Recommendations + both preview docks, Photo Shared Links (including real `photo-copy-link` click), extreme long-name fixture, and `1280×800` desktop views.
4. **Manual visual inspection**: Capture temporary `390px` screenshots outside the repository (e.g. via `UI_GUARD_SCREENSHOT_DIR` in an OS temp folder, never committed) and visually inspect affected views before committing.

## 6. Button Tiers, "⋯ 更多" Overflow Menus & Sticky Frosted Fade

- **Review convention**:
  - **One size tier per row**: `.btn-sm` and `.btn-icon` are both exactly `36px` tall; never put a self-made button class (`.like-btn` / `.pin-btn` are only state modifiers on `.btn.btn-secondary.btn-sm`) or inline padding hacks next to them.
  - **One look per group**: an action group holds 1 `btn-primary` + `btn-secondary` buttons. `btn-ghost` is only for a standalone text link / back / close control, never mixed into a pill row. Header icon tools (refresh) are `btn-secondary btn-icon` with `aria-label` + `title`.
  - **Header budget**: detail / card headers show **at most 2 high-frequency actions + 1 `⋯` menu** on ONE row (e.g. album detail `[选择] [成员] [⋯]`). Rename, rules, public links, merge and every destructive action go into `renderMoreMenu()` (`.action-more-item` rows keep their own `data-action`; the destructive item is `is-danger`, placed last after an `.action-more-sep`). Multi-select mode hides header actions except `完成`; the Dock carries the batch actions.
  - **Docks**: multi-select batch rows use the 6-track grid so 4 / 5 buttons fill whole rows (no orphan cell); the smart-recommendation preview Dock shows only recommendation actions and moves generic batch ops into its upward `⋯` menu. Desktop Docks / explore inputs are capped (`720px`) and recommendation cards use a 2-column grid.
  - **Sticky bars**: every `.tab-control-bar.smart-sticky-bar` keeps the frosted top-down opaque → transparent `::before` backing described in `DESIGN_GUIDELINES.md §1`, and together with the topbar forms ONE header surface (same material, no hairline / gap strip / inset rectangle while revealed) — only while the bar directly follows the topbar; any visible banner in between keeps the two separate so the banner is never covered.
  - **No raw `undefined`**: optional API fields interpolated into copy need a fallback (`(r.reason || "")`).
- **Automated enforcement**: Gate 1/2 (`tests/static-and-contract.mjs`) asserts the 36px tier, `.btn`-based like/pin, the `⋯` dispatcher, the sticky backing (gradient, `blur(14px) saturate(160%)`, mask, `pointer-events: none`) and the `reason` fallback. Gate 4 (`tests/e2e-layout.mjs` §6) asserts at `360 / 390 / 1280`: same-row button height spread `<= 2px`, every `.btn >= 34px`, album / person headers on ONE row with `<= 3` 36px controls, every `⋯` item reachable and on-screen (Escape / outside click close it), select mode shows only `完成`, Docks fill whole rows (desktop `<= 720px`, centered), equal-width recommendation rows with no ghost buttons, zero literal `undefined`, and a **real pixel probe** that slides a black layer under the sticky bar: the gap between two pills must stay bright (no bleed-through) while the area just past the fade tail shows the probe again; the tail is exactly `--sticky-fade-tail` (`24px` mobile / `28px` desktop, equal to the bar's bottom spacing) and the probe must fall step by step at 25% → 50% → 75% of the band (long gradual fade, no abrupt cut under the pills). Negative self-checks prove the guards reject a transparent bar, a 30px pill and a wrapped header. Gate 4 §7 (`assertUnifiedHeaderSurface`) checks, at `360 / 390 / 412 / 1280`, the `scrollTop = 0` state of Store, Mine and all 5 Photos sub-tabs, plus the stuck → auto-hidden → revealed-again sequence on the Photos timeline: topbar hands over its fill / blur / hairline (and takes it back while the bar is auto-hidden), bar gap == `--sticky-bar-gap` (asserted as exactly `14px` mobile / `18px` desktop, identical at rest and stuck), backing spans the topbar and both viewport edges without overflow, and a black-layer pixel probe reads the edge columns and the topbar→bar seam as one uniform bright surface; at rest the fade band must end at or above the next content row (`assertFadeClearOfNextRow`, Store, Mine, 5 Photos sub-tabs, banner rest and after dismiss); negative self-checks reject the old layered header, a topbar that keeps its own fill, an inset backing and a band that overlaps the next row. Gate 4 §7b (`assertBannerNotCovered`, older Android APK at `390 / 412 / 1280`) asserts that a visible update banner (rest, download progress, error) keeps the unified mode off — topbar keeps its fill, the backing never reaches over the banner, every banner button is top-most, and a pixel probe sees the banner's vivid orange edges — that the bar still sticks cleanly once scrolled past it, that sign-out / pending-share notices before or after the update slot switch the mode off as well, and that dismissing restores the unified header; negative self-checks reject a covering backing and a frosted wash over the banner.
