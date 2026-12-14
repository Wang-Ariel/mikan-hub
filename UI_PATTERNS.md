# Orange Hub — UI Patterns & Guardrail Enforcement

Companion to [`DESIGN_GUIDELINES.md`](DESIGN_GUIDELINES.md). Every change under `family-hub/public/` must follow these five patterns. Each section distinguishes **design/code-review conventions** from **properties automatically asserted by CI Gates 1 & 4**.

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
