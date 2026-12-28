/**
 * Gate 4: Real Chromium E2E UI + Mobile Layout & Overflow Regression Tests (Playwright)
 * Catches:
 *  - Missing tab dispatch (e.g. Photos tab falling back to Store)
 *  - Horizontal overflow & vertically crushed headers on mobile 390x844
 *  - Clipped header buttons & multi-row/off-screen bottom nav
 *  - Missing update banner on older APK versions
 *  - Broken photo backup toggle -> AndroidBridge.configurePhotoBackup wiring
 *  - Any uncaught JS error or console error
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { chromium } from "playwright";
import { routeArtifactHostThroughMock, startFixtureServer } from "./fixture-server.mjs";

const HAS_UI_FAST_ARG = process.argv.includes("--ui-fast");
const HAS_FULL_ARG = process.argv.includes("--full");
if (HAS_UI_FAST_ARG && HAS_FULL_ARG) {
  console.error("ERROR: --ui-fast and --full are mutually exclusive.");
  process.exit(2);
}
const UI_FAST_MODE = HAS_UI_FAST_ARG || (!HAS_FULL_ARG && process.env.E2E_UI_FAST === "1");
console.log(
  UI_FAST_MODE
    ? "=== Gate 4 (--ui-fast): Universal 390px/Desktop Geometric Health, Long-Name & Back-Navigation Guardrails ==="
    : "=== Gate 4: Playwright Mobile + Desktop E2E & Layout Tests ==="
);

const ctx = await startFixtureServer();
const launchOpts = { headless: true };
if (process.env.PLAYWRIGHT_CHANNEL) {
  launchOpts.channel = process.env.PLAYWRIGHT_CHANNEL;
}
const browser = await chromium.launch(launchOpts);
// 夹具开启了网页托管：设置页会探测 /api/artifact-host/my-token。生产中由 Caddy 同源反代到 Artifact Host，
// 这里给每个新建上下文挂上同等的 mock 转发，避免门户直连 404 进入控制台错误断言。
const newContextRaw = browser.newContext.bind(browser);
browser.newContext = async (...args) => {
  const context = await newContextRaw(...args);
  await routeArtifactHostThroughMock(context, ctx.mockArtifactHost);
  return context;
};

const pendingRouteGateReleases = new Set();
function registerRouteGate(releaseFn) {
  const wrapped = () => {
    pendingRouteGateReleases.delete(wrapped);
    releaseFn();
  };
  pendingRouteGateReleases.add(wrapped);
  return wrapped;
}
function releaseAllPendingRouteGates() {
  for (const fn of [...pendingRouteGateReleases]) {
    try {
      fn();
    } catch {}
  }
  pendingRouteGateReleases.clear();
}
function awaitWithTimeout(promise, label, ms = 15000) {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms waiting for ${label}`)), ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function assertCleanMobileLayout(page, label) {
  const metrics = await page.evaluate(() => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const scrollW = document.documentElement.scrollWidth;

    const h1 = document.querySelector(".compact-header h1");
    const h1Rect = h1 ? h1.getBoundingClientRect() : null;

    const actionBtns = Array.from(document.querySelectorAll(".compact-actions .btn")).map((b) => {
      const r = b.getBoundingClientRect();
      return { text: b.textContent.trim(), left: r.left, right: r.right, width: r.width };
    });

    const nav = document.querySelector(".bottom-nav");
    const navRect = nav ? nav.getBoundingClientRect() : null;
    const navItems = Array.from(document.querySelectorAll(".bottom-nav .bnav-btn")).map((b) => {
      const r = b.getBoundingClientRect();
      return { text: b.textContent.trim(), top: Math.round(r.top), bottom: Math.round(r.bottom), right: Math.round(r.right) };
    });

    return { vw, vh, scrollW, h1Rect, actionBtns, navRect, navItems };
  });

  assert.ok(
    metrics.scrollW <= metrics.vw + 1,
    `[${label}] Horizontal overflow detected! scrollWidth=${metrics.scrollW} > innerWidth=${metrics.vw}`
  );

  if (metrics.h1Rect) {
    assert.ok(
      metrics.h1Rect.height <= 42,
      `[${label}] Header <h1> wrapped vertically! height=${metrics.h1Rect.height}px`
    );
  }

  for (const btn of metrics.actionBtns) {
    assert.ok(
      btn.right <= metrics.vw + 1,
      `[${label}] Header button "${btn.text}" clipped off right edge (${btn.right} > ${metrics.vw})`
    );
  }

  assert.ok(metrics.navRect, `[${label}] Missing .bottom-nav on mobile`);
  assert.equal(metrics.navItems.length, 3, `[${label}] Expected 3 pure destination bottom-nav tabs, got ${metrics.navItems.length}`);
  assert.ok(
    metrics.navRect.bottom <= metrics.vh + 1,
    `[${label}] .bottom-nav extends below viewport (${metrics.navRect.bottom} > ${metrics.vh})`
  );
  const tops = new Set(metrics.navItems.map((i) => i.top));
  assert.ok(tops.size <= 1, `[${label}] Bottom-nav wrapped onto multiple rows! tops=${[...tops].join(",")}`);
}

/**
 * Universal Geometric Health Invariant Checker (390x844 mobile & desktop viewports):
 *  1. Zero horizontal overflow on documentElement & key visible containers.
 *  2. All visible buttons & icons have non-zero size, stay within viewport bounds,
 *     and never clip single-line text unless using an explicit ellipsis child span.
 *  3. Zero >1px 2D bounding-box overlap between sibling interactive controls.
 *  4. Every [hidden] element is truly hidden (display: none or 0x0 box).
 */
async function assertGeometricHealth(page, label) {
  const report = await page.evaluate(() => {
    const vw = document.documentElement.clientWidth || window.innerWidth;
    const scrollW = document.documentElement.scrollWidth;
    const issues = [];

    if (scrollW > vw + 1) {
      issues.push(`horizontal_overflow: scrollWidth=${scrollW} > clientWidth=${vw}`);
    }

    function hasHorizontalScrollAncestor(el) {
      let cur = el.parentElement;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        const cs = getComputedStyle(cur);
        if ((cs.overflowX === "auto" || cs.overflowX === "scroll") && cur.scrollWidth > cur.clientWidth + 1) {
          return true;
        }
        cur = cur.parentElement;
      }
      return false;
    }

    function isElementVisible(el) {
      if (!el || el.hasAttribute("hidden")) return false;
      let cur = el;
      while (cur && cur !== document.documentElement) {
        if (cur.hasAttribute && cur.hasAttribute("hidden")) return false;
        const cs = getComputedStyle(cur);
        if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return false;
        // Skip intentionally inactive floating buttons (e.g. scroll-top-btn before scroll)
        if (cur.classList && cur.classList.contains("scroll-top-btn") && !cur.classList.contains("visible")) {
          return false;
        }
        cur = cur.parentElement;
      }
      return true;
    }

    // 4. [hidden] invariant: CSS display:flex/grid must NEVER override [hidden]
    for (const el of document.querySelectorAll("[hidden]")) {
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      if (cs.display !== "none" && (r.width > 0 || r.height > 0)) {
        issues.push(
          `hidden_override: <${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""}${el.className ? "." + String(el.className).trim().split(/\s+/).join(".") : ""}> has [hidden] but display=${cs.display}, box=${Math.round(r.width)}x${Math.round(r.height)}`
        );
      }
    }

    // 1b. Key visible containers stay within viewport width
    const containerSel = [
      ".container",
      ".photo-gallery",
      ".photo-rec-section",
      ".photo-rec-card",
      ".photo-select-bar",
      ".photo-album-detail-head",
      ".modal-card",
      ".store-card",
    ].join(", ");
    for (const c of document.querySelectorAll(containerSel)) {
      if (!isElementVisible(c) || hasHorizontalScrollAncestor(c)) continue;
      const r = c.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      if (r.left < -2 || r.right > vw + 2) {
        issues.push(
          `container_out_of_bounds: .${String(c.className || "").trim().split(/\s+/)[0]} left=${Math.round(r.left)} right=${Math.round(r.right)} vw=${vw}`
        );
      }
    }

    // 2. Visible buttons & icons never clipped or zero-sized
    const interactiveSel = 'button, a.btn, [role="button"]';
    const visibleButtons = [];
    for (const btn of document.querySelectorAll(interactiveSel)) {
      if (!isElementVisible(btn)) continue;
      const cs = getComputedStyle(btn);
      if (cs.pointerEvents === "none") continue;
      const r = btn.getBoundingClientRect();
      const desc = `${btn.tagName.toLowerCase()}[data-action="${btn.getAttribute("data-action") || ""}"]("${(btn.textContent || "").trim().slice(0, 24)}")`;

      if (r.width <= 0 || r.height <= 0) {
        issues.push(`zero_sized_button: ${desc} box=${Math.round(r.width)}x${Math.round(r.height)}`);
        continue;
      }

      const inHScroll = hasHorizontalScrollAncestor(btn);
      if (!inHScroll && (r.left < -1.5 || r.right > vw + 1.5)) {
        issues.push(`clipped_button_viewport: ${desc} left=${Math.round(r.left)} right=${Math.round(r.right)} vw=${vw}`);
      }

      // Check SVG icons inside button
      for (const svg of btn.querySelectorAll("svg")) {
        if (!isElementVisible(svg)) continue;
        const sr = svg.getBoundingClientRect();
        if (sr.width <= 0 || sr.height <= 0) {
          issues.push(`zero_sized_icon: inside ${desc}`);
        } else if (!inHScroll && (sr.left < r.left - 1.5 || sr.right > r.right + 1.5 || sr.top < r.top - 1.5 || sr.bottom > r.bottom + 1.5)) {
          issues.push(`clipped_icon: inside ${desc} svg=[${Math.round(sr.left)},${Math.round(sr.right)}] btn=[${Math.round(r.left)},${Math.round(r.right)}]`);
        }
      }

      // Check single-line button text clipping (allow dedicated ellipsis span whose button itself stays clean)
      if (cs.whiteSpace === "nowrap" && btn.scrollWidth > btn.clientWidth + 2) {
        const hasEllipsisSpan = Array.from(btn.querySelectorAll("span")).some((sp) => {
          const scs = getComputedStyle(sp);
          return scs.textOverflow === "ellipsis" && (scs.overflow === "hidden" || scs.overflowX === "hidden");
        });
        if (!hasEllipsisSpan) {
          issues.push(`clipped_button_text: ${desc} scrollWidth=${btn.scrollWidth} > clientWidth=${btn.clientWidth}`);
        }
      }

      visibleButtons.push({ el: btn, rect: r, pos: cs.position, desc });
    }

    // 3. Zero >1px bounding-box overlap between normal-flow sibling interactive controls
    const byParent = new Map();
    for (const item of visibleButtons) {
      if (item.pos === "absolute" || item.pos === "fixed") continue;
      const parent = item.el.parentElement;
      if (!parent) continue;
      if (!byParent.has(parent)) byParent.set(parent, []);
      byParent.get(parent).push(item);
    }
    for (const siblings of byParent.values()) {
      if (siblings.length < 2) continue;
      for (let i = 0; i < siblings.length; i++) {
        for (let j = i + 1; j < siblings.length; j++) {
          const a = siblings[i];
          const b = siblings[j];
          const ix = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left);
          const iy = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top);
          if (ix > 1.5 && iy > 1.5) {
            issues.push(
              `sibling_overlap: ${a.desc} overlaps ${b.desc} by ${Math.round(ix)}x${Math.round(iy)}px`
            );
          }
        }
      }
    }

    return { vw, scrollW, checkedButtons: visibleButtons.length, issues };
  });

  assert.deepEqual(
    report.issues,
    [],
    `[${label}] Geometric health check failed (vw=${report.vw}, scrollW=${report.scrollW}, buttons=${report.checkedButtons}):\n  - ${report.issues.join("\n  - ")}`
  );
  return report;
}

/**
 * Verify recommendation / bottom action dock vertical containment, navigation clearance,
 * and single-row equal-width 2-col / 3-col grid geometry.
 */
async function assertDockGeometry(page, label, { expectedPrimaryCols = 2, expectedBatchCols = 3 } = {}) {
  const report = await page.evaluate(
    ({ expPrimary, expBatch }) => {
      const vw = document.documentElement.clientWidth || window.innerWidth;
      const vh = window.innerHeight;
      const issues = [];
      const dock = document.querySelector(".photo-select-bar.is-rec-dock");
      if (!dock) {
        return { issues: ["missing_dock: .photo-select-bar.is-rec-dock not found"] };
      }
      const dr = dock.getBoundingClientRect();
      if (dr.width <= 0 || dr.height <= 0) {
        issues.push(`dock_collapsed: ${Math.round(dr.width)}x${Math.round(dr.height)}`);
      }
      if (dr.left < -1.5 || dr.right > vw + 1.5) {
        issues.push(`dock_horizontal_oob: left=${Math.round(dr.left)} right=${Math.round(dr.right)} vw=${vw}`);
      }
      if (dr.top < -1.5 || dr.bottom > vh + 1.5) {
        issues.push(`dock_vertical_oob: top=${Math.round(dr.top)} bottom=${Math.round(dr.bottom)} vh=${vh}`);
      }

      const nav = document.querySelector(".bottom-nav");
      if (nav) {
        const ncs = getComputedStyle(nav);
        const nr = nav.getBoundingClientRect();
        if (ncs.display !== "none" && ncs.visibility !== "hidden" && nr.width > 0 && nr.height > 0) {
          const iy = Math.min(dr.bottom, nr.bottom) - Math.max(dr.top, nr.top);
          if (iy > 1.5) {
            issues.push(`dock_overlaps_bottom_nav: overlapY=${Math.round(iy)}px dock=[${Math.round(dr.top)},${Math.round(dr.bottom)}] nav=[${Math.round(nr.top)},${Math.round(nr.bottom)}]`);
          }
        }
      }

      function checkGrid(sel, expectedCols, rowName, { maxRows = 2 } = {}) {
        const row = dock.querySelector(sel);
        if (!row) {
          issues.push(`missing_dock_row: ${rowName} (${sel})`);
          return;
        }
        const btns = Array.from(row.querySelectorAll(":scope > .btn")).filter((b) => {
          const cs = getComputedStyle(b);
          return !b.hasAttribute("hidden") && cs.display !== "none" && cs.visibility !== "hidden";
        });
        if (btns.length === 0) {
          issues.push(`dock_row_empty_${rowName}`);
          return;
        }
        const rects = btns.map((b) => b.getBoundingClientRect());
        // Group buttons into visual rows by top coordinate (<= 2.5px tolerance)
        const visualRows = [];
        for (const r of rects) {
          let placed = false;
          for (const vr of visualRows) {
            if (Math.abs(vr.top - r.top) <= 2.5) {
              vr.items.push(r);
              placed = true;
              break;
            }
          }
          if (!placed) visualRows.push({ top: r.top, items: [r] });
        }
        const expectedRows = Math.ceil(btns.length / expectedCols);
        if (visualRows.length !== expectedRows) {
          issues.push(
            `dock_row_wrapped_${rowName}: expected ${expectedRows} row(s) of ${expectedCols} cols for ${btns.length} buttons, got ${visualRows.length} visual row(s) (counts=${visualRows.map((v) => v.items.length).join(",")})`
          );
        }
        if (visualRows.length > maxRows) {
          issues.push(`dock_row_too_many_rows_${rowName}: rows=${visualRows.length} > maxRows=${maxRows}`);
        }
        for (let idx = 0; idx < visualRows.length; idx++) {
          const cnt = visualRows[idx].items.length;
          if (cnt > 3) {
            issues.push(`dock_row_exceeds_3_${rowName}: row ${idx} has ${cnt} buttons`);
          }
          if (idx < visualRows.length - 1 && cnt !== expectedCols) {
            issues.push(`dock_row_col_mismatch_${rowName}: row ${idx} expected ${expectedCols} cols, got ${cnt}`);
          }
        }
        const widths = rects.map((r) => r.width);
        const widthSpread = Math.max(...widths) - Math.min(...widths);
        if (widthSpread > 3.5) {
          issues.push(`dock_row_uneven_widths_${rowName}: widthSpread=${Math.round(widthSpread)}px widths=${widths.map((w) => Math.round(w)).join(",")}`);
        }
      }

      if (expPrimary > 0) checkGrid(".photo-rec-dock-primary", expPrimary, "primary", { maxRows: 1 });
      if (expBatch > 0) checkGrid(".photo-select-bar-actions", expBatch, "batch", { maxRows: 2 });
      if (expBatch === 0) {
        // Preview docks keep only recommendation actions visible; generic batch ops live in the dock "⋯" menu
        if (dock.querySelector(".photo-select-bar-actions")) issues.push("rec_dock_exposes_generic_batch_row");
        const menu = dock.querySelector(".photo-select-bar-tools .action-more-menu");
        if (!menu) {
          issues.push("rec_dock_missing_more_menu");
        } else {
          for (const act of ["photo-batch-download", "photo-batch-fav", "photo-batch-share", "photo-batch-delete"]) {
            if (!menu.querySelector(`[data-action="${act}"]`)) issues.push(`rec_dock_menu_missing_${act}`);
          }
          const isClusterDock = Boolean(dock.querySelector('[data-action="photo-rec-add-selected-existing-cluster"]'));
          const isExistingTargetDock = Boolean(dock.querySelector('[data-action="photo-rec-add-selected-target"]'));
          if (isClusterDock && menu.querySelector('[data-action="photo-batch-album"]')) {
            issues.push("rec_dock_menu_duplicates_album_intent");
          }
          if (isExistingTargetDock && !menu.querySelector('[data-action="photo-batch-album"]')) {
            issues.push("rec_dock_menu_missing_photo-batch-album");
          }
        }
      }

      return { issues, dockTop: Math.round(dr.top), dockBottom: Math.round(dr.bottom), vh };
    },
    { expPrimary: expectedPrimaryCols, expBatch: expectedBatchCols }
  );

  assert.deepEqual(
    report.issues,
    [],
    `[${label}] Dock geometry check failed:\n  - ${report.issues.join("\n  - ")}`
  );
  return report;
}

function waitWithTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms waiting for ${label}`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function maybeSaveGuardScreenshot(page, fileName) {
  const dir = (process.env.UI_GUARD_SCREENSHOT_DIR || "").trim();
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, fileName);
  await page.screenshot({ path: out, fullPage: false });
}

/**
 * Modal sheet scroll invariant (all `.modal-card` dialogs): the card is a fixed flex column that never scrolls;
 * `.modal-header` is an opaque band pinned to the top and only `.modal-body` scrolls beneath it. Scrolling the
 * body by `scrollBy` px with the mouse wheel must leave the header where it was, never let body content appear
 * above it (the mobile grabber gap) or behind it (translucent header), and still reach the body's last element.
 */
async function assertModalPinnedHeaderScroll(page, cardSel, label, { scrollBy = 200, beforeShot = "", afterShot = "" } = {}) {
  const probe = (sel) =>
    page.evaluate((cardSel) => {
      const card = document.querySelector(cardSel);
      if (!card) return { missing: true };
      const header = card.querySelector(":scope > .modal-header");
      const body = card.querySelector(":scope > .modal-body");
      const strays = Array.from(card.children)
        .filter((el) => !/(^|\s)modal-(header|body|footer)(\s|$)/.test(el.className))
        .map((el) => `<${el.tagName.toLowerCase()}.${String(el.className).trim().split(/\s+/).join(".")}>`);
      const cr = card.getBoundingClientRect();
      const hr = header ? header.getBoundingClientRect() : null;
      const br = body ? body.getBoundingClientRect() : null;
      // Probe every point of the band from the card's top edge to the header's bottom edge: nothing there may belong
      // to the scrolling body (it would be visible in the grabber gap or under the header).
      const leaks = [];
      if (hr) {
        for (let y = Math.ceil(cr.top) + 1; y < Math.floor(hr.bottom); y += 2) {
          for (const x of [cr.left + 24, cr.left + cr.width / 2, cr.right - 24]) {
            const hit = document.elementFromPoint(x, y);
            if (hit && body && body.contains(hit)) leaks.push(`${Math.round(x)},${y}:${hit.tagName.toLowerCase()}`);
          }
        }
      }
      const bg = header ? getComputedStyle(header).backgroundColor : "";
      // Effective opacity of the header band: its own opacity times every ancestor's up to (and including) the card.
      let opacity = 1;
      for (let el = header; el && el !== card.parentElement; el = el.parentElement) opacity *= Number(getComputedStyle(el).opacity);
      const alpha = /rgba\(/.test(bg) ? Number(bg.replace(/^.*,\s*([\d.]+)\)$/, "$1")) : bg && bg !== "transparent" ? 1 : 0;
      const last = body ? body.lastElementChild : null;
      const lr = last ? last.getBoundingClientRect() : null;
      return {
        strays,
        hasHeader: Boolean(header),
        hasBody: Boolean(body),
        cardOverflowY: getComputedStyle(card).overflowY,
        cardScrollTop: card.scrollTop,
        bodyScrollTop: body ? body.scrollTop : -1,
        bodyMaxScroll: body ? body.scrollHeight - body.clientHeight : -1,
        cardTop: cr.top,
        cardBottom: cr.bottom,
        headerTop: hr ? hr.top : null,
        headerBottom: hr ? hr.bottom : null,
        bodyTop: br ? br.top : null,
        bodyBottom: br ? br.bottom : null,
        headerAlpha: alpha,
        headerBg: bg,
        headerOpacity: opacity,
        leaks: leaks.slice(0, 6),
        lastBottom: lr ? lr.bottom : null,
        vh: window.innerHeight,
      };
    }, sel);

  const before = await probe(cardSel);
  assert.ok(!before.missing, `[${label}] modal ${cardSel} not found`);
  assert.deepEqual(before.strays, [], `[${label}] every .modal-card child must be .modal-header / .modal-body / .modal-footer`);
  assert.ok(before.hasHeader && before.hasBody, `[${label}] modal must have .modal-header and .modal-body`);
  assert.equal(before.cardOverflowY, "hidden", `[${label}] .modal-card must not be a scroll container (overflow-y=${before.cardOverflowY})`);
  assert.equal(before.headerAlpha, 1, `[${label}] .modal-header background must be opaque before scrolling, got ${before.headerBg}`);
  assert.equal(before.headerOpacity, 1, `[${label}] .modal-header must be fully opaque (opacity) before scrolling, got ${before.headerOpacity}`);
  assert.ok(before.bodyMaxScroll >= scrollBy, `[${label}] fixture body must overflow by >= ${scrollBy}px to exercise scrolling (max ${before.bodyMaxScroll})`);
  if (beforeShot) await maybeSaveGuardScreenshot(page, beforeShot);

  const box = await page.locator(cardSel).boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height * 0.6);
  await page.mouse.wheel(0, scrollBy);
  await page.waitForFunction(
    ({ cardSel, scrollBy }) => {
      const card = document.querySelector(cardSel);
      const body = card && card.querySelector(":scope > .modal-body");
      return Boolean(card && ((body && body.scrollTop >= scrollBy - 1) || card.scrollTop >= scrollBy - 1));
    },
    { cardSel, scrollBy },
    { timeout: 3000 }
  ).catch(() => {});
  const after = await probe(cardSel);
  if (afterShot) await maybeSaveGuardScreenshot(page, afterShot);
  assert.equal(after.cardScrollTop, 0, `[${label}] wheel must scroll .modal-body, not the card (card.scrollTop=${after.cardScrollTop})`);
  assert.ok(Math.abs(after.bodyScrollTop - scrollBy) <= 1, `[${label}] .modal-body must scroll by ${scrollBy}px, got ${after.bodyScrollTop}`);
  assert.ok(Math.abs(after.headerTop - before.headerTop) <= 0.5, `[${label}] .modal-header must stay pinned (top ${before.headerTop} -> ${after.headerTop})`);
  assert.ok(after.headerTop >= after.cardTop - 0.5, `[${label}] .modal-header must stay inside the card`);
  assert.ok(after.bodyTop >= after.headerBottom - 0.5, `[${label}] .modal-body viewport must start below the header (${after.bodyTop} < ${after.headerBottom})`);
  assert.deepEqual(after.leaks, [], `[${label}] scrolled body content must never show above or behind .modal-header`);
  assert.equal(after.headerAlpha, 1, `[${label}] .modal-header background must stay opaque after scrolling, got ${after.headerBg}`);
  assert.equal(after.headerOpacity, 1, `[${label}] .modal-header must stay fully opaque (opacity) after scrolling, got ${after.headerOpacity}`);

  await page.locator(`${cardSel} > .modal-body`).evaluate((el) => (el.scrollTop = el.scrollHeight));
  const end = await probe(cardSel);
  assert.ok(end.bodyScrollTop >= end.bodyMaxScroll - 1, `[${label}] .modal-body must scroll to its end`);
  assert.ok(end.lastBottom <= end.bodyBottom + 1 && end.lastBottom <= end.vh + 1, `[${label}] last body element must be reachable inside the sheet (${end.lastBottom} > ${end.bodyBottom}/${end.vh})`);
  assert.ok(end.cardBottom <= end.vh + 1, `[${label}] modal sheet must stay inside the viewport`);
  assert.equal(end.cardScrollTop, 0, `[${label}] card must still not scroll after scrolling body to the end`);
  await page.locator(`${cardSel} > .modal-body`).evaluate((el) => (el.scrollTop = 0));
}

/**
 * Long modal titles (unbroken Latin runs from album / share names) must wrap or ellipsize inside the header and
 * never push the header's close button out of the card: the button stays fully inside the card and the viewport,
 * is the topmost element at its centre (clickable), and no header child overflows the card horizontally.
 */
async function assertModalCloseButtonVisible(page, cardSel, closeSel, label) {
  const r = await page.evaluate(
    ({ cardSel, closeSel }) => {
      const card = document.querySelector(cardSel);
      const header = card && card.querySelector(":scope > .modal-header");
      const btn = card && card.querySelector(closeSel);
      if (!btn) return { missing: true };
      const cr = card.getBoundingClientRect();
      const br = btn.getBoundingClientRect();
      const title = header.querySelector(".modal-title");
      const tr = title.getBoundingClientRect();
      const textEl = title.querySelector(":scope > span") || title;
      const lineHeight = parseFloat(getComputedStyle(textEl).lineHeight) || parseFloat(getComputedStyle(textEl).fontSize) * 1.4; // "normal" ≈ 1.2–1.35em
      const hs = getComputedStyle(header);
      const headerChrome = parseFloat(hs.paddingTop) + parseFloat(hs.paddingBottom) + parseFloat(hs.borderTopWidth) + parseFloat(hs.borderBottomWidth);
      const hit = document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2);
      return {
        card: { left: cr.left, right: cr.right },
        btn: { left: br.left, right: br.right, top: br.top, bottom: br.bottom, width: br.width, height: br.height },
        titleRight: tr.right,
        titleHeight: tr.height,
        headerHeight: header.getBoundingClientRect().height,
        lineHeight,
        headerChrome,
        titleOverflow: title.scrollWidth - title.clientWidth,
        headerOverflow: header.scrollWidth - header.clientWidth,
        hitIsButton: Boolean(hit && btn.contains(hit)),
        vw: innerWidth,
        vh: innerHeight,
      };
    },
    { cardSel, closeSel }
  );
  assert.ok(!r.missing, `[${label}] close button ${closeSel} not found`);
  assert.ok(r.btn.width >= 32 && r.btn.height >= 32, `[${label}] close button must keep its tap size: ${JSON.stringify(r.btn)}`);
  assert.ok(
    r.btn.left >= r.card.left - 0.5 && r.btn.right <= r.card.right + 0.5 && r.btn.right <= r.vw + 0.5 && r.btn.top >= 0 && r.btn.bottom <= r.vh,
    `[${label}] close button must sit fully inside the card and viewport: ${JSON.stringify(r)}`
  );
  assert.ok(r.titleRight <= r.btn.left + 0.5, `[${label}] title must end before the close button: ${JSON.stringify(r)}`);
  assert.ok(r.headerOverflow <= 0 && r.titleOverflow <= 1, `[${label}] header/title must not overflow horizontally: ${JSON.stringify(r)}`);
  assert.equal(r.hitIsButton, true, `[${label}] close button must be the topmost element at its centre (clickable)`);
  // At most 3 title lines: a long name must not grow the pinned header and eat the body's height.
  assert.ok(r.titleHeight <= 3 * r.lineHeight + 1, `[${label}] title must clamp to 3 lines: ${JSON.stringify(r)}`);
  assert.ok(r.headerHeight <= Math.max(3 * r.lineHeight, r.btn.height) + r.headerChrome + 1, `[${label}] header height must stay bounded: ${JSON.stringify(r)}`);
}

/**
 * Click an action that may live inside a "⋯ 更多" overflow menu (UI_PATTERNS §6): if the item is not
 * visible, open its owning `.action-more` menu first, then click the now-visible menu item.
 */
async function clickMenuItem(page, itemSel) {
  const item = page.locator(itemSel).first();
  await item.waitFor({ state: "attached" });
  if (!(await item.isVisible())) {
    await item
      .locator('xpath=ancestor::div[contains(concat(" ", normalize-space(@class), " "), " action-more ")][1]')
      .locator('[data-action="action-more-toggle"]')
      .click();
    await item.waitFor({ state: "visible" });
  }
  await item.click();
}

/**
 * Button Polish invariants (UI_PATTERNS §6):
 *  1. Every visible `.btn` is >= 34px tall (36px tier; topbar pills may use 34px on phones).
 *  2. Buttons sharing one visual row inside an action container differ by <= 2px in height
 *     (no 30px pill next to a 36px icon square).
 *  3. Zero literal "undefined" / "NaN" text inside cards, headers, link rows and modals.
 */
async function assertButtonPolish(page, label) {
  const issues = await page.evaluate(() => {
    const out = [];
    const isVis = (el) => {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      return typeof el.checkVisibility === "function"
        ? el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
        : getComputedStyle(el).visibility !== "hidden";
    };
    for (const b of document.querySelectorAll("main .btn, .modal-card .btn, .topbar .btn")) {
      if (!isVis(b)) continue;
      const h = b.getBoundingClientRect().height;
      if (h < 33.5) out.push(`btn_too_short: "${(b.textContent || b.getAttribute("aria-label") || "").trim().slice(0, 24)}" h=${h.toFixed(1)}`);
    }
    const containers = document.querySelectorAll(
      [
        ".topbar-right",
        ".photo-album-detail-actions",
        ".photo-gallery-head",
        ".photo-subtoolbar",
        ".photo-link-row",
        ".card-footer",
        ".mine-actions-row",
        ".photo-rec-card",
        ".detail-actions",
        ".owner-bar",
        ".photo-select-bar",
        ".settings-account-actions",
        ".member-invite-row",
      ].join(",")
    );
    for (const c of containers) {
      if (!isVis(c)) continue;
      const ctrls = Array.from(c.querySelectorAll(".btn, .user-chip")).filter((b) => !b.closest(".action-more-menu") && isVis(b));
      const rows = [];
      for (const b of ctrls) {
        const r = b.getBoundingClientRect();
        const cy = r.top + r.height / 2;
        let row = rows.find((x) => Math.abs(x.cy - cy) <= 4);
        if (!row) rows.push((row = { cy, items: [] }));
        row.items.push({ h: r.height, t: (b.textContent || b.getAttribute("aria-label") || "").trim().slice(0, 16) });
      }
      for (const row of rows) {
        if (row.items.length < 2) continue;
        const hs = row.items.map((i) => i.h);
        const spread = Math.max(...hs) - Math.min(...hs);
        if (spread > 2) {
          out.push(`row_height_mismatch in .${String(c.className).split(" ")[0]}: ${row.items.map((i) => `${i.t}=${i.h.toFixed(1)}`).join(", ")}`);
        }
      }
    }
    for (const el of document.querySelectorAll(".photo-rec-card, .photo-album-detail-head, .photo-link-row, .store-card, .modal-card")) {
      if (!isVis(el)) continue;
      const txt = el.innerText || "";
      if (/\bundefined\b|\bNaN\b/.test(txt)) out.push(`literal_undefined_text in .${String(el.className).split(" ")[0]}: ${JSON.stringify(txt.slice(0, 80))}`);
    }
    return out;
  });
  assert.deepEqual(issues, [], `[${label}] Button polish check failed:\n  - ${issues.join("\n  - ")}`);
}

/**
 * Detail headers (album / person / search / duplicates): ONE action row, at most `maxControls` visible controls
 * (2 high-frequency buttons + 1 "⋯"), every control 36px, nothing past the viewport edge.
 */
async function assertDetailHeaderRow(page, label, { maxControls = 3, expectMenu = null, minControls = 1 } = {}) {
  const g = await page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const actions = document.querySelector(".photo-album-detail-head .photo-album-detail-actions");
    if (!actions) return { missing: true, vw, scrollW: document.documentElement.scrollWidth };
    const ctrls = Array.from(actions.children)
      .map((ch) => (ch.classList.contains("action-more") ? ch.querySelector(".action-more-btn") : ch))
      .filter((b) => b && b.getBoundingClientRect().width > 0)
      .map((b) => {
        const r = b.getBoundingClientRect();
        return { text: (b.textContent || b.getAttribute("aria-label") || "").trim(), top: r.top, h: r.height, left: r.left, right: r.right, isMenu: b.classList.contains("action-more-btn") };
      });
    return { vw, scrollW: document.documentElement.scrollWidth, ctrls };
  });
  assert.ok(!g.missing, `[${label}] .photo-album-detail-actions missing`);
  const c = g.ctrls;
  assert.ok(c.length >= minControls && c.length <= maxControls, `[${label}] header must show ${minControls}..${maxControls} controls, got ${c.length}: ${c.map((x) => x.text).join(" | ")}`);
  if (c.length > 0) {
    const tops = c.map((x) => x.top);
    assert.ok(Math.max(...tops) - Math.min(...tops) <= 2, `[${label}] header actions wrapped onto several rows: tops=${tops.map(Math.round).join(",")}`);
    for (const x of c) {
      assert.ok(Math.abs(x.h - 36) <= 1, `[${label}] header control "${x.text}" must be 36px tall, got ${x.h.toFixed(1)}`);
      assert.ok(x.left >= -0.5 && x.right <= g.vw + 0.5, `[${label}] header control "${x.text}" clipped (${Math.round(x.left)}..${Math.round(x.right)} vw=${g.vw})`);
    }
  }
  if (expectMenu !== null) {
    assert.equal(c.some((x) => x.isMenu), expectMenu, `[${label}] header "⋯" menu presence must be ${expectMenu}`);
  }
  assert.ok(g.scrollW <= g.vw + 1, `[${label}] horizontal overflow scrollWidth=${g.scrollW} > ${g.vw}`);
  return c;
}

/** Open the "⋯" menu inside `scopeSel`, assert it is fully on-screen, and return its item descriptors. */
async function openMoreMenu(page, scopeSel, label) {
  await page.click(`${scopeSel} [data-action="action-more-toggle"]`);
  await page.waitForSelector(`${scopeSel} .action-more-menu:not([hidden])`);
  const m = await page.evaluate((sel) => {
    const menu = document.querySelector(`${sel} .action-more-menu:not([hidden])`);
    const btn = document.querySelector(`${sel} [data-action="action-more-toggle"]`);
    const r = menu.getBoundingClientRect();
    return {
      expanded: btn.getAttribute("aria-expanded"),
      rect: { left: r.left, right: r.right, top: r.top, bottom: r.bottom },
      vw: document.documentElement.clientWidth,
      vh: window.innerHeight,
      items: Array.from(menu.querySelectorAll(".action-more-item")).map((it) => {
        try {
          it.scrollIntoView({ block: "nearest" });
        } catch (_e) {}
        const ir = it.getBoundingClientRect();
        const hitEl = document.elementFromPoint((ir.left + ir.right) / 2, (ir.top + ir.bottom) / 2);
        return {
          action: it.getAttribute("data-action"),
          text: it.textContent.trim(),
          danger: it.classList.contains("is-danger"),
          h: ir.height,
          w: ir.width,
          hit: Boolean(hitEl && it.contains(hitEl)),
        };
      }),
    };
  }, scopeSel);
  assert.equal(m.expanded, "true", `[${label}] ⋯ toggle must expose aria-expanded=true while open`);
  assert.ok(m.rect.left >= -0.5 && m.rect.right <= m.vw + 0.5 && m.rect.top >= -0.5 && m.rect.bottom <= m.vh + 0.5, `[${label}] ⋯ menu off-screen: ${JSON.stringify(m.rect)} vw=${m.vw} vh=${m.vh}`);
  for (const it of m.items) {
    assert.ok(it.h >= 39.5 && it.w > 0, `[${label}] menu item "${it.text}" must be a >=40px visible row, got ${it.w.toFixed(0)}x${it.h.toFixed(1)}`);
    assert.ok(it.hit, `[${label}] menu item "${it.text}" center is occluded by another layer`);
  }
  return m.items;
}

/** Multi-select dock: every visual row fills the full dock width (no orphan gap), <= 3 buttons per row. */
async function assertSelectDockFills(page, label) {
  const g = await page.evaluate(() => {
    const row = document.querySelector(".photo-select-bar .photo-select-bar-actions");
    if (!row) return { missing: true };
    const rr = row.getBoundingClientRect();
    const btns = Array.from(row.querySelectorAll(":scope > .btn")).map((b) => b.getBoundingClientRect());
    const rows = [];
    for (const r of btns) {
      let vr = rows.find((x) => Math.abs(x.top - r.top) <= 2.5);
      if (!vr) rows.push((vr = { top: r.top, items: [] }));
      vr.items.push(r);
    }
    return {
      width: rr.width,
      rows: rows.map((vr) => ({ n: vr.items.length, left: Math.min(...vr.items.map((i) => i.left)) - rr.left, right: rr.right - Math.max(...vr.items.map((i) => i.right)), hs: vr.items.map((i) => i.height) })),
    };
  });
  assert.ok(!g.missing, `[${label}] multi-select dock actions row missing`);
  for (const [i, r] of g.rows.entries()) {
    assert.ok(r.n <= 3, `[${label}] dock row ${i} has ${r.n} buttons (> 3)`);
    assert.ok(Math.abs(r.left) <= 1.5 && Math.abs(r.right) <= 1.5, `[${label}] dock row ${i} leaves an orphan gap (left=${r.left.toFixed(1)} right=${r.right.toFixed(1)})`);
    assert.ok(Math.max(...r.hs) - Math.min(...r.hs) <= 1, `[${label}] dock row ${i} heights differ: ${r.hs.join(",")}`);
  }
  return g;
}

/**
 * Sticky control bar frosted fade backing:
 *  - computed ::before carries a top-down opaque -> transparent gradient + blur(14px) saturate(160%) + feathered mask,
 *    covers the gap under the topbar and ends in a 12–18px fade tail, without leaving the viewport;
 *  - REAL pixel probe: a black layer is slid underneath the bar; the gap between two pills must stay bright
 *    (no bleed-through of content scrolling underneath), while the area just past the fade tail shows the probe
 *    again (it is a soft fade, not a hard opaque slab).
 */
async function assertStickyFadeBacking(page, label, barSel = ".tab-control-bar.smart-sticky-bar") {
  const info = await page.evaluate((sel) => {
    const bar = document.querySelector(sel);
    if (!bar) return { missing: true };
    const cs = getComputedStyle(bar);
    const ps = getComputedStyle(bar, "::before");
    const r = bar.getBoundingClientRect();
    const pills = Array.from(bar.querySelectorAll(".unified-seg-btn"))
      .map((b) => b.getBoundingClientRect())
      .filter((p) => p.width > 0 && p.right <= document.documentElement.clientWidth);
    return {
      position: cs.position,
      content: ps.content,
      bg: ps.backgroundImage,
      backdrop: ps.backdropFilter || ps.webkitBackdropFilter || "",
      mask: ps.maskImage || ps.webkitMaskImage || "",
      top: parseFloat(ps.top),
      bottom: parseFloat(ps.bottom),
      left: parseFloat(ps.left),
      right: parseFloat(ps.right),
      pointerEvents: ps.pointerEvents,
      tailVar: parseFloat(getComputedStyle(bar).getPropertyValue("--sticky-fade-tail")),
      marginBottom: parseFloat(cs.marginBottom),
      // Design: 24px soft fade-out band on mobile (<= 760px layout), 28px on desktop
      tail: window.matchMedia("(max-width: 760px)").matches ? 24 : 28,
      rect: { left: r.left, right: r.right, top: r.top, bottom: r.bottom, height: r.height },
      pills: pills.map((p) => ({ left: p.left, right: p.right, top: p.top, bottom: p.bottom })),
      vw: document.documentElement.clientWidth,
      hidden: document.body.classList.contains("smart-bar-hidden"),
    };
  }, barSel);
  assert.ok(!info.missing, `[${label}] sticky bar ${barSel} missing`);
  assert.equal(info.hidden, false, `[${label}] sticky bar must be revealed for the fade probe`);
  assert.equal(info.position, "sticky", `[${label}] ${barSel} must stay position: sticky`);
  assert.ok(info.content && info.content !== "none", `[${label}] sticky bar must render a ::before frosted backing`);
  assert.ok(/linear-gradient/.test(info.bg), `[${label}] backing must be a linear-gradient, got ${info.bg}`);
  const alphas = [...info.bg.matchAll(/rgba?\(([^)]+)\)/g)].map((mm) => {
    const parts = mm[1].split(",").map((s) => parseFloat(s));
    return parts.length >= 4 ? parts[3] : 1;
  });
  assert.ok(alphas.length >= 2 && alphas[0] >= 0.85, `[${label}] backing must start near-opaque (alpha >= 0.85), got ${alphas.join(",")}`);
  assert.ok(alphas[alphas.length - 1] <= 0.01, `[${label}] backing must fade to transparent at the bottom, got ${alphas.join(",")}`);
  assert.ok(/blur\(14px\)/.test(info.backdrop) && /saturate\(1\.6\)|saturate\(160%\)/.test(info.backdrop), `[${label}] backing needs backdrop-filter blur(14px) saturate(160%), got "${info.backdrop}"`);
  assert.ok(/linear-gradient/.test(info.mask), `[${label}] backing needs a feathered mask-image, got "${info.mask}"`);
  assert.equal(info.pointerEvents, "none", `[${label}] backing must not intercept taps`);
  assert.ok(info.top <= -6, `[${label}] backing must cover the gap under the topbar (top=${info.top})`);
  assert.equal(info.tailVar, info.tail, `[${label}] --sticky-fade-tail must be ${info.tail}px at this width (mobile 24px / desktop 28px), got ${info.tailVar}px`);
  assert.ok(Math.abs(info.bottom + info.tail) <= 0.5, `[${label}] fade tail must extend ${info.tail}px below the bar (bottom=${info.bottom})`);
  assert.ok(Math.abs(info.marginBottom - info.tail) <= 0.5, `[${label}] bar bottom spacing must equal the fade tail (${info.tail}px) so the band ends where the next row starts, got ${info.marginBottom}px`);
  assert.ok(info.rect.left + info.left >= -0.5 && info.rect.right - info.right <= info.vw + 0.5, `[${label}] backing must stay inside the viewport`);
  assert.ok(info.pills.length >= 2, `[${label}] need >= 2 visible pills for the gap probe`);

  const p0 = info.pills[0];
  const p1 = info.pills[1];
  const gapX = (p0.right + p1.left) / 2;
  const probeTop = info.rect.top - 10;
  await page.evaluate(({ top, height }) => {
    const d = document.createElement("div");
    d.id = "__sticky_fade_probe__";
    d.style.cssText = `position:fixed;left:0;right:0;top:${top}px;height:${height}px;background:#000;z-index:1;pointer-events:none`;
    document.body.appendChild(d);
  }, { top: probeTop, height: info.rect.height + 70 });
  try {
    await page.waitForTimeout(60);
    const lumOf = async (clip) => {
      const buf = await page.screenshot({ clip });
      return page.evaluate(async (b64) => {
        const img = new Image();
        img.src = `data:image/png;base64,${b64}`;
        await img.decode();
        const cv = document.createElement("canvas");
        cv.width = img.width;
        cv.height = img.height;
        const g = cv.getContext("2d");
        g.drawImage(img, 0, 0);
        const d = g.getImageData(0, 0, cv.width, cv.height).data;
        let min = 255;
        let max = 0;
        for (let i = 0; i < d.length; i += 4) {
          const l = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
          if (l < min) min = l;
          if (l > max) max = l;
        }
        return { min, max };
      }, buf.toString("base64"));
    };
    const midY = (p0.top + p0.bottom) / 2;
    const gapLum = await lumOf({ x: Math.max(0, gapX - 1), y: Math.max(0, midY - 5), width: 2, height: 10 });
    assert.ok(gapLum.min >= 200, `[${label}] content bleeds through the gap between pills (min luminance ${gapLum.min.toFixed(0)} < 200)`);
    const pastTail = await lumOf({ x: Math.max(0, gapX - 1), y: info.rect.bottom + info.tail + 2, width: 2, height: 6 });
    assert.ok(pastTail.max <= 80, `[${label}] backing must fade out below the bar instead of a hard opaque slab (luminance past tail ${pastTail.max.toFixed(0)})`);
    const midTail = await lumOf({ x: Math.max(0, gapX - 1), y: info.rect.bottom + Math.round(info.tail * 0.45), width: 2, height: 3 });
    assert.ok(
      midTail.min > pastTail.max + 8 && midTail.max < gapLum.min - 8,
      `[${label}] fade tail interior must transition smoothly between pill gap (${gapLum.min.toFixed(0)}) and past-tail (${pastTail.max.toFixed(0)}), got [${midTail.min.toFixed(0)}, ${midTail.max.toFixed(0)}]`
    );
    // Long, soft fade: luminance over the black probe must fall step by step across the whole band (25% → 50% → 75%)
    // instead of dropping off right under the pills
    const steps = [];
    for (const f of [0.25, 0.5, 0.75]) {
      steps.push(await lumOf({ x: Math.max(0, gapX - 1), y: Math.round(info.rect.bottom + info.tail * f) - 1, width: 2, height: 2 }));
    }
    const means = steps.map((st) => (st.min + st.max) / 2);
    assert.ok(
      means[0] >= 150 && means[0] - means[1] >= 15 && means[1] - means[2] >= 15 && means[2] >= pastTail.max + 4,
      `[${label}] fade tail interior must be a long gradual fade over ${info.tail}px (25/50/75% luminance ${means.map((x) => x.toFixed(0)).join(" → ")}, past-tail ${pastTail.max.toFixed(0)})`
    );
  } finally {
    await page.evaluate(() => document.getElementById("__sticky_fade_probe__")?.remove());
  }
}

/**
 * Topbar + page-opening sticky control bar must read as ONE header surface (no colour layering):
 *  - while the bar is revealed the topbar drops its own fill / blur / hairline and the bar's ::before backing spans
 *    the whole topbar area edge to edge (no inset rectangle, no page-gradient strip under the topbar) without
 *    causing horizontal overflow;
 *  - the bar rests exactly where it sticks (bar.top - topbar.bottom == --sticky-bar-gap: 14px mobile / 18px desktop),
 *    at scrollTop 0 and stuck — zero jump;
 *  - REAL pixel probe: with a black layer under the header, the control-free columns at both viewport edges and the
 *    centre strip between topbar and pills read as one uniform bright surface (no black gap strip, no edge
 *    rectangle, no hairline or alpha step between topbar and bar).
 */
async function assertUnifiedHeaderSurface(page, label, barSel = ".tab-control-bar.smart-sticky-bar") {
  const info = await page.evaluate((sel) => {
    const topbar = document.querySelector(".topbar");
    const bar = document.querySelector(sel);
    if (!topbar || !bar) return { missing: true };
    const tcs = getComputedStyle(topbar);
    const ps = getComputedStyle(bar, "::before");
    const tr = topbar.getBoundingClientRect();
    const br = bar.getBoundingClientRect();
    const pills = Array.from(bar.querySelectorAll(".unified-seg-btn, .tab-gear-btn"))
      .map((b) => b.getBoundingClientRect())
      .filter((p) => p.width > 0);
    const alphaOf = (c) => {
      const m = /rgba?\(([^)]+)\)/.exec(c || "");
      if (!m) return c === "transparent" ? 0 : 1;
      const parts = m[1].split(",").map((x) => parseFloat(x));
      return parts.length >= 4 ? parts[3] : 1;
    };
    return {
      // Unified mode needs true adjacency: bar opens main.container, and main follows the topbar directly or only
      // an EMPTY #update-banner-slot (no visible banner in between)
      adjacent: (() => {
        const main = bar.parentElement;
        if (!main || !main.matches("main.container") || main.firstElementChild !== bar) return false;
        const shell = main.parentElement;
        if (!shell || shell.id !== "app-shell-body" || shell.previousElementSibling !== topbar) return false;
        let prev = main.previousElementSibling;
        while (prev) {
          if (!(prev.id === "update-banner-slot" && prev.children.length === 0 && !prev.textContent.trim())) return false;
          prev = prev.previousElementSibling;
        }
        return true;
      })(),
      hidden: document.body.classList.contains("smart-bar-hidden"),
      topbarBgAlpha: alphaOf(tcs.backgroundColor),
      topbarBackdrop: tcs.backdropFilter || tcs.webkitBackdropFilter || "none",
      topbarBorderAlpha: parseFloat(tcs.borderBottomWidth) > 0 ? alphaOf(tcs.borderBottomColor) : 0,
      topbar: { top: tr.top, bottom: tr.bottom },
      bar: { top: br.top, bottom: br.bottom },
      backing: {
        left: br.left + parseFloat(ps.left),
        right: br.right - parseFloat(ps.right),
        top: br.top + parseFloat(ps.top),
      },
      gapVar: parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--sticky-bar-gap")),
      // Design rhythm: 14px under the topbar on mobile (<= 760px layout), 18px on desktop
      gap: window.matchMedia("(max-width: 760px)").matches ? 14 : 18,
      pillsTop: pills.length ? Math.min(...pills.map((p) => p.top)) : br.top,
      vw: document.documentElement.clientWidth,
      scrollW: document.documentElement.scrollWidth,
    };
  }, barSel);
  assert.ok(!info.missing, `[${label}] topbar or sticky bar ${barSel} missing`);
  assert.ok(info.adjacent, `[${label}] ${barSel} must open main.container right under the topbar (no visible banner between) to share the topbar surface`);
  assert.equal(info.hidden, false, `[${label}] sticky bar must be revealed for the unified header probe`);
  assert.ok(info.scrollW <= info.vw + 1, `[${label}] full-bleed backing must not cause horizontal overflow (${info.scrollW} > ${info.vw})`);
  assert.ok(
    info.topbarBgAlpha <= 0.01 && info.topbarBackdrop === "none" && info.topbarBorderAlpha <= 0.01,
    `[${label}] topbar must hand its fill / blur / hairline to the bar backing (one header surface), got bg alpha ${info.topbarBgAlpha}, backdrop "${info.topbarBackdrop}", border alpha ${info.topbarBorderAlpha}`
  );
  assert.equal(info.gapVar, info.gap, `[${label}] --sticky-bar-gap must be ${info.gap}px at this width (mobile 14px / desktop 18px), got ${info.gapVar}px`);
  assert.ok(
    Math.abs(info.bar.top - info.topbar.bottom - info.gap) <= 0.75,
    `[${label}] bar must sit exactly --sticky-bar-gap (${info.gap}px) under the topbar, got gap ${(info.bar.top - info.topbar.bottom).toFixed(2)}px`
  );
  assert.ok(
    info.backing.left <= 0.5 && info.backing.right >= info.vw - 0.5,
    `[${label}] header backing must reach both viewport edges (no inset rectangle), got ${info.backing.left.toFixed(1)}..${info.backing.right.toFixed(1)} of ${info.vw}`
  );
  assert.ok(info.backing.top <= info.topbar.top + 0.5, `[${label}] header backing must extend behind the topbar (top=${info.backing.top.toFixed(1)})`);

  await page.evaluate((h) => {
    const d = document.createElement("div");
    d.id = "__header_surface_probe__";
    d.style.cssText = `position:fixed;left:0;right:0;top:0;height:${h}px;background:#000;z-index:1;pointer-events:none`;
    document.body.appendChild(d);
  }, Math.ceil(info.bar.bottom) + 40);
  try {
    await page.waitForTimeout(60);
    const statsOf = async (clip) => {
      const buf = await page.screenshot({ clip });
      return page.evaluate(async (b64) => {
        const img = new Image();
        img.src = `data:image/png;base64,${b64}`;
        await img.decode();
        const cv = document.createElement("canvas");
        cv.width = img.width;
        cv.height = img.height;
        const g = cv.getContext("2d");
        g.drawImage(img, 0, 0);
        const d = g.getImageData(0, 0, cv.width, cv.height).data;
        let min = 255;
        let max = 0;
        for (let i = 0; i < d.length; i += 4) {
          const l = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
          if (l < min) min = l;
          if (l > max) max = l;
        }
        return { min, max };
      }, buf.toString("base64"));
    };
    // Rows down to 8px above the bar bottom: the backing is still fully opaque there (its fade tail starts later)
    const surfaceBottom = Math.floor(info.bar.bottom - 8);
    const seamTop = Math.max(0, Math.floor(info.topbar.bottom - 6));
    const cols = [
      { name: "left edge", x: 0, y: 0, height: surfaceBottom },
      { name: "right edge", x: info.vw - 2, y: 0, height: surfaceBottom },
      // stop 8px above the pills: the active pill's soft drop shadow legitimately darkens the rows right above it
      { name: "centre seam", x: Math.round(info.vw / 2) - 1, y: seamTop, height: Math.max(2, Math.floor(info.pillsTop - 8) - seamTop) },
    ];
    for (const c of cols) {
      const st = await statsOf({ x: c.x, y: c.y, width: 2, height: c.height });
      assert.ok(st.min >= 200, `[${label}] header ${c.name} lets content show through (min luminance ${st.min.toFixed(0)} < 200): gap strip or inset backing`);
      assert.ok(st.max - st.min <= 6, `[${label}] header ${c.name} is layered (luminance ${st.min.toFixed(0)}..${st.max.toFixed(0)}): topbar and bar must be one uniform surface`);
    }
  } finally {
    await page.evaluate(() => document.getElementById("__header_surface_probe__")?.remove());
  }
}

/**
 * A visible banner between the topbar and the sticky control bar (Android update banner incl. download progress /
 * error, sign-out alert, pending-share notice) switches the unified header mode OFF:
 *  - the topbar keeps its own frosted fill (>= 0.9 alpha + blur(14px)) instead of handing it to the bar backing;
 *  - the bar's ::before backing never reaches up over the banner (backing top >= banner bottom);
 *  - every banner control is the top-most element at its centre (no invisible-but-clickable buttons);
 *  - REAL pixel probe: the banner's control-free edge columns keep their vivid orange gradient (a frosted 0.95
 *    warm-white layer on top would wash them out to near white).
 */
async function assertBannerNotCovered(page, label, barSel = ".photos-topbar") {
  const info = await page.evaluate((sel) => {
    const topbar = document.querySelector(".topbar");
    const banner = document.querySelector("#update-banner-slot .update-banner");
    const bar = document.querySelector(sel);
    if (!topbar || !banner || !bar) return { missing: true };
    const tcs = getComputedStyle(topbar);
    const ps = getComputedStyle(bar, "::before");
    const br = bar.getBoundingClientRect();
    const bn = banner.getBoundingClientRect();
    const m = /rgba?\(([^)]+)\)/.exec(tcs.backgroundColor || "");
    const parts = m ? m[1].split(",").map((x) => parseFloat(x)) : [];
    const controls = Array.from(banner.querySelectorAll("button")).map((b) => {
      const r = b.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return { text: (b.getAttribute("aria-label") || b.textContent || "").trim(), onTop: !!hit && b.contains(hit) };
    });
    return {
      topbarBgAlpha: m ? (parts.length >= 4 ? parts[3] : 1) : 0,
      topbarBackdrop: tcs.backdropFilter || tcs.webkitBackdropFilter || "none",
      banner: { top: bn.top, bottom: bn.bottom },
      backingTop: br.top + parseFloat(ps.top),
      controls,
      vw: document.documentElement.clientWidth,
    };
  }, barSel);
  assert.ok(!info.missing, `[${label}] update banner / topbar / ${barSel} missing`);
  assert.ok(
    info.topbarBgAlpha >= 0.9 && /blur\(14px\)/.test(info.topbarBackdrop),
    `[${label}] with a banner under it the topbar must keep its own frosted fill, got alpha ${info.topbarBgAlpha} backdrop "${info.topbarBackdrop}"`
  );
  assert.ok(
    info.backingTop >= info.banner.bottom - 0.5,
    `[${label}] sticky bar backing must not reach up over the banner (backing top ${info.backingTop.toFixed(1)} < banner bottom ${info.banner.bottom.toFixed(1)})`
  );
  assert.ok(info.controls.length >= 1, `[${label}] banner must expose its action button`);
  for (const c of info.controls) assert.ok(c.onTop, `[${label}] banner control "${c.text}" is not the top-most element at its centre`);

  const rows = { y: Math.ceil(info.banner.top) + 1, height: Math.max(2, Math.floor(info.banner.bottom - info.banner.top) - 2) };
  for (const x of [2, info.vw - 5]) {
    const buf = await page.screenshot({ clip: { x, y: rows.y, width: 3, height: rows.height } });
    const worst = await page.evaluate(async (b64) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const cv = document.createElement("canvas");
      cv.width = img.width;
      cv.height = img.height;
      const g = cv.getContext("2d");
      g.drawImage(img, 0, 0);
      const d = g.getImageData(0, 0, cv.width, cv.height).data;
      let minR = 255;
      let minWarmth = 255;
      for (let i = 0; i < d.length; i += 4) {
        minR = Math.min(minR, d[i]);
        minWarmth = Math.min(minWarmth, d[i] - d[i + 2]);
      }
      return { minR, minWarmth };
    }, buf.toString("base64"));
    assert.ok(
      worst.minR >= 190 && worst.minWarmth >= 120,
      `[${label}] update banner is washed out / covered at x=${x} (min R ${worst.minR}, min R-B ${worst.minWarmth}): it must stay fully visible`
    );
  }
}

/**
 * At rest (nothing scrolled underneath yet) the soft fade-out band below the sticky pill bar must end where the next
 * content row starts, so it never greys out or washes over 全部 / 收藏 / 归档 / 选择, the search toolbar, cards, etc.
 */
async function assertFadeClearOfNextRow(page, label, barSel) {
  const r = await page.evaluate((sel) => {
    const bar = document.querySelector(sel);
    if (!bar || !bar.parentElement) return { missing: true };
    const ps = getComputedStyle(bar, "::before");
    const br = bar.getBoundingClientRect();
    const siblings = Array.from(bar.parentElement.children);
    const after = siblings.slice(siblings.indexOf(bar) + 1);
    let minTop = Infinity;
    let minEl = "";
    for (const root of after) {
      for (const el of [root, ...root.querySelectorAll("*")]) {
        const cs = getComputedStyle(el);
        if (cs.position === "fixed" || cs.display === "none" || cs.visibility === "hidden" || el.closest("[hidden]")) continue;
        const er = el.getBoundingClientRect();
        if (er.width < 1 || er.height < 1) continue;
        if (er.top < minTop) {
          minTop = er.top;
          minEl = `${el.tagName.toLowerCase()}.${String(el.className || "").trim().split(/\s+/).slice(0, 2).join(".")}`;
        }
      }
    }
    return { fadeEnd: br.bottom - parseFloat(ps.bottom), minTop, minEl, scrollY: window.scrollY };
  }, barSel);
  assert.ok(!r.missing, `[${label}] ${barSel} missing`);
  assert.equal(r.scrollY, 0, `[${label}] the clearance probe runs at scrollTop 0`);
  assert.ok(Number.isFinite(r.minTop), `[${label}] no content row found below ${barSel}`);
  assert.ok(
    r.fadeEnd <= r.minTop + 0.5,
    `[${label}] the fade-out band (ends at ${r.fadeEnd.toFixed(1)}) washes over the next row ${r.minEl} (top ${r.minTop.toFixed(1)}) at rest`
  );
}

async function scrollAndRevealStickyBar(page) {
  const tall = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);
  if (tall < 420) return false;
  await page.evaluate(() => window.scrollTo(0, 400));
  await page.waitForTimeout(80);
  await page.evaluate(() => window.scrollTo(0, 360));
  await page.waitForFunction(() => !document.body.classList.contains("smart-bar-hidden"));
  await page.waitForTimeout(320);
  return true;
}

async function runUniversalUiGuardrailsSuite() {
  const urlObj = new URL(ctx.baseUrl);
  const ownerCookieObj = {
    name: "access_token",
    value: ctx.ownerCookie.replace("access_token=", ""),
    domain: urlObj.hostname,
    path: "/",
  };
  const MOCK_ALBUM_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const MOCK_ASSET_1 = "11111111-1111-4111-8111-111111111101";
  const MOCK_ASSET_2 = "11111111-1111-4111-8111-111111111103";
  const LONG_ALBUM_NAME =
    "测试超长相册名称示例二零二六春季家庭旅行风景与美食摄影精选UltraLongAlbumTitleRegressionFixture0123456789";
  const LONG_FILENAME =
    "超长测试照片文件名_示例家庭旅行高清原图归档_UltraLongSyntheticFilenameFixture_20261201_00001.png";
  const LONG_CLUSTER_TITLE =
    "测试超长智能推荐合集标题示例春季环岛自驾风景摄影精选UltraLongClusterTitleRegressionFixture9876543210";

  // 1. Mobile 390x844 Core Pages & Modals Geometric Health
  {
    const bctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
    });
    await mockAvatars(bctx);
    await bctx.addCookies([ownerCookieObj]);
    const page = await bctx.newPage();
    const errors = [];
    const brandImgNetworkRequests = [];
    page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(`console.error: ${m.text()}`);
    });
    page.on("request", (req) => {
      if (req.resourceType() === "image" && /\/assets\/family\/(?:icons\/icon-192\.png|brand-icon)(?:\?|$)/.test(req.url())) {
        brandImgNetworkRequests.push(req.url());
      }
    });

    try {
      // Populate smart recommendations deterministically so Explore always renders cards & docks
      await page.route("**/api/family/photos/recommendations*", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            ready: true,
            addToExisting: [
              {
                albumId: MOCK_ALBUM_ID,
                albumName: "三亚旅行",
                count: 2,
                previews: [
                  { id: MOCK_ASSET_1, thumbUrl: `/api/family/photos/assets/${MOCK_ASSET_1}/thumbnail` },
                  { id: MOCK_ASSET_2, thumbUrl: `/api/family/photos/assets/${MOCK_ASSET_2}/thumbnail` },
                ],
                items: [
                  { id: MOCK_ASSET_1, thumbUrl: `/api/family/photos/assets/${MOCK_ASSET_1}/thumbnail` },
                  { id: MOCK_ASSET_2, thumbUrl: `/api/family/photos/assets/${MOCK_ASSET_2}/thumbnail` },
                ],
              },
            ],
            createNew: [
              {
                clusterKey: "2026-10-02..2026-10-03",
                title: "示例旅拍 · 2026-10-02 ~ 10-03",
                startDate: "2026-10-02",
                endDate: "2026-10-03",
                count: 2,
                previews: [
                  { id: MOCK_ASSET_1, thumbUrl: `/api/family/photos/assets/${MOCK_ASSET_1}/thumbnail` },
                ],
                items: [
                  { id: MOCK_ASSET_1, thumbUrl: `/api/family/photos/assets/${MOCK_ASSET_1}/thumbnail` },
                  { id: MOCK_ASSET_2, thumbUrl: `/api/family/photos/assets/${MOCK_ASSET_2}/thumbnail` },
                ],
              },
            ],
            autoAdded: [],
            rules: {},
          }),
        });
      });

      // (a) Home / Dashboard
      await page.goto(`${ctx.baseUrl}/#tab=store`, { waitUntil: "networkidle" });
      await page.waitForSelector("#store-results .store-card");
      await assertCleanMobileLayout(page, "390px Core Home/Dashboard");
      await assertGeometricHealth(page, "390px Core Home/Dashboard");
      await maybeSaveGuardScreenshot(page, "home-390.png");

      // (a2) Topbar brand icon: 0 network requests, immediately visible & non-blank, DOM preserved across tab switches
      assert.equal(
        brandImgNetworkRequests.length,
        0,
        `Default Mikan Hub topbar brand icon must trigger 0 network image requests; got: ${brandImgNetworkRequests.join(", ")}`
      );
      const brandInitial = await page.evaluate(() => {
        const img = document.querySelector(".brand-mark-img");
        if (!img) return { found: false };
        window.__INITIAL_BRAND_MARK_EL__ = img;
        const rect = img.getBoundingClientRect();
        let nonBlankPixels = 0;
        let orangePixels = 0;
        try {
          const canvas = document.createElement("canvas");
          canvas.width = 38;
          canvas.height = 38;
          const ctx2d = canvas.getContext("2d");
          ctx2d.drawImage(img, 0, 0, 38, 38);
          const data = ctx2d.getImageData(0, 0, 38, 38).data;
          for (let i = 0; i < data.length; i += 4) {
            const r = data[i], g = data[i + 1], b = data[i + 2], a = data[i + 3];
            if (a > 200 && (r < 245 || g < 235 || b < 220)) nonBlankPixels++;
            if (a > 200 && r > 180 && g > 80 && g < 200 && b < 120) orangePixels++;
          }
        } catch (_e) {}
        return {
          found: true,
          srcPrefix: (img.getAttribute("src") || "").slice(0, 32),
          complete: img.complete,
          naturalWidth: img.naturalWidth,
          naturalHeight: img.naturalHeight,
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          inViewport: rect.top >= 0 && rect.left >= 0 && rect.right <= window.innerWidth,
          nonBlankPixels,
          orangePixels,
        };
      });
      assert.equal(brandInitial.found, true, "Expected .brand-mark-img in mobile topbar");
      assert.ok(
        brandInitial.srcPrefix.startsWith("data:image/webp;base64,"),
        `Expected inline WebP data URI for default brand icon, got prefix: ${brandInitial.srcPrefix}`
      );
      assert.equal(brandInitial.complete, true, "Inline brand icon must be complete immediately");
      assert.ok(brandInitial.naturalWidth >= 96 && brandInitial.naturalHeight >= 96, `Brand icon natural dimensions too small: ${brandInitial.naturalWidth}x${brandInitial.naturalHeight}`);
      assert.ok(brandInitial.width >= 36 && brandInitial.height >= 36, `Brand icon rendered box too small: ${brandInitial.width}x${brandInitial.height}`);
      assert.equal(brandInitial.inViewport, true, "Brand icon must be fully inside 390px viewport");
      assert.ok(brandInitial.nonBlankPixels >= 200 && brandInitial.orangePixels >= 40, `Brand icon appears blank: nonBlank=${brandInitial.nonBlankPixels}, orange=${brandInitial.orangePixels}`);

      // Switch across all 3 mobile bottom tabs and verify the EXACT same .brand-mark-img DOM node is preserved (zero flicker/rebuild)
      for (const action of ["nav-photos", "nav-mine", "nav-store"]) {
        await page.click(`.bottom-nav [data-action="${action}"]`);
        await page.waitForTimeout(80);
        const preserved = await page.evaluate(() => {
          const img = document.querySelector(".brand-mark-img");
          const rect = img ? img.getBoundingClientRect() : null;
          return {
            sameNode: Boolean(img && img === window.__INITIAL_BRAND_MARK_EL__),
            complete: Boolean(img && img.complete && img.naturalWidth >= 96),
            visible: Boolean(rect && rect.width >= 36 && rect.height >= 36 && rect.top >= 0),
          };
        });
        assert.equal(preserved.sameNode, true, `Switching tab (${action}) must preserve .brand-mark-img DOM node without rebuilding`);
        assert.equal(preserved.complete && preserved.visible, true, `Brand icon must remain visible after ${action}`);
      }
      assert.equal(brandImgNetworkRequests.length, 0, "Tab switches must trigger 0 brand icon network requests");

      // (b) Share Modal
      await page.click('.store-card [data-action="open-qr"]');
      await page.waitForSelector('.modal-card[data-modal-id="qr"]');
      await assertGeometricHealth(page, "390px Core Share Modal");
      await maybeSaveGuardScreenshot(page, "share-modal-390.png");
      await page.click('[data-action="close-qr"]');
      await page.waitForFunction(() => document.querySelectorAll('.modal-card[data-modal-id="qr"]').length === 0);

      // (c) Photo Albums List -> Album Detail -> UI Return
      await page.goto(`${ctx.baseUrl}/#tab=photos&sub=albums`, { waitUntil: "networkidle" });
      await page.waitForSelector(".photo-album-card");
      await assertCleanMobileLayout(page, "390px Core Photo Albums List");
      await assertGeometricHealth(page, "390px Core Photo Albums List");
      await maybeSaveGuardScreenshot(page, "albums-390.png");

      await page.click(".photo-album-card");
      await page.waitForSelector(".photo-album-detail-head");
      await page.waitForSelector('.photo-month-grid .photo-tile[data-source="album"]');
      await assertGeometricHealth(page, "390px Core Album Detail");
      await maybeSaveGuardScreenshot(page, "album-detail-390.png");

      await page.click('[data-action="photo-album-back"]');
      await page.waitForSelector(".photo-album-card");
      await assertGeometricHealth(page, "390px Core Albums After Return");

      // (d) Smart Organize Recommendations + Preview Dock (Create New & Add to Existing)
      await page.click('.photos-subnav-btn[data-sub="explore"]');
      await page.waitForSelector('.photo-rec-card[data-rec-cluster="2026-10-02..2026-10-03"]');
      await assertGeometricHealth(page, "390px Core Smart Organize Recommendations");
      await maybeSaveGuardScreenshot(page, "smart-recs-390.png");

      await page.click('[data-action="photo-rec-add-existing-new"]');
      await page.waitForSelector("#photo-picker-search");
      await assertGeometricHealth(page, "390px Core Smart Organize Existing Album Picker Modal");
      await maybeSaveGuardScreenshot(page, "rec-existing-picker-390.png");
      await page.click('[data-action="close-photo-album-picker"]');
      await page.waitForSelector("#photo-picker-search", { state: "detached", timeout: 5000 });

      await page.click('[data-action="photo-rec-preview-new"]');
      await page.waitForSelector(".photo-select-bar.is-rec-dock");
      await assertGeometricHealth(page, "390px Core Smart Organize Cluster Dock");
      await assertDockGeometry(page, "390px Core Smart Organize Cluster Dock", { expectedPrimaryCols: 3, expectedBatchCols: 0 });
      await maybeSaveGuardScreenshot(page, "rec-dock-390.png");

      // Negative browser self-check: verify assertDockGeometry rejects off-screen AND wrapped 1-column docks
      await page.evaluate(() => {
        const dock = document.querySelector(".photo-select-bar.is-rec-dock");
        if (dock) dock.style.transform = "translateY(1000px)";
      });
      await assert.rejects(
        () => assertDockGeometry(page, "Negative Probe Offscreen Dock"),
        /dock_vertical_oob/,
        "assertDockGeometry must reject an off-screen dock"
      );
      await page.evaluate(() => {
        const dock = document.querySelector(".photo-select-bar.is-rec-dock");
        if (dock) dock.style.transform = "";
        const row = document.querySelector(".photo-select-bar.is-rec-dock .photo-rec-dock-primary");
        if (row) row.style.gridTemplateColumns = "1fr";
      });
      await assert.rejects(
        () => assertDockGeometry(page, "Negative Probe Wrapped 1-Col Dock"),
        /dock_row_wrapped_primary/,
        "assertDockGeometry must reject a wrapped 1-column dock row"
      );
      await page.evaluate(() => {
        const row = document.querySelector(".photo-select-bar.is-rec-dock .photo-rec-dock-primary");
        if (row) row.style.gridTemplateColumns = "";
      });
      await assertDockGeometry(page, "390px Restored Cluster Dock", { expectedPrimaryCols: 3, expectedBatchCols: 0 });

      await page.click('.photo-select-bar [data-action="photo-explore-back"]');
      await page.waitForSelector('[data-action="photo-rec-preview-existing"]');

      await page.click('[data-action="photo-rec-preview-existing"]');
      await page.waitForSelector(".photo-select-bar.is-rec-dock");
      await assertGeometricHealth(page, "390px Core Smart Organize Existing Album Dock");
      await assertDockGeometry(page, "390px Core Smart Organize Existing Album Dock", { expectedPrimaryCols: 2, expectedBatchCols: 0 });
      await page.click('.photo-select-bar [data-action="photo-explore-back"]');

      // (e) Focused end-to-end click check on `photo-copy-link` (verifies real clipboard effect + toast)
      await page.route("**/api/family/photos/shared-links*", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            links: [
              {
                id: "link-demo-1",
                key: "demo-key-1",
                type: "ALBUM",
                title: "示例共享相册",
                assetCount: 2,
                url: "https://photos.example.test/share/demo-key-1",
                expiresAt: null,
                hasPassword: false,
              },
            ],
          }),
        });
      });
      await page.evaluate(() => {
        window.__COPIED_TEXT__ = "";
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: {
            writeText: async (text) => {
              window.__COPIED_TEXT__ = String(text);
            },
          },
        });
      });
      await page.click('.photos-subnav-btn[data-sub="shared"]');
      await page.waitForSelector('[data-action="photo-copy-link"]');
      await assertGeometricHealth(page, "390px Core Photo Shared Links");
      await page.click('[data-action="photo-copy-link"]');
      await page.waitForFunction(() => window.__COPIED_TEXT__ === "https://photos.example.test/share/demo-key-1", { timeout: 3000 });
      await page.waitForFunction(() => (document.body.textContent || "").includes("公开链接已复制"), { timeout: 3000 });

      assert.deepEqual(errors, [], `Unexpected JS/console errors in 390px Core Geometric Suite: ${errors.join("; ")}`);
    } finally {
      await bctx.close();
    }
    console.log("  [PASS] [UI Guard] 390px core pages & modals geometric health (home, share modal, albums, album detail, smart organize + dock)");
  }

  // 1b. Modal sheets: pinned opaque header, only .modal-body scrolls (390 light/dark + 1280 desktop)
  for (const vp of [
    { tag: "light-390", width: 390, height: 844, colorScheme: "light" },
    { tag: "dark-390", width: 390, height: 844, colorScheme: "dark" },
    { tag: "desktop-1280", width: 1280, height: 800, colorScheme: "light" },
  ]) {
    const mobile = vp.width < 760;
    const bctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, hasTouch: mobile, colorScheme: vp.colorScheme });
    await mockAvatars(bctx);
    await bctx.addCookies([ownerCookieObj]);
    const page = await bctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(`console.error: ${m.text()}`);
    });
    try {
      await page.goto(`${ctx.baseUrl}/#tab=photos`, { waitUntil: "networkidle" });
      await page.click('[data-action="open-photos-settings"]');
      const sel = '.modal-card[data-modal-id="photos-settings"]';
      await page.waitForSelector(`${sel} .photos-panel`);
      // The desktop sheet is taller than the fixture's settings content; cap it so the body has to scroll.
      if (!mobile) await page.addStyleTag({ content: `${sel} { max-height: 420px; }` });
      await assertGeometricHealth(page, `${vp.tag} Photos settings modal`);
      await assertModalPinnedHeaderScroll(page, sel, `${vp.tag} Photos settings modal`, {
        scrollBy: 200,
        beforeShot: `modal-photos-settings-${vp.tag}-top.png`,
        afterShot: `modal-photos-settings-${vp.tag}-scrolled-200.png`,
      });
      await page.click('[data-action="close-photos-settings"]');
      await page.waitForFunction(() => !document.querySelector('.modal-card[data-modal-id="photos-settings"]'));

      // Long unbroken share title (album/share names are user data) must not push the header close button out.
      const LONG_SHARE_TITLE = "UltraLongUnbrokenShareTitleRegressionFixture0123456789ABCDEFGHIJ.zip";
      await page.route(/\/api\/family\/shares\/[^/?]+(\?.*)?$/, async (route) => {
        const res = await route.fetch();
        const data = await res.json();
        if (data && data.item) data.item.name = LONG_SHARE_TITLE;
        await route.fulfill({ response: res, json: data });
      });
      await page.goto(`${ctx.baseUrl}/#tab=store`, { waitUntil: "networkidle" });
      await page.locator('.store-card [data-action="open-detail"]').first().click();
      const detailSel = '.modal-card[data-modal-id="detail"]';
      await page.waitForSelector(`${detailSel} .detail-content`);
      assert.equal((await page.textContent(`${detailSel} .modal-title`)).trim(), LONG_SHARE_TITLE);
      await assertModalCloseButtonVisible(page, detailSel, '[data-action="close-detail"]', `${vp.tag} long-title share detail`);
      await assertGeometricHealth(page, `${vp.tag} long-title share detail`);
      await maybeSaveGuardScreenshot(page, `modal-long-title-detail-${vp.tag}.png`);
      await page.click(`${detailSel} [data-action="close-detail"]`);
      await page.waitForFunction(() => !document.querySelector('.modal-card[data-modal-id="detail"]'));
      await page.unroute(/\/api\/family\/shares\/[^/?]+(\?.*)?$/);

      // Icon titles (inline-flex <h2> with icon + <span>): a 200-char public-link description used as the QR title.
      const LONG_LINK_TITLE = ("家庭旅行公开链接描述" + "UltraLongUnbrokenPublicLinkDescriptionFixture").repeat(4).slice(0, 200);
      await page.route("**/api/family/photos/shared-links*", (route) =>
        route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            links: [
              { id: "link-long-1", key: "long-key-1", type: "ALBUM", description: LONG_LINK_TITLE, assetCount: 2, url: "https://photos.example.test/share/long-key-1", expiresAt: null, hasPassword: false },
            ],
          }),
        })
      );
      await page.goto(`${ctx.baseUrl}/#tab=photos`, { waitUntil: "networkidle" });
      await page.click('.photos-subnav-btn[data-sub="shared"]');
      await clickMenuItem(page, '[data-action="photo-open-link-qr"]');
      const qrSel = '.modal-card[aria-label="公开链接二维码"]';
      await page.waitForSelector(qrSel);
      assert.equal((await page.textContent(`${qrSel} .modal-title`)).trim(), LONG_LINK_TITLE);
      await assertModalCloseButtonVisible(page, qrSel, '[data-action="close-photo-qr"]', `${vp.tag} long icon-title QR`);
      await assertGeometricHealth(page, `${vp.tag} long icon-title QR`);
      await maybeSaveGuardScreenshot(page, `modal-long-icon-title-qr-${vp.tag}.png`);
      await page.click(`${qrSel} [data-action="close-photo-qr"]`);
      await page.waitForFunction((sel) => !document.querySelector(sel), qrSel);
      await page.unroute("**/api/family/photos/shared-links*");
      assert.deepEqual(errors, [], `Unexpected JS/console errors in ${vp.tag} modal scroll guard: ${errors.join("; ")}`);
    } finally {
      await bctx.close();
    }
  }
  console.log("  [PASS] [UI Guard] Modal sheets pin an opaque header, scroll only .modal-body, and keep the close button visible under long titles (390 light/dark, 1280)");

  // 2. Extreme Long Album Name & Filename Regression Fixture (390x844)
  {
    const bctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
    });
    await mockAvatars(bctx);
    await bctx.addCookies([ownerCookieObj]);
    const page = await bctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));

    try {
      await page.route("**/api/family/photos/albums**", async (route) => {
        const reqUrl = route.request().url();
        if (reqUrl.includes(`/albums/${MOCK_ALBUM_ID}`)) {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              id: MOCK_ALBUM_ID,
              albumName: LONG_ALBUM_NAME,
              description: "Synthetic long title fixture",
              assetCount: 2,
              shared: false,
              isOwned: true,
              albumThumbnailAssetId: MOCK_ASSET_1,
              items: [
                {
                  id: MOCK_ASSET_1,
                  type: "IMAGE",
                  isImage: true,
                  filename: LONG_FILENAME,
                  fileCreatedAt: "2026-12-07T09:42:38.217Z",
                  ratio: 1.333,
                  thumbUrl: `/api/family/photos/assets/${MOCK_ASSET_1}/thumbnail`,
                  viewUrl: `/api/family/photos/assets/${MOCK_ASSET_1}/view`,
                  downloadUrl: `/api/family/photos/assets/${MOCK_ASSET_1}/original`,
                },
                {
                  id: MOCK_ASSET_2,
                  type: "IMAGE",
                  isImage: true,
                  filename: `02_${LONG_FILENAME}`,
                  fileCreatedAt: "2026-12-06T09:42:38.217Z",
                  ratio: 0.75,
                  thumbUrl: `/api/family/photos/assets/${MOCK_ASSET_2}/thumbnail`,
                  viewUrl: `/api/family/photos/assets/${MOCK_ASSET_2}/view`,
                  downloadUrl: `/api/family/photos/assets/${MOCK_ASSET_2}/original`,
                },
              ],
            }),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            albums: [
              {
                id: MOCK_ALBUM_ID,
                albumName: LONG_ALBUM_NAME,
                description: "Synthetic long title fixture",
                assetCount: 2,
                shared: false,
                isOwned: true,
                albumThumbnailAssetId: MOCK_ASSET_1,
              },
            ],
          }),
        });
      });

      await page.route("**/api/family/photos/recommendations*", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            ready: true,
            addToExisting: [
              {
                albumId: MOCK_ALBUM_ID,
                albumName: LONG_ALBUM_NAME,
                count: 2,
                previews: [{ id: MOCK_ASSET_1, thumbUrl: `/api/family/photos/assets/${MOCK_ASSET_1}/thumbnail` }],
                items: [
                  { id: MOCK_ASSET_1, filename: LONG_FILENAME, thumbUrl: `/api/family/photos/assets/${MOCK_ASSET_1}/thumbnail` },
                  { id: MOCK_ASSET_2, filename: `02_${LONG_FILENAME}`, thumbUrl: `/api/family/photos/assets/${MOCK_ASSET_2}/thumbnail` },
                ],
              },
            ],
            createNew: [
              {
                clusterKey: "long-cluster-fixture",
                title: LONG_CLUSTER_TITLE,
                startDate: "2026-10-01",
                endDate: "2026-10-05",
                count: 2,
                previews: [{ id: MOCK_ASSET_1, thumbUrl: `/api/family/photos/assets/${MOCK_ASSET_1}/thumbnail` }],
                items: [
                  { id: MOCK_ASSET_1, filename: LONG_FILENAME, thumbUrl: `/api/family/photos/assets/${MOCK_ASSET_1}/thumbnail` },
                  { id: MOCK_ASSET_2, filename: `02_${LONG_FILENAME}`, thumbUrl: `/api/family/photos/assets/${MOCK_ASSET_2}/thumbnail` },
                ],
              },
            ],
            autoAdded: [],
            rules: {},
          }),
        });
      });

      // Albums list with ultra-long album name
      await page.goto(`${ctx.baseUrl}/#tab=photos&sub=albums`, { waitUntil: "networkidle" });
      await page.waitForSelector(".photo-album-card");
      assert.ok(
        ((await page.textContent(".photo-albums-grid")) || "").includes("UltraLongAlbumTitleRegressionFixture"),
        "Long-name fixture must actually render ultra-long album name in albums list"
      );
      await assertGeometricHealth(page, "390px Long-Name Albums List");

      // Album detail with ultra-long album name & ultra-long filename
      await page.click(".photo-album-card");
      await page.waitForSelector(".photo-album-detail-head");
      await page.waitForSelector('.photo-month-grid .photo-tile[data-source="album"]');
      assert.ok(
        ((await page.textContent(".photo-album-detail-title")) || "").includes("UltraLongAlbumTitleRegressionFixture"),
        "Long-name fixture must actually render ultra-long album name in album detail header"
      );
      await assertGeometricHealth(page, "390px Long-Name Album Detail");
      await maybeSaveGuardScreenshot(page, "long-name-detail-390.png");

      // Open lightbox on ultra-long filename -> verify [hidden] invariants & zero overflow
      await page.click('.photo-month-grid .photo-tile[data-source="album"]');
      await page.waitForSelector("#photo-lightbox-dialog");
      await assertGeometricHealth(page, "390px Long-Name Lightbox & [hidden] Invariants");
      await page.click('[data-action="photo-lightbox-close"]');
      await page.waitForSelector("#photo-lightbox-dialog", { state: "detached", timeout: 5000 });

      // Smart recommendations with ultra-long album name & cluster title + both docks
      await page.click('.photos-subnav-btn[data-sub="explore"]');
      await page.waitForSelector('.photo-rec-card[data-rec-cluster="long-cluster-fixture"]');
      await assertGeometricHealth(page, "390px Long-Name Smart Recommendations");

      await page.click('[data-action="photo-rec-preview-new"]');
      await page.waitForSelector(".photo-select-bar.is-rec-dock");
      await assertGeometricHealth(page, "390px Long-Name Cluster Preview Dock");
      await assertDockGeometry(page, "390px Long-Name Cluster Preview Dock", { expectedPrimaryCols: 3, expectedBatchCols: 0 });
      await maybeSaveGuardScreenshot(page, "long-name-dock-390.png");
      await page.click('.photo-select-bar [data-action="photo-explore-back"]');

      await page.waitForSelector('[data-action="photo-rec-preview-existing"]');
      await page.click('[data-action="photo-rec-preview-existing"]');
      await page.waitForSelector(".photo-select-bar.is-rec-dock");
      await assertGeometricHealth(page, "390px Long-Name Existing Album Dock");
      await assertDockGeometry(page, "390px Long-Name Existing Album Dock", { expectedPrimaryCols: 2, expectedBatchCols: 0 });

      assert.deepEqual(errors, [], `Unexpected JS errors in Long-Name Regression Suite: ${errors.join("; ")}`);
    } finally {
      await bctx.close();
    }
    console.log("  [PASS] [UI Guard] Extreme long album name & filename regression passed all 390px geometric & [hidden] invariants");
  }

  // 3. 'Enter subpage -> Back / hardware Back / real browser history Back' State Matrix
  // Covers:
  //   - Cold unloaded state (UI Back, Android hardware Back, real browser history page.goBack())
  //   - Stale-empty in-memory SWR cache (486f2ae regression: UI Back & hardware Back must ignore stale empty cache)
  //   - Failed (HTTP 500) & degraded ({ albums: [], degraded: true }) responses on Back -> explicit error UI, NEVER '共 0 个相册'
  //   - Verified true empty response (HTTP 200 { albums: [] }) -> legitimately renders empty state
  const backCases = [
    { name: "cold-ui-back", backMode: "ui-back", seedStaleEmpty: false, outcome: "nonempty" },
    { name: "cold-hardware-back", backMode: "hardware-back", seedStaleEmpty: false, outcome: "nonempty" },
    { name: "cold-history-back", backMode: "history-back", seedStaleEmpty: false, outcome: "nonempty" },
    { name: "stale-empty-ui-back", backMode: "ui-back", seedStaleEmpty: true, outcome: "nonempty" },
    { name: "stale-empty-hardware-back", backMode: "hardware-back", seedStaleEmpty: true, outcome: "nonempty" },
    { name: "failed-500-ui-back", backMode: "ui-back", seedStaleEmpty: false, outcome: "error500" },
    { name: "degraded-empty-hardware-back", backMode: "hardware-back", seedStaleEmpty: true, outcome: "degraded" },
    { name: "verified-empty-ui-back", backMode: "ui-back", seedStaleEmpty: false, outcome: "verified-empty" },
  ];

  for (const bc of backCases) {
    const bctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
    });
    await mockAvatars(bctx);
    await bctx.addCookies([ownerCookieObj]);
    const page = await bctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));

    let phase = "setup"; // "setup" | "armed" | "done"
    let releaseAlbums = null;
    let albumsReqStarted = null;
    const albumsHeldPromise = new Promise((r) => {
      albumsReqStarted = r;
    });
    const albumsGate = new Promise((r) => {
      releaseAlbums = r;
    });

    try {
      await page.route("**/api/family/photos/albums*", async (route) => {
        const u = new URL(route.request().url());
        const isListReq = u.pathname === "/api/family/photos/albums" && !u.searchParams.has("assetId");
        if (!isListReq) {
          await route.continue();
          return;
        }
        if (phase === "setup") {
          if (bc.seedStaleEmpty) {
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({ albums: [], rev: "stale-seed-1" }),
            });
          } else {
            // Keep cold cases strictly unloaded (no pre-populated SWR albums cache) until Back is triggered
            await route.abort("failed");
          }
          return;
        }
        if (phase === "armed") {
          phase = "done";
          if (albumsReqStarted) albumsReqStarted();
          await albumsGate;
          if (bc.outcome === "error500") {
            await route.fulfill({
              status: 500,
              contentType: "application/json",
              body: JSON.stringify({ error: "upstream_failed" }),
            });
            return;
          }
          if (bc.outcome === "degraded") {
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({ albums: [], degraded: true }),
            });
            return;
          }
          if (bc.outcome === "verified-empty") {
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({ albums: [], rev: "verified-empty-1" }),
            });
            return;
          }
        }
        await route.continue();
      });

      if (bc.seedStaleEmpty) {
        // Populate real in-memory SWR cache with a stale empty `[]` snapshot first
        await page.goto(`${ctx.baseUrl}/#tab=photos&sub=albums`, { waitUntil: "networkidle" });
        await page.waitForFunction(() => (document.body.textContent || "").includes("共 0 个相册"), { timeout: 5000 });
        // Navigate into album detail via hash (creates a real history entry too)
        await page.evaluate((albId) => {
          window.location.hash = `#tab=photos&sub=albums&album=${albId}`;
        }, MOCK_ALBUM_ID);
        await page.waitForSelector(".photo-album-detail-head", { timeout: 5000 });
      } else if (bc.backMode === "history-back") {
        // Build an actual browser history stack: Store -> Albums (aborted/cold) -> Album Detail,
        // then traverse it with real `page.goBack()`!
        await page.goto(`${ctx.baseUrl}/#tab=store`, { waitUntil: "networkidle" });
        await page.evaluate((albId) => {
          history.pushState(null, "", "#tab=photos&sub=albums");
          window.location.hash = `#tab=photos&sub=albums&album=${albId}`;
        }, MOCK_ALBUM_ID);
        await page.waitForSelector(".photo-album-detail-head", { timeout: 5000 });
      } else {
        // Cold deep-link directly into Album Detail (state.photoAlbumsLoaded === false)
        await page.goto(`${ctx.baseUrl}/#tab=photos&sub=albums&album=${MOCK_ALBUM_ID}`, {
          waitUntil: "domcontentloaded",
        });
        await page.waitForSelector(".photo-album-detail-head", { timeout: 5000 });
      }

      // Attach synchronous MutationObserver right before triggering Back
      await page.evaluate(() => {
        window.__FALSE_EMPTY_FLASHES__ = [];
        const appRoot = document.getElementById("app") || document.body;
        const check = () => {
          const txt = appRoot.textContent || "";
          if (txt.includes("共 0 个相册") || txt.includes("还没有相册")) {
            window.__FALSE_EMPTY_FLASHES__.push(txt.slice(0, 120));
          }
        };
        check();
        const obs = new MutationObserver(check);
        obs.observe(appRoot, { childList: true, subtree: true, characterData: true });
        window.__BACK_FLASH_OBS__ = obs;
      });

      // Arm action-scoped interception strictly AFTER setup & right BEFORE triggering Back
      phase = "armed";

      if (bc.backMode === "ui-back") {
        await page.click('[data-action="photo-album-back"]');
      } else if (bc.backMode === "hardware-back") {
        const handled = await page.evaluate(() => window.__handleAndroidBack__());
        assert.equal(handled, true, `[${bc.name}] hardware Back (__handleAndroidBack__) must handle album detail exit`);
      } else {
        // Real Chromium history traversal (fires real popstate + hashchange)
        await page.goBack({ waitUntil: "domcontentloaded" });
      }

      // Bounded action-scoped wait for the Back-triggered refresh request
      await waitWithTimeout(albumsHeldPromise, 5000, `${bc.name} Back-triggered /api/family/photos/albums request`);
      await page.waitForTimeout(80);
      const midState = await page.evaluate(() => {
        const txt = document.getElementById("app")?.textContent || "";
        const hasSkeleton = Boolean(document.querySelector(".photo-gallery .skel-album-card, .photo-gallery [class*='skel']"));
        return {
          flashes: window.__FALSE_EMPTY_FLASHES__ || [],
          hasFalseEmptyNow: txt.includes("共 0 个相册") || txt.includes("还没有相册"),
          hasSkeleton,
        };
      });
      assert.equal(midState.hasFalseEmptyNow, false, `[${bc.name}] False '共 0 个相册' displayed while loaded===false!`);
      assert.deepEqual(midState.flashes, [], `[${bc.name}] Transient false empty state flashed during Back!`);
      assert.equal(midState.hasSkeleton, true, `[${bc.name}] Expected loading skeleton while photoAlbumsLoaded===false`);

      // Release held albums fetch & assert exact expected terminal UI state
      releaseAlbums();

      if (bc.outcome === "nonempty") {
        await page.waitForSelector(".photo-album-card", { timeout: 5000 });
        const finalFlashes = await page.evaluate(() => {
          if (window.__BACK_FLASH_OBS__) window.__BACK_FLASH_OBS__.disconnect();
          return window.__FALSE_EMPTY_FLASHES__ || [];
        });
        assert.deepEqual(finalFlashes, [], `[${bc.name}] False empty state flashed before albums resolved!`);
      } else if (bc.outcome === "error500" || bc.outcome === "degraded") {
        await page.waitForSelector('[data-action="photo-albums-refresh"]', { timeout: 5000 });
        const errCheck = await page.evaluate(() => {
          if (window.__BACK_FLASH_OBS__) window.__BACK_FLASH_OBS__.disconnect();
          const txt = document.getElementById("app")?.textContent || "";
          return {
            flashes: window.__FALSE_EMPTY_FLASHES__ || [],
            hasErrorMsg: txt.includes("相册列表加载失败"),
            hasFalseEmpty: txt.includes("共 0 个相册") || txt.includes("还没有相册"),
          };
        });
        assert.equal(errCheck.hasErrorMsg, true, `[${bc.name}] Expected explicit load-failure message`);
        assert.equal(errCheck.hasFalseEmpty, false, `[${bc.name}] Error/degraded response must NEVER show '共 0 个相册'`);
        assert.deepEqual(errCheck.flashes, [], `[${bc.name}] Transient false empty state flashed on error/degraded Back`);
      } else if (bc.outcome === "verified-empty") {
        await page.waitForFunction(() => (document.getElementById("app")?.textContent || "").includes("共 0 个相册"), { timeout: 5000 });
        await page.evaluate(() => {
          if (window.__BACK_FLASH_OBS__) window.__BACK_FLASH_OBS__.disconnect();
        });
      }

      await assertGeometricHealth(page, `390px Back Matrix (${bc.name})`);
      assert.deepEqual(errors, [], `Unexpected JS errors in Back Matrix (${bc.name}): ${errors.join("; ")}`);
    } finally {
      phase = "done";
      if (releaseAlbums) releaseAlbums();
      await bctx.close();
    }
  }
  console.log("  [PASS] [UI Guard] Back-navigation state matrix (cold + stale-empty + 500 + degraded + verified-empty across UI/hardware/history Back) passed");

  // 4. Desktop 1280x800 Key Viewport Geometric Health
  {
    const bctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await mockAvatars(bctx);
    await bctx.addCookies([ownerCookieObj]);
    const page = await bctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
    try {
      await page.goto(`${ctx.baseUrl}/#tab=store`, { waitUntil: "networkidle" });
      await page.waitForSelector("#store-results .store-card");
      await assertGeometricHealth(page, "1280px Desktop Home/Dashboard");

      await page.click('.store-card [data-action="open-qr"]');
      await page.waitForSelector('.modal-card[data-modal-id="qr"]');
      await assertGeometricHealth(page, "1280px Desktop Share Modal");
      await page.click('[data-action="close-qr"]');

      await page.goto(`${ctx.baseUrl}/#tab=photos&sub=albums`, { waitUntil: "networkidle" });
      await page.waitForSelector(".photo-album-card");
      await assertGeometricHealth(page, "1280px Desktop Photo Albums");

      assert.deepEqual(errors, [], `Unexpected JS errors in Desktop Geometric Suite: ${errors.join("; ")}`);
    } finally {
      await bctx.close();
    }
    console.log("  [PASS] [UI Guard] Desktop 1280x800 key viewports geometric health verified");
  }

  // 5. Admin-only Duplicate Detection Threshold Setting inside Cloud Photos Settings Modal (390px Mobile + Non-Admin Hidden)
  {
    const origSysCfg = ctx.mockImmich.getSystemConfig();
    const restrictedCookieObj = {
      name: "access_token",
      value: ctx.restrictedCookie.replace("access_token=", ""),
      domain: urlObj.hostname,
      path: "/",
    };
    ctx.mockImmich.setSystemConfig(origSysCfg);
    ctx.mockImmich.setDuplicateQueueState({
      jobCounts: { active: 0, waiting: 0, delayed: 0, completed: 12, failed: 0, paused: 0 },
      queueStatus: { isActive: false, isPaused: false },
    });

    try {
      // 5A. Admin user (390x844 mobile): renders card, equal-width 3-preset grid, saves preset & custom value with cooldown feedback
      const adminCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
      await mockAvatars(adminCtx);
      await adminCtx.addCookies([ownerCookieObj]);
      const adminPage = await adminCtx.newPage();
      const adminErrors = [];
      adminPage.on("pageerror", (e) => adminErrors.push(`pageerror: ${e.message}`));
      try {
        await adminPage.goto(`${ctx.baseUrl}/#tab=photos`, { waitUntil: "networkidle" });
        await adminPage.waitForSelector('[data-action="open-photos-settings"]');
        await adminPage.click('[data-action="open-photos-settings"]');
        await adminPage.waitForSelector('[data-modal-id="photos-settings"] [data-admin-section="duplicate-threshold"] #dup-threshold-input');

        await assertGeometricHealth(adminPage, "390px Admin Cloud Photos Settings (Duplicate Threshold)");
        // 云相册设置只保留一条「宠物识别维护」：没有宠物/人物相册的绑定入口（规则在各相册里设置）
        await adminPage.waitForSelector('[data-modal-id="photos-settings"] .subject-settings-card [data-action="subject-setup-open"][data-kind="pets"]');
        assert.equal(await adminPage.locator('[data-modal-id="photos-settings"] .subject-settings-card [data-action="subject-setup-open"]').count(), 1, "Subject settings card must expose only pet recognition maintenance");
        assert.doesNotMatch(await adminPage.locator('[data-modal-id="photos-settings"] .subject-settings-card').innerText(), /人物相册|绑定/, "No album binding card in Cloud Photos settings");

        const presetGeom = await adminPage.evaluate(() => {
          const btns = Array.from(document.querySelectorAll('[data-admin-section="duplicate-threshold"] [data-action="dup-threshold-preset"]'));
          return btns.map((b) => {
            const r = b.getBoundingClientRect();
            return { text: b.textContent.trim(), width: r.width, top: r.top, height: r.height };
          });
        });
        assert.equal(presetGeom.length, 3, "Expected exactly 3 duplicate threshold preset buttons");
        assert.deepEqual(presetGeom.map((b) => b.text), ["严格 0.01", "均衡 0.03", "宽松 0.05"]);
        const widths = presetGeom.map((b) => b.width);
        const tops = presetGeom.map((b) => b.top);
        assert.ok(Math.max(...widths) - Math.min(...widths) <= 3.5, `Preset buttons must be equal width, got ${JSON.stringify(widths)}`);
        assert.ok(Math.max(...tops) - Math.min(...tops) <= 2, `Preset buttons must stay on one row, got tops=${JSON.stringify(tops)}`);

        const hintText = await adminPage.locator('[data-admin-section="duplicate-threshold"] .dup-threshold-hint').textContent();
        assert.ok(hintText && hintText.includes("家庭全局生效，保存后后台重算"), `Expected concise hint copy, got ${JSON.stringify(hintText)}`);

        await maybeSaveGuardScreenshot(adminPage, "photos-settings-admin-390.png");

        // Select preset 0.03 and save
        await adminPage.click('[data-action="dup-threshold-preset"][data-value="0.03"]');
        assert.equal(await adminPage.inputValue("#dup-threshold-input"), "0.03");
        await adminPage.click('[data-action="dup-threshold-save"]');
        await adminPage.waitForSelector('[data-admin-section="duplicate-threshold"] .dup-threshold-status');
        const statusAfterPreset = await adminPage.locator('[data-admin-section="duplicate-threshold"] .dup-threshold-status').textContent();
        assert.ok(statusAfterPreset && statusAfterPreset.includes("已保存"), `Expected save receipt, got ${JSON.stringify(statusAfterPreset)}`);
        assert.equal(ctx.mockImmich.getSystemConfig().machineLearning.duplicateDetection.maxDistance, 0.03);

        // Custom value 0.025 and immediate save -> persists config and shows cooldown protection notice
        await adminPage.fill("#dup-threshold-input", "0.025");
        await adminPage.click('[data-action="dup-threshold-save"]');
        await adminPage.waitForFunction(() => {
          const el = document.querySelector('[data-admin-section="duplicate-threshold"] .dup-threshold-status');
          return el && el.textContent && el.textContent.includes("冷却保护");
        }, null, { timeout: 6000 });
        assert.equal(ctx.mockImmich.getSystemConfig().machineLearning.duplicateDetection.maxDistance, 0.025);
        await assertGeometricHealth(adminPage, "390px Admin Cloud Photos Settings (After Save)");
        await maybeSaveGuardScreenshot(adminPage, "photos-settings-admin-saved-390.png");
        const vision = adminPage.locator('[data-admin-section="vision"]');
        await vision.locator('select[name="provider"]').waitFor();
        assert.equal(await vision.locator('select[name="provider"]').inputValue(), 'off');
        assert(await vision.locator('[name="preferColorGraded"]').isChecked());
        await vision.locator('[name="monthlyBudgetUsd"]').fill('3');
        await vision.locator('[data-action="vision-save"]').click();
        await vision.getByText('已保存', { exact: true }).waitFor();
        assert.equal(await vision.locator('[name="monthlyBudgetUsd"]').inputValue(), '3');
        await vision.locator('[data-action="vision-reset"]').scrollIntoViewIfNeeded();
        await assertGeometricHealth(adminPage, '390px AI 选图设置');
        await maybeSaveGuardScreenshot(adminPage, 'vision-settings-390.png');
        await vision.locator('[data-action="vision-reset"]').click();
        await vision.getByText('已恢复环境配置').waitFor();

        assert.deepEqual(adminErrors, [], `Unexpected JS errors in Admin Duplicate Threshold E2E: ${adminErrors.join("; ")}`);
      } finally {
        await adminCtx.close();
      }

      // 5B. Non-admin Immich-bound family user (390x844 mobile): card MUST be completely hidden & zero API requests sent
      const memberCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
      await mockAvatars(memberCtx);
      await memberCtx.addCookies([restrictedCookieObj]);
      const memberPage = await memberCtx.newPage();
      const memberErrors = [];
      const memberDupSettingReqs = [];
      memberPage.on("pageerror", (e) => memberErrors.push(`pageerror: ${e.message}`));
      memberPage.on("request", (req) => {
        if (req.url().includes("/api/family/photos/settings/")) {
          memberDupSettingReqs.push(`${req.method()} ${req.url()}`);
        }
      });
      try {
        await memberPage.goto(`${ctx.baseUrl}/#tab=photos`, { waitUntil: "networkidle" });
        await memberPage.waitForSelector('[data-action="open-photos-settings"]');
        await memberPage.click('[data-action="open-photos-settings"]');
        await memberPage.waitForSelector('[data-modal-id="photos-settings"]');
        await memberPage.waitForTimeout(250);

        await assertGeometricHealth(memberPage, "390px Non-Admin Cloud Photos Settings");
        assert.equal(await memberPage.locator('[data-admin-section="vision"]').count(), 0);
        assert.equal(
          await memberPage.locator('[data-admin-section="duplicate-threshold"]').count(),
          0,
          "Non-admin MUST NOT see duplicate threshold admin section in Cloud Photos Settings"
        );
        assert.equal(
          await memberPage.locator("#dup-threshold-input").count(),
          0,
          "Non-admin MUST NOT see duplicate threshold input in DOM"
        );
        assert.deepEqual(
          memberDupSettingReqs,
          [],
          `Non-admin MUST NOT request duplicate-threshold endpoint, got: ${JSON.stringify(memberDupSettingReqs)}`
        );
        await maybeSaveGuardScreenshot(memberPage, "photos-settings-nonadmin-390.png");
        assert.deepEqual(memberErrors, [], `Unexpected JS errors in Non-Admin Duplicate Threshold E2E: ${memberErrors.join("; ")}`);
      } finally {
        await memberCtx.close();
      }
      console.log("  [PASS] [UI Guard] Admin-only duplicate threshold setting (390px layout, presets, custom save, cooldown receipt & non-admin hidden) verified");
    } finally {
      ctx.mockImmich.setSystemConfig(origSysCfg);
    }
  }

  // 6. Button Polish (36px tier, ≤ 2 actions + "⋯" headers, no-orphan docks) & Sticky Frosted Fade (360 / 390 / 1280)
  {
    const routeRecs = (page) =>
      page.route("**/api/family/photos/recommendations*", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            ready: true,
            // `reason` intentionally omitted: the card subtitle must never render the literal string "undefined"
            addToExisting: [
              {
                albumId: MOCK_ALBUM_ID,
                albumName: "三亚旅行",
                count: 2,
                previews: [{ id: MOCK_ASSET_1, thumbUrl: `/api/family/photos/assets/${MOCK_ASSET_1}/thumbnail` }],
                items: [
                  { id: MOCK_ASSET_1, thumbUrl: `/api/family/photos/assets/${MOCK_ASSET_1}/thumbnail` },
                  { id: MOCK_ASSET_2, thumbUrl: `/api/family/photos/assets/${MOCK_ASSET_2}/thumbnail` },
                ],
              },
            ],
            createNew: [
              {
                clusterKey: "2026-10-02..2026-10-03",
                title: "示例旅拍 · 2026-10-02 ~ 10-03",
                startDate: "2026-10-02",
                endDate: "2026-10-03",
                count: 2,
                previews: [{ id: MOCK_ASSET_1, thumbUrl: `/api/family/photos/assets/${MOCK_ASSET_1}/thumbnail` }],
                items: [
                  { id: MOCK_ASSET_1, thumbUrl: `/api/family/photos/assets/${MOCK_ASSET_1}/thumbnail` },
                  { id: MOCK_ASSET_2, thumbUrl: `/api/family/photos/assets/${MOCK_ASSET_2}/thumbnail` },
                ],
              },
            ],
            autoAdded: [],
            rules: {},
          }),
        });
      });

    for (const vw of [360, 390]) {
      const bctx = await browser.newContext({ viewport: { width: vw, height: 800 }, hasTouch: true });
      await mockAvatars(bctx);
      await bctx.addCookies([ownerCookieObj]);
      const page = await bctx.newPage();
      const errors = [];
      page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
      page.on("console", (m) => {
        if (m.type() === "error") errors.push(`console.error: ${m.text()}`);
      });
      try {
        await routeRecs(page);

        // (a) Store & Mine: 36px card footers, like/pin/share share one height, vis-switch >= 36px, sticky fade
        await page.goto(`${ctx.baseUrl}/#tab=store`, { waitUntil: "networkidle" });
        await page.waitForSelector("#store-results .store-card");
        await assertButtonPolish(page, `${vw}px Store`);
        await assertStickyFadeBacking(page, `${vw}px Store`, ".store-topbar");
        const storeShareCls = await page.locator('.store-card .card-footer [data-action="open-qr"]').first().getAttribute("class");
        assert.ok(/btn-secondary/.test(storeShareCls), `Store card 分享 must use the same secondary pill as Mine, got "${storeShareCls}"`);
        assert.ok(/\bbtn\b/.test((await page.locator(".store-card .like-btn").first().getAttribute("class")) || ""), "like-btn must be part of the .btn system");

        await page.goto(`${ctx.baseUrl}/#tab=mine`, { waitUntil: "networkidle" });
        await page.waitForSelector(".store-card .vis-switch");
        await assertButtonPolish(page, `${vw}px Mine`);
        const visMin = await page.locator(".store-card .vis-opt").evaluateAll((els) => Math.min(...els.map((e) => e.getBoundingClientRect().height)));
        assert.ok(visMin >= 35.5, `vis-switch options must be >= 36px tall, got ${visMin}`);
        await assertStickyFadeBacking(page, `${vw}px Mine`, ".mine-topbar");

        // (b) Photos timeline: the reported bleed-through case — scroll, reveal, probe the pill gaps
        await page.goto(`${ctx.baseUrl}/#tab=photos&sub=timeline`, { waitUntil: "networkidle" });
        await page.waitForSelector(".photo-tile");
        await assertButtonPolish(page, `${vw}px Photos Timeline`);
        await assertStickyFadeBacking(page, `${vw}px Photos Timeline (top)`, ".photos-topbar");
        // Make the fixture timeline tall enough that the filter row + photos really scroll under the bar
        await page.evaluate(() => {
          const sp = document.createElement("div");
          sp.id = "__scroll_spacer__";
          sp.style.height = "1400px";
          document.querySelector("main.container").appendChild(sp);
        });
        assert.ok(await scrollAndRevealStickyBar(page), `${vw}px timeline must be scrollable for the sticky fade probe`);
        await maybeSaveGuardScreenshot(page, `polish-sticky-scrolled-${vw}.png`);
        await assertStickyFadeBacking(page, `${vw}px Photos Timeline (scrolled)`, ".photos-topbar");
        // Negative self-checks: the guards must catch a transparent bar, a hard cutoff slab, and a 30px pill next to a 36px icon
        const negStyle = await page.addStyleTag({ content: ".tab-control-bar.smart-sticky-bar::before{background:none!important;backdrop-filter:none!important;-webkit-backdrop-filter:none!important}" });
        await assert.rejects(() => assertStickyFadeBacking(page, "Negative Probe Transparent Sticky Bar", ".photos-topbar"), /linear-gradient|bleeds through|blur/, "assertStickyFadeBacking must reject a transparent sticky bar");
        await negStyle.evaluate((n) => n.remove());
        const negHard = await page.addStyleTag({
          content:
            ".tab-control-bar.smart-sticky-bar::before{background:linear-gradient(to bottom,rgba(250,248,244,0.95) 0%,rgba(250,248,244,0.95) 98%,rgba(250,248,244,0) 100%)!important;-webkit-mask-image:linear-gradient(to bottom,#000 0%,#000 99%,transparent 100%)!important;mask-image:linear-gradient(to bottom,#000 0%,#000 99%,transparent 100%)!important}",
        });
        await assert.rejects(() => assertStickyFadeBacking(page, "Negative Probe Hard Cutoff Sticky Bar", ".photos-topbar"), /fade tail interior/, "assertStickyFadeBacking must reject a hard opaque cutoff even when blur stays enabled");
        await negHard.evaluate((n) => n.remove());
        await page.evaluate(() => {
          document.getElementById("__scroll_spacer__")?.remove();
          window.scrollTo(0, 0);
        });
        const negBtn = await page.addStyleTag({ content: ".photo-gallery-head-actions .btn-sm{height:30px!important;min-height:30px!important}" });
        await assert.rejects(() => assertButtonPolish(page, "Negative Probe 30px Pill"), /btn_too_short|row_height_mismatch/, "assertButtonPolish must reject a 30px pill beside a 36px icon");
        await negBtn.evaluate((n) => n.remove());

        // (c) Album detail (owner): [选择] [成员] [⋯] on ONE row; everything else inside the menu
        await page.goto(`${ctx.baseUrl}/#tab=photos&sub=albums`, { waitUntil: "networkidle" });
        await page.waitForSelector(".photo-album-card");
        await page.click(".photo-album-card");
        await page.waitForSelector(".photo-album-detail-head");
        await page.waitForSelector('.photo-month-grid .photo-tile[data-source="album"]');
        const headCtrls = await assertDetailHeaderRow(page, `${vw}px Album Detail`, { maxControls: 3, expectMenu: true, minControls: 3 });
        const negWrap = await page.addStyleTag({ content: ".photo-album-detail-actions{flex-wrap:wrap!important;width:90px!important}" });
        await assert.rejects(() => assertDetailHeaderRow(page, "Negative Probe Wrapped Header", { maxControls: 3 }), /wrapped onto several rows/, "assertDetailHeaderRow must reject a wrapped header");
        await negWrap.evaluate((n) => n.remove());
        assert.deepEqual(headCtrls.slice(0, 2).map((x) => x.text), ["选择", "成员"], `${vw}px album header must expose 选择 + 成员 first`);
        await assertButtonPolish(page, `${vw}px Album Detail`);
        await assertGeometricHealth(page, `${vw}px Album Detail (polished header)`);
        await maybeSaveGuardScreenshot(page, `polish-album-detail-${vw}.png`);

        const items = await openMoreMenu(page, ".photo-album-detail-head", `${vw}px Album ⋯`);
        assert.deepEqual(items.map((i) => i.text), ["智能规则", "公开链接", "重命名", "删除相册"], `${vw}px album ⋯ menu items`);
        assert.ok(items[items.length - 1].danger && items.slice(0, -1).every((i) => !i.danger), "删除相册 must be the only danger item, placed last");
        await maybeSaveGuardScreenshot(page, `polish-album-menu-${vw}.png`);
        await page.keyboard.press("Escape");
        await page.waitForSelector(".photo-album-detail-head .action-more-menu", { state: "hidden" });
        const afterEsc = await page.evaluate(() => {
          const btn = document.querySelector('.photo-album-detail-head [data-action="action-more-toggle"]');
          return { expanded: btn && btn.getAttribute("aria-expanded"), focused: document.activeElement === btn };
        });
        assert.equal(afterEsc.expanded, "false", `${vw}px Escape must reset aria-expanded=false`);
        assert.equal(afterEsc.focused, true, `${vw}px Escape must restore focus to ⋯ toggle`);
        // Android hardware back must close an open ⋯ menu first without leaving Album Detail
        await openMoreMenu(page, ".photo-album-detail-head", `${vw}px Album ⋯ (Android back)`);
        const backHandled = await page.evaluate(() => typeof window.__handleAndroidBack__ === "function" && window.__handleAndroidBack__());
        assert.equal(backHandled, true, `${vw}px Android back must handle open ⋯ menu`);
        await page.waitForSelector(".photo-album-detail-head .action-more-menu", { state: "hidden" });
        assert.equal(await page.locator(".photo-album-detail-head").count(), 1, `${vw}px Android back closing ⋯ must stay on Album Detail`);
        assert.equal(await page.locator('.photo-album-detail-head [data-action="action-more-toggle"]').getAttribute("aria-expanded"), "false");
        // Every menu action still works: smart rule, public link, rename (cancel), delete (cancel)
        await clickMenuItem(page, '.photo-album-detail-head [data-action="photo-open-smart-rule"]');
        await page.waitForSelector("#edit-rule-on");
        await page.click('[data-action="close-photo-smart-rule"]');
        await page.waitForSelector("#edit-rule-on", { state: "detached" });
        await clickMenuItem(page, '.photo-album-detail-head [data-action="photo-share-active-album"]');
        await page.waitForSelector('[data-action="photo-submit-share-link"]');
        await page.click('[data-action="close-photo-share-link"]');
        await page.waitForSelector('[data-action="photo-submit-share-link"]', { state: "detached" });
        await clickMenuItem(page, '.photo-album-detail-head [data-action="photo-rename-active-album"]');
        await page.waitForSelector("#fh-dialog-input");
        await page.click("#fh-dialog-cancel");
        await page.waitForSelector("#fh-dialog-backdrop", { state: "detached" });
        await clickMenuItem(page, '.photo-album-detail-head [data-action="photo-delete-active-album"]');
        await page.waitForSelector("#fh-dialog-ok.btn-danger");
        await page.click("#fh-dialog-cancel");
        await page.waitForSelector("#fh-dialog-backdrop", { state: "detached" });
        // Outside click closes an open menu
        await page.click('.photo-album-detail-head [data-action="action-more-toggle"]');
        await page.waitForSelector(".photo-album-detail-head .action-more-menu:not([hidden])");
        await page.click(".photo-album-detail-title");
        await page.waitForSelector(".photo-album-detail-head .action-more-menu", { state: "hidden" });

        // (c2) Album members invite role must reset to "viewer" across Album A -> Album B switch (no cross-album editor leak)
        {
          const MOCK_ALBUM_B_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
          let resolveInvitePost;
          const invitePostPromise = new Promise((res) => { resolveInvitePost = res; });
          const usersRouteHandler = async (route) => {
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({
                users: [
                  { id: "u-invite-target", name: "测试家人", email: "member@example.test", isMe: false },
                ],
              }),
            });
          };
          const albumsListRouteHandler = async (route) => {
            if (route.request().method() === "GET" && new URL(route.request().url()).pathname === "/api/family/photos/albums") {
              const resp = await route.fetch();
              const json = await resp.json();
              const albums = Array.isArray(json.albums) ? json.albums.slice() : [];
              if (!albums.some((a) => a && a.id === MOCK_ALBUM_B_ID)) {
                albums.push({
                  id: MOCK_ALBUM_B_ID,
                  albumName: "周末露营",
                  assetCount: 1,
                  shared: false,
                  isOwned: true,
                  canEdit: true,
                  members: [],
                  thumbUrl: `/api/family/photos/assets/${MOCK_ASSET_2}/thumbnail`,
                });
              }
              await route.fulfill({ response: resp, contentType: "application/json", body: JSON.stringify({ ...json, albums }) });
              return;
            }
            await route.continue();
          };
          const albumBDetailHandler = async (route) => {
            if (route.request().method() === "GET") {
              await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({
                  id: MOCK_ALBUM_B_ID,
                  albumName: "周末露营",
                  assetCount: 1,
                  shared: false,
                  isOwned: true,
                  canEdit: true,
                  members: [],
                  items: [
                    { id: MOCK_ASSET_2, type: "IMAGE", filename: "camp.jpg", fileCreatedAt: "2026-10-02T10:00:00Z", thumbUrl: `/api/family/photos/assets/${MOCK_ASSET_2}/thumbnail`, viewUrl: `/api/family/photos/assets/${MOCK_ASSET_2}/preview`, downloadUrl: `/api/family/photos/assets/${MOCK_ASSET_2}/download` },
                  ],
                }),
              });
              return;
            }
            await route.continue();
          };
          const addMemberHandler = async (route) => {
            if (route.request().method() === "POST") {
              const url = new URL(route.request().url());
              const parts = url.pathname.split("/");
              const albumId = parts[parts.length - 2];
              const body = JSON.parse(route.request().postData() || "{}");
              resolveInvitePost({ albumId, body });
              await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
              return;
            }
            await route.continue();
          };
          await page.route("**/api/family/photos/users*", usersRouteHandler);
          await page.route("**/api/family/photos/albums*", albumsListRouteHandler);
          await page.route(`**/api/family/photos/albums/${MOCK_ALBUM_B_ID}*`, albumBDetailHandler);
          await page.route("**/api/family/photos/albums/*/users", addMemberHandler);
          try {
            // In Album A: select "editor", then close
            await page.click('.photo-album-detail-head [data-action="photo-open-album-members"]');
            await page.waitForSelector('.invite-role-switch [data-role="editor"]');
            await page.click('.invite-role-switch [data-role="editor"]');
            assert.equal(await page.locator('.invite-role-switch [data-role="editor"]').getAttribute("aria-pressed"), "true");
            await page.click('[data-action="close-photo-members"]');
            await page.waitForSelector(".invite-role-switch", { state: "detached" });

            // Switch to Album B and open its members modal: role must default back to viewer
            await page.click('[data-action="photo-album-back"]');
            await page.waitForSelector('[data-action="photo-albums-refresh"]');
            await page.click('[data-action="photo-albums-refresh"]');
            await page.waitForSelector(`[data-action="photo-open-album"][data-album-id="${MOCK_ALBUM_B_ID}"]`);
            await page.click(`[data-action="photo-open-album"][data-album-id="${MOCK_ALBUM_B_ID}"]`);
            await page.waitForFunction(() => (document.querySelector(".photo-album-detail-title")?.textContent || "").includes("周末露营"));
            await page.click('.photo-album-detail-head [data-action="photo-open-album-members"]');
            await page.waitForSelector('.invite-role-switch [data-role="viewer"]');
            assert.equal(await page.locator('.invite-role-switch [data-role="viewer"]').getAttribute("aria-pressed"), "true", `${vw}px invite role must reset to viewer in Album B`);
            assert.equal(await page.locator('[data-action="photo-album-add-user"]').first().getAttribute("data-role"), "viewer");
            await page.locator('[data-action="photo-album-add-user"]').first().click();
            const sent = await waitWithTimeout(invitePostPromise, 5000, `${vw}px Album B invite POST`);
            assert.equal(sent.albumId, MOCK_ALBUM_B_ID, `${vw}px invite POST must target Album B`);
            assert.equal(sent.body.role, "viewer", `${vw}px first invite in Album B must submit role="viewer", got ${JSON.stringify(sent.body)}`);
            await page.click('[data-action="close-photo-members"]');
            await page.waitForSelector(".invite-role-switch", { state: "detached" });

            // Return to Album A for subsequent (d) Album Select Dock assertions
            await page.click('[data-action="photo-album-back"]');
            await page.waitForSelector(`[data-action="photo-open-album"][data-album-id="${MOCK_ALBUM_ID}"]`);
            await page.click(`[data-action="photo-open-album"][data-album-id="${MOCK_ALBUM_ID}"]`);
            await page.waitForSelector('.photo-month-grid .photo-tile[data-source="album"]');
          } finally {
            await page.unroute("**/api/family/photos/users*", usersRouteHandler);
            await page.unroute("**/api/family/photos/albums*", albumsListRouteHandler);
            await page.unroute(`**/api/family/photos/albums/${MOCK_ALBUM_B_ID}*`, albumBDetailHandler);
            await page.unroute("**/api/family/photos/albums/*/users", addMemberHandler);
          }
        }

        // (d) Multi-select: header keeps ONLY 完成; the dock fills whole rows (5 album actions = 3 + 2, no gap)
        await page.click('.photo-album-detail-head [data-action="photo-toggle-select"]');
        await page.waitForSelector(".photo-select-bar");
        const selCtrls = await assertDetailHeaderRow(page, `${vw}px Album Detail (select)`, { maxControls: 1, expectMenu: false, minControls: 1 });
        assert.equal(selCtrls[0].text, "完成", "Select mode header must show only 完成");
        await page.locator('.photo-month-grid .photo-tile[data-source="album"]').first().click();
        await page.waitForFunction(() => (document.querySelector(".photo-select-bar")?.textContent || "").includes("已选 1 项"));
        await assertSelectDockFills(page, `${vw}px Album Select Dock`);
        await assertButtonPolish(page, `${vw}px Album Select Dock`);
        await assertGeometricHealth(page, `${vw}px Album Select Dock`);
        await maybeSaveGuardScreenshot(page, `polish-album-select-${vw}.png`);
        await page.click('.photo-select-bar [data-action="photo-toggle-select"]');
        await page.waitForSelector(".photo-select-bar", { state: "detached" });
        await assertDetailHeaderRow(page, `${vw}px Album Detail (after select)`, { maxControls: 3, expectMenu: true, minControls: 3 });

        // (e) Shared links: [复制] + [⋯] on the title row; 二维码 / 撤销 in the menu
        await page.click('[data-action="photo-album-back"]');
        await page.waitForSelector(".photo-album-card");
        await page.click('.photos-subnav-btn[data-sub="shared"]');
        await page.waitForSelector('.photo-link-row [data-action="photo-copy-link"]');
        const linkRow = await page.evaluate(() => {
          const row = document.querySelector(".photo-link-row");
          const copy = row.querySelector('[data-action="photo-copy-link"]').getBoundingClientRect();
          const more = row.querySelector('[data-action="action-more-toggle"]').getBoundingClientRect();
          const title = row.querySelector(".photo-link-title").getBoundingClientRect();
          return { copyTop: copy.top, moreTop: more.top, copyH: copy.height, moreH: more.height, titleTop: title.top, rowBottom: row.getBoundingClientRect().bottom, copyBottom: copy.bottom };
        });
        assert.ok(Math.abs(linkRow.copyTop - linkRow.moreTop) <= 1 && Math.abs(linkRow.copyH - 36) <= 1 && Math.abs(linkRow.moreH - 36) <= 1, `Shared link actions must be two 36px controls on one row: ${JSON.stringify(linkRow)}`);
        assert.ok(linkRow.copyTop < linkRow.titleTop + 30, "Shared link actions must stay on the title row (no wrap onto a second line)");
        const linkItems = await openMoreMenu(page, ".photo-link-row", `${vw}px Link ⋯`);
        assert.deepEqual(linkItems.map((i) => i.action), ["photo-open-link-qr", "photo-revoke-link"], "Link ⋯ menu must hold 二维码 then 撤销");
        assert.ok(linkItems[1].danger, "撤销链接 must be tinted danger");
        await page.keyboard.press("Escape");
        await assertButtonPolish(page, `${vw}px Shared Links`);
        await maybeSaveGuardScreenshot(page, `polish-shared-${vw}.png`);

        // (f) Explore recommendations: unified [primary][查看] rows, × dismiss in the head, no "undefined"
        await page.click('.photos-subnav-btn[data-sub="explore"]');
        await page.waitForSelector('.photo-rec-card[data-rec-cluster="2026-10-02..2026-10-03"]');
        const recRows = await page.evaluate(() =>
          Array.from(document.querySelectorAll(".photo-rec-card .photo-rec-actions")).map((row) => {
            const bs = Array.from(row.querySelectorAll(":scope > .btn")).map((b) => b.getBoundingClientRect());
            return {
              n: bs.length,
              tops: bs.map((b) => Math.round(b.top)),
              widths: bs.map((b) => b.width),
              hs: bs.map((b) => b.height),
              ghost: row.querySelectorAll(".btn-ghost").length,
              text: row.innerText,
            };
          })
        );
        assert.ok(recRows.length >= 2, "Expected >= 2 recommendation cards");
        for (const r of recRows) {
          assert.equal(new Set(r.tops).size, 1, `Rec card actions must sit on ONE row: ${JSON.stringify(r)}`);
          assert.ok(Math.max(...r.widths) - Math.min(...r.widths) <= 3.5, `Rec card actions must be equal width: ${r.widths.join(",")}`);
          assert.ok(r.hs.every((h) => Math.abs(h - 36) <= 1), `Rec card actions must be 36px: ${r.hs.join(",")}`);
          assert.equal(r.ghost, 0, "Rec card action rows must not mix borderless ghost buttons");
        }
        assert.equal(await page.locator('.photo-rec-card .photo-rec-card-tools [data-action="photo-rec-dismiss-existing"][aria-label="不再推荐"]').count(), 1, "Existing-album card exposes × 不再推荐 in its head");
        assert.equal(await page.locator('.photo-rec-card .photo-rec-card-tools [data-action="photo-rec-dismiss-new"][aria-label="不再推荐"]').count(), 1, "New-album card exposes × 不再推荐 in its head");
        const recText = await page.locator(".photo-rec-section, .photo-rec-list").first().innerText();
        assert.ok(!/\bundefined\b/.test(recText), `Recommendation cards must never render "undefined" (missing reason): ${recText.slice(0, 120)}`);
        await assertButtonPolish(page, `${vw}px Explore Recommendations`);
        await assertGeometricHealth(page, `${vw}px Explore Recommendations (polished)`);
        await maybeSaveGuardScreenshot(page, `polish-explore-${vw}.png`);

        // (g) Rec preview docks: cluster preview hides album picker duplicate; existing-album preview keeps "加入其他相册" in ⋯
        await page.click('[data-action="photo-rec-preview-new"]');
        await page.waitForSelector(".photo-select-bar.is-rec-dock");
        await assertDockGeometry(page, `${vw}px Polish Cluster Dock`, { expectedPrimaryCols: 3, expectedBatchCols: 0 });
        const dockItems = await openMoreMenu(page, ".photo-select-bar-tools", `${vw}px Dock ⋯`);
        assert.ok(dockItems.length >= 4 && dockItems[dockItems.length - 1].danger, "Dock ⋯ menu must hold batch ops with 删除 last");
        await maybeSaveGuardScreenshot(page, `polish-rec-dock-menu-${vw}.png`);
        await page.keyboard.press("Escape");
        await page.click('.photo-select-bar [data-action="photo-explore-back"]');
        await page.waitForSelector(".photo-select-bar.is-rec-dock", { state: "detached" });

        await page.click('[data-action="photo-rec-preview-existing"]');
        await page.waitForSelector(".photo-select-bar.is-rec-dock");
        await assertDockGeometry(page, `${vw}px Polish Existing-Album Rec Dock`, { expectedPrimaryCols: 2, expectedBatchCols: 0 });
        const exDockItems = await openMoreMenu(page, ".photo-select-bar-tools", `${vw}px Existing Rec Dock ⋯`);
        assert.ok(exDockItems.some((i) => i.action === "photo-batch-album"), "Existing-album rec preview ⋯ menu must retain 加入其他相册");
        await page.keyboard.press("Escape");
        await page.click('.photo-select-bar [data-action="photo-explore-back"]');
        await page.waitForSelector(".photo-select-bar.is-rec-dock", { state: "detached" });

        // (g2) Missing count & addedCount fields in recommendations must never render literal "undefined"
        {
          const sparseRecHandler = async (route) => {
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({
                ready: true,
                addToExisting: [{ albumId: MOCK_ALBUM_ID, albumName: "三亚旅行", items: [], previews: [] }],
                createNew: [{ clusterKey: "2026-10-05..2026-10-05", title: "缺省计数合集", items: [], previews: [] }],
                autoAdded: [{ albumName: "示例自动归档" }],
                rules: {},
              }),
            });
          };
          await page.route("**/api/family/photos/recommendations*", sparseRecHandler);
          try {
            await page.click('[data-action="photo-recs-refresh"]');
            await page.waitForSelector('.photo-rec-card[data-rec-cluster="2026-10-05..2026-10-05"]');
            const sparseText = await page.locator(".photo-rec-section").first().innerText();
            assert.ok(!/\bundefined\b/.test(sparseText), `${vw}px missing count/addedCount/reason must never render "undefined": ${sparseText.slice(0, 160)}`);
          } finally {
            await page.unroute("**/api/family/photos/recommendations*", sparseRecHandler);
          }
        }

        // (h) Person detail: [一键加入相册] [选择] [⋯ 改名 / 合并到… / 移除人物]
        await page.locator('[data-action="photo-open-person"]').first().click();
        await page.waitForSelector('.photo-album-detail-head [data-action="photo-person-hide-one"]', { state: "attached" });
        await page.waitForSelector('.photo-album-detail-head [data-action="photo-toggle-select"]');
        await assertDetailHeaderRow(page, `${vw}px Person Detail`, { maxControls: 3, expectMenu: true, minControls: 3 });
        const personItems = await openMoreMenu(page, ".photo-album-detail-head", `${vw}px Person ⋯`);
        assert.deepEqual(personItems.map((i) => i.action), ["photo-rename-person", "photo-person-open-merge", "photo-person-hide-one"], "Person ⋯ menu items");
        assert.ok(personItems[2].danger, "移除人物 must be the danger item, placed last");
        await maybeSaveGuardScreenshot(page, `polish-person-menu-${vw}.png`);
        await page.keyboard.press("Escape");
        await assertButtonPolish(page, `${vw}px Person Detail`);
        await page.click('.photo-album-detail-head [data-action="photo-explore-back"]');

        // (i) Trash multi-select: hides global 全部恢复 / ⋯ 清空回收站 / 刷新; restoring 1 of 2 sends ONLY that selected ID
        {
          const TRASH_1 = "33333333-3333-4333-8333-333333333301";
          const TRASH_2 = "33333333-3333-4333-8333-333333333302";
          const restorePayloads = [];
          const trashTimelineHandler = async (route) => {
            if (!route.request().url().includes("filter=trash")) {
              await route.continue();
              return;
            }
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({
                connected: true,
                totalCount: 2,
                hasMore: false,
                nextBucket: null,
                nextOffset: 0,
                buckets: [{ timeBucket: "2026-10-01", count: 2 }],
                loadedBuckets: ["2026-10-01"],
                items: [
                  { id: TRASH_1, type: "IMAGE", filename: "trash-1.jpg", bucket: "2026-10-01", fileCreatedAt: "2026-10-01T10:00:00Z", thumbUrl: `/api/family/photos/assets/${MOCK_ASSET_1}/thumbnail`, viewUrl: `/api/family/photos/assets/${MOCK_ASSET_1}/preview`, downloadUrl: `/api/family/photos/assets/${MOCK_ASSET_1}/download` },
                  { id: TRASH_2, type: "IMAGE", filename: "trash-2.jpg", bucket: "2026-10-01", fileCreatedAt: "2026-10-01T09:00:00Z", thumbUrl: `/api/family/photos/assets/${MOCK_ASSET_2}/thumbnail`, viewUrl: `/api/family/photos/assets/${MOCK_ASSET_2}/preview`, downloadUrl: `/api/family/photos/assets/${MOCK_ASSET_2}/download` },
                ],
              }),
            });
          };
          let holdRestoreAll = false;
          let releaseRestoreAll = null;
          let restoreAllStarted = null;
          const restoreAllStartedPromise = new Promise((res) => { restoreAllStarted = res; });
          const trashRestoreHandler = async (route) => {
            if (route.request().method() === "POST") {
              restorePayloads.push(JSON.parse(route.request().postData() || "{}"));
              if (holdRestoreAll) {
                restoreAllStarted();
                await new Promise((res) => { releaseRestoreAll = res; });
              }
              await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
              return;
            }
            await route.continue();
          };
          await page.route("**/api/family/photos/timeline*", trashTimelineHandler);
          await page.route("**/api/family/photos/trash/restore*", trashRestoreHandler);
          try {
            await page.click('.photos-subnav-btn[data-sub="trash"]');
            await page.waitForSelector('.photo-tile[data-id="' + TRASH_1 + '"]');
            assert.equal(await page.locator('.photo-subtoolbar-actions [data-action="photo-trash-restore-all"]').count(), 1, `${vw}px trash normal mode shows 全部恢复`);
            assert.equal(await page.locator('.photo-gallery-head-actions [data-action="photos-refresh"]').count(), 1, `${vw}px trash normal mode shows refresh`);

            await page.click('.photo-gallery-head-actions [data-action="photo-toggle-select"]');
            await page.waitForSelector(".photo-select-bar");
            assert.equal(await page.locator(".photo-subtoolbar-actions").count(), 0, `${vw}px trash select mode MUST hide global 全部恢复 / ⋯ 清空回收站`);
            assert.equal(await page.locator('.photo-gallery-head-actions [data-action="photos-refresh"]').count(), 0, `${vw}px trash select mode MUST hide header refresh`);
            assert.equal(await page.locator('.photo-gallery-head-actions > .btn').count(), 1, `${vw}px trash select mode header keeps only 完成`);

            await page.click('.photo-tile[data-id="' + TRASH_1 + '"]');
            await page.waitForFunction(() => (document.querySelector(".photo-select-bar")?.textContent || "").includes("已选 1 项"));
            await page.click('.photo-select-bar [data-action="photo-batch-restore"]');
            await page.waitForSelector(".photo-select-bar", { state: "detached" });
            assert.equal(restorePayloads.length, 1, `${vw}px expected 1 restore request for selected trash item`);
            assert.deepEqual(restorePayloads[0].ids, [TRASH_1], `${vw}px trash batch restore must send ONLY the 1 selected photo ID`);
            assert.equal(await page.locator('.photo-subtoolbar-actions [data-action="photo-trash-restore-all"]').count(), 1, `${vw}px global trash actions return after exiting select mode`);

            // Late restore-all response after switching to Timeline must NOT clear Timeline photos or selection
            holdRestoreAll = true;
            await page.click('.photo-subtoolbar-actions [data-action="photo-trash-restore-all"]');
            await page.waitForSelector("#fh-dialog-ok");
            await page.click("#fh-dialog-ok");
            await waitWithTimeout(restoreAllStartedPromise, 5000, `${vw}px restore-all request`);
            await page.click('.photos-subnav-btn[data-sub="timeline"]');
            await page.waitForSelector(".photo-tile");
            await page.click('.photo-gallery-head-actions [data-action="photo-toggle-select"]');
            await page.waitForSelector(".photo-select-bar");
            await page.locator(".photo-tile").first().click();
            await page.waitForFunction(() => (document.querySelector(".photo-select-bar")?.textContent || "").includes("已选 1 项"));
            releaseRestoreAll();
            await page.waitForFunction(() => (document.querySelector(".toast")?.textContent || "").includes("已恢复全部照片"), { timeout: 5000 });
            assert.ok((await page.locator(".photo-tile").count()) >= 1, `${vw}px late trash restore-all MUST NOT wipe Timeline items`);
            assert.ok(((await page.locator(".photo-select-bar").innerText()) || "").includes("已选 1 项"), `${vw}px late trash restore-all MUST NOT clear Timeline selection`);
            await page.click('.photo-select-bar [data-action="photo-toggle-select"]');
            await page.waitForSelector(".photo-select-bar", { state: "detached" });
          } finally {
            await page.unroute("**/api/family/photos/timeline*", trashTimelineHandler);
            await page.unroute("**/api/family/photos/trash/restore*", trashRestoreHandler);
          }
        }

        assert.deepEqual(errors, [], `Unexpected JS/console errors in ${vw}px Button Polish suite: ${errors.join("; ")}`);
      } finally {
        await bctx.close();
      }
    }

    // Desktop 1280x800: same header structure, capped dock / explore widths, 2-col recommendations
    {
      const bctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      await mockAvatars(bctx);
      await bctx.addCookies([ownerCookieObj]);
      const page = await bctx.newPage();
      const errors = [];
      page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
      try {
        await routeRecs(page);
        await page.goto(`${ctx.baseUrl}/#tab=store`, { waitUntil: "networkidle" });
        await page.waitForSelector("#store-results .store-card");
        await assertButtonPolish(page, "1280px Store");
        await assertStickyFadeBacking(page, "1280px Store", ".store-topbar");

        await page.goto(`${ctx.baseUrl}/#tab=photos&sub=timeline`, { waitUntil: "networkidle" });
        await page.waitForSelector(".photo-tile");
        await assertStickyFadeBacking(page, "1280px Photos Timeline", ".photos-topbar");
        await page.click('.photo-gallery-head [data-action="photo-toggle-select"]');
        await page.waitForSelector(".photo-select-bar");
        const dock = await page.evaluate(() => {
          const r = document.querySelector(".photo-select-bar").getBoundingClientRect();
          return { w: r.width, center: (r.left + r.right) / 2, vw: document.documentElement.clientWidth };
        });
        assert.ok(dock.w <= 722, `Desktop multi-select dock must be capped at 720px, got ${Math.round(dock.w)}px`);
        assert.ok(Math.abs(dock.center - dock.vw / 2) <= 12, `Desktop dock must be centered (center=${Math.round(dock.center)} vw=${dock.vw})`);
        await assertSelectDockFills(page, "1280px Timeline Select Dock");
        await assertButtonPolish(page, "1280px Timeline Select Dock");
        await maybeSaveGuardScreenshot(page, "polish-timeline-select-1280.png");
        await page.click('.photo-select-bar [data-action="photo-toggle-select"]');

        await page.goto(`${ctx.baseUrl}/#tab=photos&sub=albums`, { waitUntil: "networkidle" });
        await page.waitForSelector(".photo-album-card");
        await page.click(".photo-album-card");
        await page.waitForSelector('.photo-month-grid .photo-tile[data-source="album"]');
        await assertDetailHeaderRow(page, "1280px Album Detail", { maxControls: 3, expectMenu: true, minControls: 3 });
        await assertButtonPolish(page, "1280px Album Detail");
        await maybeSaveGuardScreenshot(page, "polish-album-detail-1280.png");

        await page.click('[data-action="photo-album-back"]');
        await page.waitForSelector(".photo-album-card");
        await page.click('.photos-subnav-btn[data-sub="explore"]');
        await page.waitForSelector('.photo-rec-card[data-rec-cluster="2026-10-02..2026-10-03"]');
        const ex = await page.evaluate(() => {
          const list = document.querySelector(".photo-rec-group .photo-rec-list");
          const inputs = Array.from(document.querySelectorAll(".photo-date-input")).map((i) => i.getBoundingClientRect().width);
          const search = document.querySelector(".photo-ai-search-bar").getBoundingClientRect().width;
          return { cols: getComputedStyle(list).gridTemplateColumns.split(" ").filter(Boolean).length, inputs, search };
        });
        assert.equal(ex.cols, 2, `Desktop recommendation list must be a 2-column grid, got ${ex.cols}`);
        assert.ok(ex.inputs.every((w) => w <= 222), `Desktop date inputs must be capped at 220px, got ${ex.inputs.map(Math.round).join(",")}`);
        assert.ok(ex.search <= 722, `Desktop AI search bar must be capped at 720px, got ${Math.round(ex.search)}`);
        await assertButtonPolish(page, "1280px Explore");
        await assertGeometricHealth(page, "1280px Explore (polished)");
        await maybeSaveGuardScreenshot(page, "polish-explore-1280.png");
        assert.deepEqual(errors, [], `Unexpected JS errors in 1280px Button Polish suite: ${errors.join("; ")}`);
      } finally {
        await bctx.close();
      }
    }

    // Short 640x300 viewport: ⋯ menu must clamp inside viewport & allow hitting first and last items;
    // plus same-account dual-tab: trash restore in Tab A must preserve Album Detail selection in Tab B
    {
      const bctx = await browser.newContext({ viewport: { width: 640, height: 300 }, hasTouch: true });
      await mockAvatars(bctx);
      await bctx.addCookies([ownerCookieObj]);
      const pageA = await bctx.newPage();
      const pageB = await bctx.newPage();
      const errors = [];
      pageA.on("pageerror", (e) => errors.push(`pageA pageerror: ${e.message}`));
      pageB.on("pageerror", (e) => errors.push(`pageB pageerror: ${e.message}`));
      try {
        await routeRecs(pageA);
        await pageA.goto(`${ctx.baseUrl}/#tab=photos&sub=explore`, { waitUntil: "networkidle" });
        await pageA.waitForSelector('[data-action="photo-rec-preview-existing"]');
        await pageA.click('[data-action="photo-rec-preview-existing"]');
        await pageA.waitForSelector(".photo-select-bar.is-rec-dock");
        const shortItems = await openMoreMenu(pageA, ".photo-select-bar-tools", "640x300 Short Dock ⋯");
        assert.ok(shortItems.length >= 5, `640x300 short Dock ⋯ must list >= 5 items, got ${shortItems.length}`);
        await pageA.keyboard.press("Escape");

        // Ultra-short 640x210 viewport: explicitly triggers bestSpace < 56 fixed-panel fallback even inside backdrop-filter Dock
        await pageA.setViewportSize({ width: 640, height: 210 });
        const ultraShortItems = await openMoreMenu(pageA, ".photo-select-bar-tools", "640x210 Ultra-Short Dock ⋯");
        assert.ok(ultraShortItems.length >= 5, `640x210 ultra-short Dock ⋯ must list >= 5 items, got ${ultraShortItems.length}`);
        const ultraBounds = await pageA.evaluate(() => {
          const menu = document.querySelector(".photo-select-bar-tools .action-more-menu:not([hidden])");
          const bnav = document.querySelector(".bottom-nav");
          const mr = menu.getBoundingClientRect();
          const br = bnav && getComputedStyle(bnav).display !== "none" ? bnav.getBoundingClientRect() : null;
          return { pos: menu.style.position, top: mr.top, bottom: mr.bottom, bnavTop: br ? br.top : window.innerHeight };
        });
        assert.equal(ultraBounds.pos, "fixed", `640x210 must enter bestSpace < 56 fixed-panel fallback, got ${JSON.stringify(ultraBounds)}`);
        assert.ok(ultraBounds.bottom <= ultraBounds.bnavTop + 0.5, `640x210 fallback panel must stay above bottom-nav: ${JSON.stringify(ultraBounds)}`);
        await pageA.keyboard.press("Escape");
        await pageA.setViewportSize({ width: 640, height: 300 });

        // Tab B: open Album Detail (normal mobile height) and select 1 photo
        await pageB.setViewportSize({ width: 390, height: 800 });
        await pageB.goto(`${ctx.baseUrl}/#tab=photos&sub=albums`, { waitUntil: "networkidle" });
        await pageB.waitForSelector(`[data-action="photo-open-album"][data-album-id="${MOCK_ALBUM_ID}"]`);
        await pageB.click(`[data-action="photo-open-album"][data-album-id="${MOCK_ALBUM_ID}"]`);
        await pageB.waitForSelector('.photo-month-grid .photo-tile[data-source="album"]');
        await pageB.click('.photo-album-detail-head [data-action="photo-toggle-select"]');
        await pageB.waitForSelector(".photo-select-bar");
        await pageB.locator('.photo-month-grid .photo-tile[data-source="album"]').first().click();
        await pageB.waitForFunction(() => (document.querySelector(".photo-select-bar")?.textContent || "").includes("已选 1 项"));

        // Tab A: open Trash and trigger restore-all (broadcasts photo_invalidate refetchOnly across tabs)
        const TRASH_X = "44444444-4444-4444-8444-444444444401";
        await pageA.route("**/api/family/photos/timeline*", async (route) => {
          if (!route.request().url().includes("filter=trash")) { await route.continue(); return; }
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              connected: true,
              totalCount: 1,
              hasMore: false,
              nextBucket: null,
              nextOffset: 0,
              buckets: [{ timeBucket: "2026-10-01", count: 1 }],
              loadedBuckets: ["2026-10-01"],
              items: [{ id: TRASH_X, type: "IMAGE", filename: "tx.jpg", bucket: "2026-10-01", fileCreatedAt: "2026-10-01T10:00:00Z", thumbUrl: `/api/family/photos/assets/${MOCK_ASSET_1}/thumbnail`, viewUrl: `/api/family/photos/assets/${MOCK_ASSET_1}/preview`, downloadUrl: `/api/family/photos/assets/${MOCK_ASSET_1}/download` }],
            }),
          });
        });
        await pageA.route("**/api/family/photos/trash/restore*", async (route) => {
          await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
        });
        const albumSilentRefetchPromise = pageB.waitForResponse(
          (r) => r.url().includes(`/api/family/photos/albums/${MOCK_ALBUM_ID}`) && r.status() === 200,
          { timeout: 5000 }
        );
        await pageA.click('.photos-subnav-btn[data-sub="trash"]');
        await pageA.waitForSelector('.photo-subtoolbar-actions [data-action="photo-trash-restore-all"]');
        await pageA.click('.photo-subtoolbar-actions [data-action="photo-trash-restore-all"]');
        await pageA.waitForSelector("#fh-dialog-ok");
        await pageA.click("#fh-dialog-ok");
        await albumSilentRefetchPromise;
        await pageB.waitForTimeout(80);
        assert.equal(await pageB.locator(".photo-album-detail-head").count(), 1, "Tab B must remain in Album Detail after Tab A trash restore");
        assert.ok(((await pageB.locator(".photo-select-bar").innerText()) || "").includes("已选 1 项"), "Tab B must preserve Album Detail selection after Tab A trash restore");
        assert.deepEqual(errors, [], `Unexpected JS errors in 640x300 / dual-tab suite: ${errors.join("; ")}`);
      } finally {
        await bctx.close();
      }
    }
    console.log("  [PASS] [UI Guard] Button polish (36px tier, single-row ≤2+⋯ headers, menus, no-orphan docks, no 'undefined') & sticky frosted fade (pixel probe) at 360/390/1280");
  }

  // 7. Topbar + sticky pill bar = ONE header surface (no colour layering / seam / inset rectangle) at 360 / 390 / 412 / 1280
  {
    for (const vp of [{ w: 360, h: 800 }, { w: 390, h: 844 }, { w: 412, h: 915 }, { w: 1280, h: 800 }]) {
      const tag = `${vp.w}px`;
      const bctx = await browser.newContext({ viewport: { width: vp.w, height: vp.h }, hasTouch: vp.w < 760 });
      await mockAvatars(bctx);
      await bctx.addCookies([ownerCookieObj]);
      const page = await bctx.newPage();
      const errors = [];
      page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
      page.on("console", (m) => {
        if (m.type() === "error") errors.push(`console.error: ${m.text()}`);
      });
      try {
        await page.goto(`${ctx.baseUrl}/#tab=store`, { waitUntil: "networkidle" });
        await page.waitForSelector("#store-results .store-card");
        await assertUnifiedHeaderSurface(page, `${tag} Store`, ".store-topbar");
        await assertFadeClearOfNextRow(page, `${tag} Store`, ".store-topbar");
        await page.goto(`${ctx.baseUrl}/#tab=mine`, { waitUntil: "networkidle" });
        await page.waitForSelector(".mine-topbar");
        await assertUnifiedHeaderSurface(page, `${tag} Mine`, ".mine-topbar");
        await assertFadeClearOfNextRow(page, `${tag} Mine`, ".mine-topbar");
        await page.goto(`${ctx.baseUrl}/#tab=photos&sub=timeline`, { waitUntil: "networkidle" });
        await page.waitForSelector(".photo-tile");
        await page.evaluate(() => window.scrollTo(0, 0));
        for (const sub of ["explore", "albums", "shared", "trash", "timeline"]) {
          await page.click(`.photos-subnav-btn[data-sub="${sub}"]`);
          await page.waitForSelector(`.photos-subnav-btn.active[data-sub="${sub}"]`);
          await page.waitForTimeout(120);
          await assertUnifiedHeaderSurface(page, `${tag} Photos ${sub} (top)`, ".photos-topbar");
          await assertFadeClearOfNextRow(page, `${tag} Photos ${sub} (top)`, ".photos-topbar");
        }
        await page.waitForSelector(".photo-tile");
        await maybeSaveGuardScreenshot(page, `header-surface-top-${vp.w}.png`);

        // Negative self-check: the old layering (own topbar fill + hairline, 10px-inset backing, bar resting 16–24px
        // below the topbar) must be rejected
        const negLayered = await page.addStyleTag({
          content:
            "body .topbar{background-color:rgba(250,248,244,0.88)!important;backdrop-filter:blur(14px)!important;-webkit-backdrop-filter:blur(14px)!important;border-bottom-color:rgba(15,23,42,0.08)!important;transition:none!important}" +
            ".container>.tab-control-bar.smart-sticky-bar:first-child{margin-top:0!important}" +
            ".container>.tab-control-bar.smart-sticky-bar:first-child::before{top:-8px!important;left:-10px!important;right:-10px!important}",
        });
        await assert.rejects(
          () => assertUnifiedHeaderSurface(page, "Negative Probe Layered Header", ".photos-topbar"),
          /one header surface|--sticky-bar-gap|viewport edges|show through|layered/,
          "assertUnifiedHeaderSurface must reject the layered topbar / inset backing header"
        );
        await negLayered.evaluate((n) => n.remove());
        await page.waitForTimeout(320); // let the delayed (0.22s) topbar hand-over settle
        // Negative self-check: a seam-only regression (topbar keeps its own fill on top of the shared backing)
        const negSeam = await page.addStyleTag({ content: "body .topbar{background-color:rgba(250,248,244,0.88)!important;transition:none!important}" });
        await assert.rejects(
          () => assertUnifiedHeaderSurface(page, "Negative Probe Topbar Fill", ".photos-topbar"),
          /one header surface/,
          "assertUnifiedHeaderSurface must reject a topbar that keeps its own fill"
        );
        await negSeam.evaluate((n) => n.remove());
        await page.waitForTimeout(320); // let the delayed (0.22s) topbar hand-over settle
        // Negative self-check: pixel probe alone catches an inset backing even if computed checks were bypassed
        const negInset = await page.addStyleTag({
          content: ".container>.tab-control-bar.smart-sticky-bar:first-child::before{left:-10px!important;right:-10px!important}",
        });
        await assert.rejects(
          () => assertUnifiedHeaderSurface(page, "Negative Probe Inset Backing", ".photos-topbar"),
          /viewport edges/,
          "assertUnifiedHeaderSurface must reject a backing that stops short of the viewport edges"
        );
        await negInset.evaluate((n) => n.remove());
        // Negative self-check: the old 12px bottom spacing under a longer fade band would wash over 全部 / 选择
        const negTight = await page.addStyleTag({ content: ".tab-control-bar.smart-sticky-bar{margin-bottom:12px!important}" });
        await assert.rejects(
          () => assertFadeClearOfNextRow(page, "Negative Probe Tight Bottom Spacing", ".photos-topbar"),
          /washes over the next row/,
          "assertFadeClearOfNextRow must reject a fade band that overlaps the next row at rest"
        );
        await negTight.evaluate((n) => n.remove());

        // Stuck state: photos scroll underneath, the header stays one surface
        await page.evaluate(() => {
          const sp = document.createElement("div");
          sp.id = "__scroll_spacer__";
          sp.style.height = "1600px";
          document.querySelector("main.container").appendChild(sp);
        });
        assert.ok(await scrollAndRevealStickyBar(page), `${tag} timeline must be scrollable for the stuck header probe`);
        await maybeSaveGuardScreenshot(page, `header-surface-stuck-${vp.w}.png`);
        await assertUnifiedHeaderSurface(page, `${tag} Photos timeline (stuck)`, ".photos-topbar");

        // Auto-hidden bar: the topbar takes back its own frosted fill and hairline; reveal hands them back again
        await page.evaluate(() => window.scrollTo(0, 700));
        await page.waitForTimeout(60);
        await page.evaluate(() => window.scrollTo(0, 900));
        await page.waitForFunction(() => document.body.classList.contains("smart-bar-hidden"));
        await page.waitForTimeout(320);
        const hiddenTopbar = await page.evaluate(() => {
          const cs = getComputedStyle(document.querySelector(".topbar"));
          const a = (c) => {
            const m = /rgba?\(([^)]+)\)/.exec(c || "");
            if (!m) return 0;
            const p = m[1].split(",").map((x) => parseFloat(x));
            return p.length >= 4 ? p[3] : 1;
          };
          return { bg: a(cs.backgroundColor), border: a(cs.borderBottomColor), backdrop: cs.backdropFilter || cs.webkitBackdropFilter || "none" };
        });
        assert.ok(
          hiddenTopbar.bg >= 0.9 && hiddenTopbar.border > 0 && /blur\(14px\)/.test(hiddenTopbar.backdrop),
          `${tag} topbar must regain its own frosted fill + hairline while the bar is auto-hidden, got ${JSON.stringify(hiddenTopbar)}`
        );
        await maybeSaveGuardScreenshot(page, `header-surface-hidden-${vp.w}.png`);
        await page.evaluate(() => window.scrollTo(0, 860));
        await page.waitForFunction(() => !document.body.classList.contains("smart-bar-hidden"));
        await page.waitForTimeout(420);
        await assertUnifiedHeaderSurface(page, `${tag} Photos timeline (revealed again)`, ".photos-topbar");
        await page.evaluate(() => {
          document.getElementById("__scroll_spacer__")?.remove();
          window.scrollTo(0, 0);
        });
        assert.deepEqual(errors, [], `Unexpected JS/console errors in ${tag} unified header suite: ${errors.join("; ")}`);
      } finally {
        await bctx.close();
      }
    }
    console.log("  [PASS] [UI Guard] Topbar + sticky pill bar render as ONE header surface (no seam / gap strip / inset rectangle, pixel probe, hide/reveal) at 360/390/412/1280 across Store, Mine & all 5 Photos tabs");
  }

  // 7b. Prepended banner (older Android APK -> update banner): unified header mode must switch OFF while the banner is
  // visible (rest, download progress, error, scrolled-past/stuck) and switch back ON seamlessly once it is dismissed.
  {
    for (const vp of [{ w: 390, h: 844 }, { w: 412, h: 915 }, { w: 1280, h: 800 }]) {
      const tag = `${vp.w}px Android v2.0.1`;
      const bctx = await browser.newContext({
        viewport: { width: vp.w, height: vp.h },
        hasTouch: vp.w < 760,
        userAgent: "Mozilla/5.0 (Linux; Android 14) FamilyHubAndroid/2.0",
      });
      await mockAvatars(bctx);
      await bctx.addCookies([ownerCookieObj]);
      await bctx.addInitScript(makeAndroidBridgeScript("2.0.1"));
      const page = await bctx.newPage();
      const errors = [];
      page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
      page.on("console", (m) => {
        if (m.type() === "error") errors.push(`console.error: ${m.text()}`);
      });
      try {
        await page.goto(`${ctx.baseUrl}/#tab=photos&sub=timeline`, { waitUntil: "networkidle" });
        await page.waitForSelector("#update-banner-slot .update-banner");
        await page.waitForSelector(".photo-tile");
        await page.waitForTimeout(320);
        await assertBannerNotCovered(page, `${tag} update banner (rest)`);
        await assertFadeClearOfNextRow(page, `${tag} update banner (rest)`, ".photos-topbar");
        await maybeSaveGuardScreenshot(page, `android-update-banner-${vp.w}.png`);
        // Negative self-check: the regressed rule (bar keyed only on being main's first child) must be rejected
        const negCover = await page.addStyleTag({
          content:
            "body .topbar{background-color:transparent!important;backdrop-filter:none!important;-webkit-backdrop-filter:none!important;transition:none!important}" +
            ".container>.tab-control-bar.smart-sticky-bar:first-child::before{top:calc(-1 * (var(--topbar-h, 58px) + 6px) - 8px)!important}" +
            ".container>.tab-control-bar.smart-sticky-bar:first-child{margin-top:-10px!important}",
        });
        await assert.rejects(
          () => assertBannerNotCovered(page, "Negative Probe Banner Covered", ".photos-topbar"),
          /keep its own frosted fill|reach up over the banner|washed out/,
          "assertBannerNotCovered must reject a sticky backing that covers the update banner"
        );
        await negCover.evaluate((n) => n.remove());
        await page.waitForTimeout(320);
        // Pixel probe on its own (geometry left intact): a frosted layer painted over the banner must be caught
        const negWash = await page.addStyleTag({
          content: "#update-banner-slot{position:relative}#update-banner-slot::after{content:'';position:absolute;inset:0;background:rgba(250,248,244,0.95);pointer-events:none}",
        });
        await assert.rejects(
          () => assertBannerNotCovered(page, "Negative Probe Washed Banner", ".photos-topbar"),
          /washed out/,
          "assertBannerNotCovered pixel probe must reject a frosted layer over the banner"
        );
        await negWash.evaluate((n) => n.remove());

        // Download progress and error states change the banner height in place (updateAppUpdateProgressDom)
        await page.evaluate(() => window.__onAppUpdateProgress__({ percent: 42, downloading: true, status: "正在下载 42%" }));
        await page.waitForSelector(".update-banner .progress-track");
        await page.waitForTimeout(120);
        await assertBannerNotCovered(page, `${tag} update banner (downloading)`);
        await maybeSaveGuardScreenshot(page, `android-update-banner-downloading-${vp.w}.png`);
        await page.evaluate(() => window.__onAppUpdateProgress__({ percent: 0, downloading: false, status: "下载失败", error: "网络中断，请稍后重试" }));
        await page.waitForSelector(".update-banner-close");
        await page.waitForTimeout(120);
        await assertBannerNotCovered(page, `${tag} update banner (error)`);

        // Scrolled past the banner: the bar sticks under the topbar, the topbar still keeps its own material
        await page.evaluate(() => {
          const sp = document.createElement("div");
          sp.id = "__scroll_spacer__";
          sp.style.height = "1600px";
          document.querySelector("main.container").appendChild(sp);
        });
        assert.ok(await scrollAndRevealStickyBar(page), `${tag} timeline must be scrollable for the stuck probe`);
        const stuck = await page.evaluate(() => {
          const tb = document.querySelector(".topbar");
          const bar = document.querySelector(".photos-topbar");
          const cs = getComputedStyle(tb);
          const ps = getComputedStyle(bar, "::before");
          const tr = tb.getBoundingClientRect();
          const br = bar.getBoundingClientRect();
          return {
            bg: cs.backgroundColor,
            backdrop: cs.backdropFilter || cs.webkitBackdropFilter || "none",
            gap: br.top - tr.bottom,
            backingTop: br.top + parseFloat(ps.top),
            topbarBottom: tr.bottom,
            backingLeft: br.left + parseFloat(ps.left),
            backingRight: br.right - parseFloat(ps.right),
            vw: document.documentElement.clientWidth,
            scrollW: document.documentElement.scrollWidth,
          };
        });
        assert.ok(/0\.95\)$/.test(stuck.bg) && /blur\(14px\)/.test(stuck.backdrop), `${tag} stuck: topbar keeps its own material while the banner exists, got ${stuck.bg} / ${stuck.backdrop}`);
        assert.ok(Math.abs(stuck.backingTop - stuck.topbarBottom) <= 0.75, `${tag} stuck: backing must meet the topbar edge (no gap strip), got ${stuck.backingTop} vs ${stuck.topbarBottom}`);
        assert.ok(stuck.backingLeft <= 0.5 && stuck.backingRight >= stuck.vw - 0.5 && stuck.scrollW <= stuck.vw + 1, `${tag} stuck: backing must bleed edge to edge without overflow`);
        await maybeSaveGuardScreenshot(page, `android-update-banner-stuck-${vp.w}.png`);
        await page.evaluate(() => {
          document.getElementById("__scroll_spacer__")?.remove();
          window.scrollTo(0, 0);
        });
        await page.waitForTimeout(200);

        // Dismiss: the slot empties and the unified header surface comes back without a layer step
        await page.click('.update-banner-close[data-action="app-dismiss-update"]');
        await page.waitForSelector("#update-banner-slot .update-banner", { state: "detached" });
        await page.waitForTimeout(320);
        assert.equal(await page.locator("#update-banner-slot:empty").count(), 1, `${tag} dismissed banner slot must be :empty`);
        await assertUnifiedHeaderSurface(page, `${tag} after dismissing the update banner`, ".photos-topbar");
        await assertFadeClearOfNextRow(page, `${tag} after dismissing the update banner`, ".photos-topbar");
        await maybeSaveGuardScreenshot(page, `android-update-banner-dismissed-${vp.w}.png`);

        // The other prepended slots use the same markup as the app (sign-out revocation alert renders BEFORE the
        // update slot, the pending-share retry notice AFTER it): either one must switch the unified mode off too
        for (const probe of [
          { where: "beforebegin", html: '<div class="container" style="margin-top:10px" id="__pre_banner_probe__"><div class="inline-alert-danger" role="alert">退出登录时未能停止本机备份</div></div>' },
          { where: "afterend", html: '<div class="container" style="margin-top:10px" id="__pre_banner_probe__"><div class="pending-share-retry-notice" style="padding:10px 14px;border-radius:12px;background:#fff7ed;border:1px solid #fed7aa">有待接收的手机分享文件</div></div>' },
        ]) {
          await page.evaluate(({ where, html }) => document.getElementById("update-banner-slot").insertAdjacentHTML(where, html), probe);
          await page.waitForTimeout(80);
          const pre = await page.evaluate(() => {
            const tb = getComputedStyle(document.querySelector(".topbar"));
            const bar = document.querySelector(".photos-topbar");
            const ps = getComputedStyle(bar, "::before");
            const n = document.getElementById("__pre_banner_probe__").getBoundingClientRect();
            return { bg: tb.backgroundColor, backingTop: bar.getBoundingClientRect().top + parseFloat(ps.top), noticeBottom: n.bottom };
          });
          assert.ok(/0\.95\)$/.test(pre.bg), `${tag} ${probe.where} notice: topbar must keep its own fill, got ${pre.bg}`);
          assert.ok(pre.backingTop >= pre.noticeBottom - 0.5, `${tag} ${probe.where} notice: backing (${pre.backingTop}) must not cover the notice (bottom ${pre.noticeBottom})`);
          await page.evaluate(() => document.getElementById("__pre_banner_probe__").remove());
          await page.waitForTimeout(320);
          await assertUnifiedHeaderSurface(page, `${tag} after removing the ${probe.where} notice`, ".photos-topbar");
        }
        assert.deepEqual(errors, [], `Unexpected JS/console errors in ${tag} update banner header suite: ${errors.join("; ")}`);
      } finally {
        await bctx.close();
      }
    }
    console.log("  [PASS] [UI Guard] Visible Android update banner (rest / downloading / error / stuck) switches the unified header off: banner fully visible & clickable (pixel probe), sign-out / pending-share notices off too, seamless unified header after dismiss at 390/412/1280");
  }
}

function makeHardenedNativeChannelScript(appVersion, persistKey) {
  const storageKey = persistKey || "";
  return `
    window.__BRIDGE_LOG__ = [];
    (function () {
      // Only inject into top-level main frame, mirroring WebViewCompat.addWebMessageListener + isMainFrame check
      if (window !== window.top) return;
      const storageKey = ${JSON.stringify(storageKey)};
      const REVOKED = "__FAMILY_HUB_UNBOUND_REVOKED__";
      const defaults = {
        appVersion: ${JSON.stringify(appVersion)},
        appVersionCode: ${JSON.stringify(appVersion)} === "2.3.2" ? 8 : (${JSON.stringify(appVersion)} === "2.3.1" ? 7 : (${JSON.stringify(appVersion)} === "2.3.0" ? 6 : (${JSON.stringify(appVersion)} === "2.1.1" ? 5 : (${JSON.stringify(appVersion)} === "2.1.0" ? 4 : 3)))),
        serverUrl: "https://photos.example.test",
        apiKey: "",
        hasApiKey: false,
        immichEmail: "",
        enabled: false,
        wifiOnly: true,
        chargingOnly: false,
        selectedBuckets: ["Camera"],
        hasPermission: true,
        isRunning: false,
        current: 0,
        total: 0,
        currentFile: "",
        backedUpCount: 42,
        lastSyncAt: Date.now() - 60000,
        lastStatus: "就绪",
        lastError: ""
      };
      let persisted = null;
      if (storageKey) {
        try {
          const raw = window.localStorage.getItem(storageKey);
          if (raw) persisted = JSON.parse(raw);
        } catch (_e) {}
      }
      window.__BACKUP_STATE__ = Object.assign({}, defaults, persisted || {});
      function saveState() {
        const key = String(window.__BACKUP_STATE__.apiKey || "").trim();
        const email = String(window.__BACKUP_STATE__.immichEmail || "").trim();
        window.__BACKUP_STATE__.hasApiKey = Boolean(key && email && key !== REVOKED && email !== REVOKED);
        if (storageKey) {
          try { window.localStorage.setItem(storageKey, JSON.stringify(window.__BACKUP_STATE__)); } catch (_e) {}
        }
      }
      saveState();

      window.__NOTIF_STATE__ = {
        enabled: false,
        instantMode: true,
        hasPermission: true,
        deviceId: "",
        registered: false,
        serviceRunning: false,
        lastEventId: 0,
        lastError: ""
      };
      const listeners = [];
      const channel = {
        onmessage: null,
        addEventListener: (type, fn) => { if (type === "message" && typeof fn === "function") listeners.push(fn); },
        postMessage: (raw) => {
          const req = JSON.parse(raw || "{}");
          const method = req.method;
          const args = req.args || {};
          let result = null;
          switch (method) {
            case "getBridgeCapabilities":
              if (${JSON.stringify(appVersion)} === "2.3.2") {
                result = JSON.stringify({
                  protocolVersion: 2,
                  appVersion: "2.3.2",
                  appVersionCode: 8,
                  sharedFileBatchId: true,
                  sharedFileClearReceipt: true,
                  strictNotifClearBasis: true,
                  accountSwitchIsolation: true,
                });
              } else {
                const errReply = JSON.stringify({ id: req.id, ok: false, result: null, error: "unknown_method" });
                queueMicrotask(() => {
                  const ev = { data: errReply };
                  if (typeof channel.onmessage === "function") channel.onmessage(ev);
                  for (const fn of listeners) fn(ev);
                });
                return;
              }
              break;
            case "getAppVersion":
              result = ${JSON.stringify(appVersion)};
              break;
            case "getAppVersionCode":
              result = defaults.appVersionCode;
              break;
            case "startOAuth":
              window.__BRIDGE_LOG__.push(["startOAuth", args.provider]);
              result = true;
              break;
            case "shareText":
              window.__BRIDGE_LOG__.push(["shareText", args.title, args.text]);
              result = true;
              break;
            case "getPendingSharedFiles":
              result = "[]";
              break;
            case "readSharedFileChunk":
              result = "";
              break;
            case "clearPendingSharedFiles":
              result = true;
              break;
            case "openCloudPhotos":
              window.__BRIDGE_LOG__.push(["openCloudPhotos", args.url]);
              result = true;
              break;
            case "hasPhotoPermission":
              result = true;
              break;
            case "requestPhotoPermission":
              window.__BRIDGE_LOG__.push(["requestPhotoPermission"]);
              result = true;
              break;
            case "listPhotoBuckets":
              result = JSON.stringify([{ name: "Camera", count: 128 }, { name: "WeiXin", count: 45 }]);
              break;
            case "getPhotoBackupStatus": {
              const s = Object.assign({}, window.__BACKUP_STATE__);
              delete s.apiKey;
              result = JSON.stringify(s);
              break;
            }
            case "configurePhotoBackup": {
              const patch = args.config || args;
              if (patch.clearCredentials || patch.apiKey === REVOKED || patch.immichEmail === REVOKED) {
                window.__BACKUP_STATE__.apiKey = "";
                window.__BACKUP_STATE__.immichEmail = "";
                window.__BACKUP_STATE__.enabled = false;
              } else {
                const hasAccountField = Object.prototype.hasOwnProperty.call(patch, "apiKey") || Object.prototype.hasOwnProperty.call(patch, "immichEmail");
                if (hasAccountField) {
                  const k = typeof patch.apiKey === "string" ? patch.apiKey.trim() : "";
                  const e = typeof patch.immichEmail === "string" ? patch.immichEmail.trim() : "";
                  if (k && e) {
                    window.__BACKUP_STATE__.apiKey = k;
                    window.__BACKUP_STATE__.immichEmail = e;
                    if (typeof patch.enabled === "boolean") window.__BACKUP_STATE__.enabled = patch.enabled;
                  }
                } else if (typeof patch.enabled === "boolean") {
                  if (!patch.enabled || window.__BACKUP_STATE__.hasApiKey) {
                    window.__BACKUP_STATE__.enabled = patch.enabled;
                  }
                }
                if (typeof patch.wifiOnly === "boolean") window.__BACKUP_STATE__.wifiOnly = patch.wifiOnly;
                if (typeof patch.chargingOnly === "boolean") window.__BACKUP_STATE__.chargingOnly = patch.chargingOnly;
                if (Array.isArray(patch.selectedBuckets)) window.__BACKUP_STATE__.selectedBuckets = patch.selectedBuckets;
              }
              saveState();
              window.__BRIDGE_LOG__.push(["configurePhotoBackup", patch]);
              const s = Object.assign({}, window.__BACKUP_STATE__);
              delete s.apiKey;
              result = JSON.stringify(s);
              break;
            }
            case "triggerPhotoBackupNow":
              window.__BRIDGE_LOG__.push(["triggerPhotoBackupNow"]);
              result = true;
              break;
            case "clearPhotoBackupError": {
              window.__BACKUP_STATE__.lastError = "";
              window.__BACKUP_STATE__.lastStatus = "";
              saveState();
              window.__BRIDGE_LOG__.push(["clearPhotoBackupError"]);
              const s = Object.assign({}, window.__BACKUP_STATE__);
              delete s.apiKey;
              result = JSON.stringify(s);
              break;
            }
            case "downloadAndInstallUpdate":
              window.__BRIDGE_LOG__.push(["downloadAndInstallUpdate", args.apkUrl, args.fileName, args.expectedSha256]);
              result = true;
              break;
            case "getNotificationStatus":
              result = JSON.stringify(window.__NOTIF_STATE__);
              break;
            case "requestNotificationPermission":
              window.__BRIDGE_LOG__.push(["requestNotificationPermission"]);
              result = true;
              break;
            case "configureNotifications": {
              const patch = args.config || args;
              if (patch.clearCredentials) {
                if (${JSON.stringify(appVersion)} === "2.3.2") {
                  const reason = typeof patch.clearReason === "string" ? patch.clearReason.trim() : "";
                  const hasConfirmed = patch.serverRevocationConfirmed === true;
                  const unregOk = reason === "confirmed_unregistered" && !window.__NOTIF_STATE__.registered && !window.__NOTIF_STATE__.deviceId;
                  const revOk = (reason === "server_revoked" || reason === "") && hasConfirmed;
                  if (!unregOk && !revOk) {
                    const errReply = JSON.stringify({ id: req.id, ok: false, result: null, error: "missing_clear_credentials_basis" });
                    queueMicrotask(() => {
                      const ev = { data: errReply };
                      if (typeof channel.onmessage === "function") channel.onmessage(ev);
                      for (const fn of listeners) fn(ev);
                    });
                    return;
                  }
                }
                window.__NOTIF_STATE__.deviceId = "";
                window.__NOTIF_STATE__.registered = false;
                window.__NOTIF_STATE__.enabled = false;
              } else {
                if (patch.deviceId) window.__NOTIF_STATE__.deviceId = patch.deviceId;
                if (patch.deviceToken) window.__NOTIF_STATE__.registered = true;
                if (typeof patch.enabled === "boolean") window.__NOTIF_STATE__.enabled = patch.enabled;
              }
              if (typeof patch.instantMode === "boolean") window.__NOTIF_STATE__.instantMode = patch.instantMode;
              window.__BRIDGE_LOG__.push(["configureNotifications", patch]);
              result = JSON.stringify(window.__NOTIF_STATE__);
              break;
            }
            case "isolateAccountNotifications": {
              const expectedId = String(args.expectedDeviceId || "").trim();
              const reason = String(args.reason || "").trim();
              if (reason !== "account_switch_isolation" || !expectedId || expectedId !== window.__NOTIF_STATE__.deviceId) {
                const errReply = JSON.stringify({ id: req.id, ok: false, result: null, error: "isolation_device_mismatch" });
                queueMicrotask(() => {
                  const ev = { data: errReply };
                  if (typeof channel.onmessage === "function") channel.onmessage(ev);
                  for (const fn of listeners) fn(ev);
                });
                return;
              }
              window.__NOTIF_STATE__.deviceId = "";
              window.__NOTIF_STATE__.registered = false;
              window.__NOTIF_STATE__.enabled = false;
              window.__NOTIF_STATE__.lastClearReason = reason;
              window.__BRIDGE_LOG__.push(["isolateAccountNotifications", args]);
              result = JSON.stringify(window.__NOTIF_STATE__);
              break;
            }
            case "pollNotificationsNow":
              window.__BRIDGE_LOG__.push(["pollNotificationsNow"]);
              result = true;
              break;
          }
          const reply = JSON.stringify({ id: req.id, ok: true, result });
          queueMicrotask(() => {
            const ev = { data: reply };
            if (typeof channel.onmessage === "function") channel.onmessage(ev);
            for (const fn of listeners) fn(ev);
          });
        }
      };
      window.FamilyHubNativeChannel = channel;
    })();
  `;
}

function makeAndroidBridgeScript(appVersion, persistKey) {
  const storageKey = persistKey || "";
  return `
    window.__BRIDGE_LOG__ = [];
    (function () {
      const storageKey = ${JSON.stringify(storageKey)};
      const defaults = {
        appVersion: ${JSON.stringify(appVersion)},
        serverUrl: "https://photos.example.test",
        apiKey: "",
        hasApiKey: false,
        immichEmail: "",
        enabled: false,
        wifiOnly: true,
        chargingOnly: false,
        selectedBuckets: ["Camera"],
        hasPermission: true,
        isRunning: false,
        current: 0,
        total: 0,
        currentFile: "",
        backedUpCount: 42,
        lastSyncAt: Date.now() - 60000,
        lastStatus: "就绪",
        lastError: ""
      };
      let persisted = null;
      if (storageKey) {
        try {
          const raw = window.localStorage.getItem(storageKey);
          if (raw) persisted = JSON.parse(raw);
        } catch (_e) {}
      }
      window.__BACKUP_STATE__ = Object.assign({}, defaults, persisted || {});
      function saveState() {
        window.__BACKUP_STATE__.hasApiKey = Boolean(String(window.__BACKUP_STATE__.apiKey || "").trim());
        if (storageKey) {
          try { window.localStorage.setItem(storageKey, JSON.stringify(window.__BACKUP_STATE__)); } catch (_e) {}
        }
      }
      saveState();
      window.__NOTIF_STATE__ = {
        enabled: false,
        instantMode: true,
        hasPermission: true,
        deviceId: "",
        registered: false,
        serviceRunning: false,
        lastEventId: 0,
        lastError: ""
      };
      window.AndroidBridge = {
        getAppVersion: () => ${JSON.stringify(appVersion)},
        getAppVersionCode: () => (${JSON.stringify(appVersion)} === "2.1.0" ? 4 : 3),
        startOAuth: (p) => window.__BRIDGE_LOG__.push(["startOAuth", p]),
        shareText: (t, x) => window.__BRIDGE_LOG__.push(["shareText", t, x]),
        getPendingSharedFiles: () => "[]",
        readSharedFileChunk: () => "",
        clearPendingSharedFiles: () => {},
        openCloudPhotos: (u) => window.__BRIDGE_LOG__.push(["openCloudPhotos", u]),
        hasPhotoPermission: () => true,
        requestPhotoPermission: () => window.__BRIDGE_LOG__.push(["requestPhotoPermission"]),
        listPhotoBuckets: () => JSON.stringify([{ name: "Camera", count: 128 }, { name: "WeiXin", count: 45 }]),
        getPhotoBackupStatus: () => {
          const s = Object.assign({}, window.__BACKUP_STATE__);
          delete s.apiKey;
          return JSON.stringify(s);
        },
        configurePhotoBackup: (json) => {
          const patch = JSON.parse(json);
          // Mirror Android PhotoBackupPrefs.saveConfig exact semantics: ignore blank string fields!
          if (typeof patch.serverUrl === "string" && patch.serverUrl.trim()) window.__BACKUP_STATE__.serverUrl = patch.serverUrl.trim().replace(/\\/+$/, "");
          if (typeof patch.apiKey === "string" && patch.apiKey.trim()) window.__BACKUP_STATE__.apiKey = patch.apiKey.trim();
          if (typeof patch.immichEmail === "string" && patch.immichEmail.trim()) window.__BACKUP_STATE__.immichEmail = patch.immichEmail.trim();
          if (typeof patch.enabled === "boolean") window.__BACKUP_STATE__.enabled = patch.enabled;
          if (typeof patch.wifiOnly === "boolean") window.__BACKUP_STATE__.wifiOnly = patch.wifiOnly;
          if (typeof patch.chargingOnly === "boolean") window.__BACKUP_STATE__.chargingOnly = patch.chargingOnly;
          if (Array.isArray(patch.selectedBuckets)) window.__BACKUP_STATE__.selectedBuckets = patch.selectedBuckets;
          saveState();
          window.__BRIDGE_LOG__.push(["configurePhotoBackup", patch]);
          return window.AndroidBridge.getPhotoBackupStatus();
        },
        triggerPhotoBackupNow: () => { window.__BRIDGE_LOG__.push(["triggerPhotoBackupNow"]); return true; },
        downloadAndInstallUpdate: (url, name, sha256) => window.__BRIDGE_LOG__.push(["downloadAndInstallUpdate", url, name, sha256]),
        getNotificationStatus: () => JSON.stringify(window.__NOTIF_STATE__),
        requestNotificationPermission: () => window.__BRIDGE_LOG__.push(["requestNotificationPermission"]),
        configureNotifications: (json) => {
          const patch = JSON.parse(json);
          if (patch.clearCredentials) {
            window.__NOTIF_STATE__.deviceId = "";
            window.__NOTIF_STATE__.registered = false;
            window.__NOTIF_STATE__.enabled = false;
          } else {
            if (patch.deviceId) window.__NOTIF_STATE__.deviceId = patch.deviceId;
            if (patch.deviceToken) window.__NOTIF_STATE__.registered = true;
            if (typeof patch.enabled === "boolean") window.__NOTIF_STATE__.enabled = patch.enabled;
          }
          if (typeof patch.instantMode === "boolean") window.__NOTIF_STATE__.instantMode = patch.instantMode;
          window.__BRIDGE_LOG__.push(["configureNotifications", patch]);
          return JSON.stringify(window.__NOTIF_STATE__);
        },
        pollNotificationsNow: () => { window.__BRIDGE_LOG__.push(["pollNotificationsNow"]); return true; }
      };
    })();
  `;
}

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

// 退出登录成功的唯一标志是 handleSignOut() 最后的 window.location.reload()（只会发生在 /api/auth/signOut 成功之后）。
// 不能用 waitForNavigation：点「退出登录」时确认弹窗会 history.pushState（openConfirmDialog → pushOverlayHistory），
// Playwright 把这次同页导航也算作导航完成，再等 500ms networkidle 就提前放行；CI 慢机上弹窗打开到点「确认退出」
// 之间一旦安静超过 500ms，断言就会抢在 DELETE → signOut 之前执行（signOutHits 仍为 0）。这里只等真正的整页 load。
async function waitForSignOutReload(page) {
  await page.waitForEvent("load", { timeout: 20000 });
  await page.waitForLoadState("networkidle");
}

async function mockAvatars(bctx) {
  await bctx.route("**/api/avatars/**", (route) =>
    route.fulfill({ status: 200, contentType: "image/png", body: TINY_PNG })
  );
  await bctx.route("**/a/**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: "<!doctype html><html><body style='margin:0;padding:24px;font-family:sans-serif;background:#fff'><h1>三亚旅行手册</h1><p>交互网页缩略预览测试</p></body></html>",
    })
  );
}

async function dispatchTouchSwipe(cdp, startX, startY, endX, endY) {
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: Math.round(startX), y: Math.round(startY), id: 1 }],
  });
  const steps = 4;
  for (let i = 1; i <= steps; i++) {
    const x = startX + ((endX - startX) * i) / steps;
    const y = startY + ((endY - startY) * i) / steps;
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: Math.round(x), y: Math.round(y), id: 1 }],
    });
  }
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
}

let primaryErr = null;
try {
  if (UI_FAST_MODE) {
    await runUniversalUiGuardrailsSuite();
    console.log("ALL Gate 4 (--ui-fast) UI geometric guardrails passed!\n");
  } else {
  // === Scenario 1: Mobile Android App v2.0.1 (older than latest v2.1.0 -> MUST show update banner!) ===
  {
    const bctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      userAgent: "Mozilla/5.0 (Linux; Android 14) FamilyHubAndroid/2.0",
    });
    await mockAvatars(bctx);
    const urlObj = new URL(ctx.baseUrl);
    await bctx.addCookies([
      { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
    ]);
    await bctx.addInitScript(makeAndroidBridgeScript("2.0.1"));

    const page = await bctx.newPage();
    const errors = [];
    let expectSimulated502 = false;
    page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        if (expectSimulated502 && msg.text().includes("502")) return;
        errors.push(`console.error: ${msg.text()}`);
      }
    });

    // Deterministic pagination failure-pause + retry route for older bucket 2026-09-01
    let failBucketOnce = true;
    let bucket202609Attempts = 0;
    await page.route("**/api/family/photos/timeline?bucket=2026-09-01*", async (route) => {
      bucket202609Attempts += 1;
      if (failBucketOnce) {
        failBucketOnce = false;
        expectSimulated502 = true;
        await route.fulfill({
          status: 502,
          contentType: "application/json",
          body: JSON.stringify({ statusCode: 502, error: "simulated_failure", message: "模拟分页失败" }),
        });
        return;
      }
      await route.continue();
    });

    await page.goto(ctx.baseUrl, { waitUntil: "networkidle" });

    // Store tab checks: no redundant h1 on mobile, no permanent signout in topbar, unified single Share button per card
    await page.waitForSelector("#store-results .store-card");
    assert.equal(await page.locator('.topbar [data-action="signout"]').count(), 0, "Rare signout button must not sit permanently in global topbar");
    assert.equal(await page.locator("main .compact-header").isVisible(), false, "Mobile Store tab should omit redundant page h1 header so cards start higher");
    assert.equal(await page.locator('main .compact-header [data-action="open-upload"]').count(), 0, "Store header must not duplicate upload button");
    assert.equal(await page.locator('main .compact-header [data-action="open-scanner"]').count(), 0, "Store header must not duplicate scanner button");
    assert.equal(await page.locator('.bottom-nav [data-action="open-scanner"]').count(), 0, "Scanner utility should not occupy a bottom nav tab");
    assert.equal(await page.locator('.bottom-nav [data-action="open-upload"]').count(), 0, "Upload action should not occupy a bottom nav tab");
    assert.equal(await page.locator('.topbar .topbar-scan-btn[aria-label="扫一扫"]').isVisible(), true, "Scanner utility should be reachable from the topbar on mobile");
    assert.equal(await page.locator('.topbar .topbar-upload-btn[aria-label="上传"]').isVisible(), true, "Unified sticky topbar upload button must be visible on mobile");
    assert.equal(await page.locator(".mobile-upload-fab").count(), 0, "Permanent floating upload FAB must be removed in favor of unified sticky topbar upload");
    assert.equal(await page.locator('.store-card .card-footer [data-action="share-item"]').count(), 0, "Store card footer must not duplicate separate share-item next to unified Share button");
    assert.ok((await page.locator('.store-card .card-footer [data-action="open-qr"] svg').count()) >= 3, "Store card footer must render unified SVG Share button");
    // Card-stage previews on legacy AndroidBridge (v2.0.1): skip embedded /a/* iframe to prevent cross-frame bridge exposure, keep static fallback + PDF page-1 thumbnail
    await page.waitForSelector(".card-stage.is-web .stage-web-fallback", { timeout: 8000 });
    await page.waitForSelector(".stage-pdf-thumb.loaded .stage-pdf-img", { timeout: 10000 });
    const legacyWebCardOk = await page.evaluate(() => {
      const card = document.querySelector(".card-stage.is-web");
      if (!card) return false;
      return Boolean(card.querySelector(".stage-web-fallback")) && card.querySelectorAll(".stage-web-iframe").length === 0;
    });
    assert.ok(legacyWebCardOk, "Legacy AndroidBridge WebView must skip embedded .stage-web-iframe and render safe static fallback card");
    console.log("  [PASS] Card-stage thumbnails (legacy AndroidBridge skips /a/* iframe + PDF page-1 image) verified");

    // Open Upload Modal via unified topbar upload button & test 2-tab switching + sticky submit button + notify toggle default ON
    await page.click('.topbar .topbar-upload-btn[data-action="open-upload"]');
    await page.waitForSelector(".upload-target-tabs");
    assert.equal(await page.locator('[data-action="pick-upload-vis"]').count(), 3, "Relay tab should show all 3 visibility options (private/family/public)");
    assert.equal(await page.locator('[data-action="toggle-upload-notify"]').isChecked(), true, "Upload notify should default to checked for family visibility");
    await page.click('[data-action="pick-upload-vis"][data-vis="private"]');
    assert.equal(await page.locator('[data-action="toggle-upload-notify"]').isChecked(), true, "Upload notify should remain checked by default for private visibility");
    await page.click('[data-action="pick-upload-vis"][data-vis="public"]');
    assert.equal(await page.locator('[data-action="toggle-upload-notify"]').isChecked(), true, "Upload notify should remain checked by default for public visibility");
    await page.click('[data-action="pick-upload-vis"][data-vis="family"]');
    const submitVisibleInViewport = await page.evaluate(() => {
      const btn = document.querySelector('[data-action="submit-upload"]');
      if (!btn) return false;
      const r = btn.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= window.innerHeight + 1;
    });
    assert.ok(submitVisibleInViewport, "Upload modal primary submit button must be visible above the fold on 390x844 mobile!");
    assert.equal(await page.locator("#up-id").count(), 0, "Optional short-link field should be collapsed by default on Upload modal");
    await page.click('[data-action="toggle-upload-more"]');
    await page.waitForSelector("#up-id");
    await page.click('[data-action="toggle-upload-more"]');
    const tierTops = await page.locator('[data-action="pick-upload-vis"]').evaluateAll((els) =>
      els.map((el) => Math.round(el.getBoundingClientRect().top))
    );
    assert.ok(new Set(tierTops).size === 1, `3-tier visibility picker wrapped onto multiple rows on mobile! tops=${tierTops}`);
    assert.equal(await page.locator("#up-photo-album").count(), 0, "Relay tab should not show Immich album picker");
    assert.equal(await page.locator("#upload-file-input").getAttribute("multiple"), "", "Relay file input must support multiple selection");
    assert.equal(await page.locator("#upload-file-input").getAttribute("accept"), null, "Relay file input should accept all file types");

    await page.click('[data-action="pick-upload-target"][data-target="photos"]');
    await page.waitForSelector("#up-photo-album");
    assert.equal(await page.locator('[data-action="pick-upload-vis"]').count(), 0, "Photos tab should hide relay visibility options");
    assert.equal(await page.locator("#upload-file-input").getAttribute("multiple"), "", "Photos file input must support multiple selection");
    assert.equal(await page.locator("#upload-file-input").getAttribute("accept"), "image/*,video/*", "Photos file input must strictly filter to image/*,video/*");
    await page.waitForFunction(() => {
      const sel = document.getElementById("up-photo-album");
      return sel && sel.textContent.includes("三亚旅行");
    }, { timeout: 5000 });
    assert.equal(await page.locator("#up-photo-fav").count(), 1, "Photos tab should show favorite option");
    assert.equal(await page.locator("#up-photo-arch").count(), 1, "Photos tab should show archive option");

    await page.click('[data-action="pick-upload-target"][data-target="relay"]');
    await page.waitForSelector('[data-action="pick-upload-vis"]');
    await page.click('[data-action="close-upload"]');
    await page.click('.store-card [data-action="open-qr"]');
    await page.waitForSelector('[data-action="send-item-notify"]');
    await page.click('[data-action="close-qr"]');
    console.log("  [PASS] Store header deduplicated, Upload Modal smart notify default & Share modal manual notify verified");

    const sortOpts = await page.evaluate(() =>
      Array.from(document.querySelectorAll("#store-sort option")).map((o) => o.value)
    );
    assert.ok(!sortOpts.includes("likes") && !sortOpts.includes("views"), `Legacy likes/views sort still present: ${sortOpts}`);
    assert.deepEqual(sortOpts, ["created", "updated", "size", "creator", "name"]);

    await page.selectOption("#store-sort", "size");
    const descIds = await page.locator(".card-title").evaluateAll((els) => els.map((e) => e.getAttribute("data-id")));
    assert.equal(descIds[0], "family-hub-android", `Expected largest item first on size desc, got ${descIds}`);
    await page.click('[data-action="toggle-sort-dir"]');
    const ascIds = await page.locator(".card-title").evaluateAll((els) => els.map((e) => e.getAttribute("data-id")));
    assert.equal(ascIds[ascIds.length - 1], "family-hub-android", `Expected largest item last on size asc, got ${ascIds}`);
    assert.notEqual(ascIds[0], descIds[0], "Toggling sort direction should reorder cards");
    await page.selectOption("#store-sort", "created");

    assert.ok((await page.locator(".update-banner").count()) === 1, "Update banner MUST appear on v2.0.1 when v2.1.0 is available!");
    const avatarOk = await page.evaluate(() => {
      const img = document.querySelector(".user-chip img.avatar-img");
      if (!img) return false;
      const r = img.getBoundingClientRect();
      return img.complete && img.naturalWidth > 0 && r.width >= 24 && Math.abs(r.width - r.height) <= 2;
    });
    assert.ok(avatarOk, "Real profile photo img.avatar-img did not render cleanly inside .user-chip!");
    await assertCleanMobileLayout(page, "Mobile Store Tab");
    console.log("  [PASS] Mobile Store tab layout + real avatar + update banner visible on v2.0.1");

    // Click Update button -> triggers downloadAndInstallUpdate with verified sha256
    await page.click('[data-action="app-do-update"]');
    const updLog = await page.evaluate(() => window.__BRIDGE_LOG__.find((x) => x[0] === "downloadAndInstallUpdate"));
    assert.ok(updLog && updLog[2] === "FamilyHub-v2.1.0.apk", "Clicking update did not invoke AndroidBridge.downloadAndInstallUpdate");
    assert.equal(updLog[3], ctx.apkSha256, `Expected downloadAndInstallUpdate to receive sha256=${ctx.apkSha256}, got ${updLog[3]}`);
    console.log("  [PASS] In-app update button invokes AndroidBridge.downloadAndInstallUpdate with verified sha256");

    // Switch to Photos tab -> MUST render minimalist single-row toolbar + in-app photo gallery (NO bulky hero or backup card on first screen!)
    await page.click('[data-action="nav-photos"]');
    await page.waitForSelector(".photos-topbar");
    await page.waitForSelector(".photo-month-grid .photo-tile");
    await page.waitForFunction(() => {
      const imgs = Array.from(document.querySelectorAll(".photo-tile img"));
      return imgs.length >= 6 && imgs.slice(0, 6).every((img) => img.complete && img.naturalWidth > 0);
    });
    assert.equal(await page.locator(".photos-hero-card").count(), 0, "Photos first screen must NOT render bulky .photos-hero-card");
    assert.equal(await page.locator(".photos-panel").count(), 0, "Photos first screen must NOT render bulky .photos-panel before opening ⚙ settings");
    assert.equal(await page.locator('.photos-topbar [data-action="open-upload"]').count(), 0, "Photos sub-toolbar must NOT duplicate global topbar 上传 action");
    assert.equal(await page.locator('.mobile-upload-fab').count(), 0, "Photos tab must NOT render floating upload FAB");
    assert.equal(await page.locator('header .topbar-upload-btn[data-action="open-upload"]').count(), 1, "Photos tab must keep consistent unified global header upload button");
    assert.equal(await page.locator('[data-action="open-upload"]').count(), 1, "Photos tab must have exactly one upload button (in global header)");
    assert.equal(await page.locator(".photos-subnav .photos-subnav-btn").count(), 5, "Photos sub-nav must expose 5 native tabs (照片/探索/相册/共享/回收站)");
    assert.equal(await page.locator('.photos-topbar [data-action="open-photos-settings"]').count(), 1, "Photos topbar must expose top-right ⚙ settings button");
    const topbarSingleRow = await page.evaluate(() => {
      const bar = document.querySelector(".photos-topbar");
      const nav = document.querySelector(".photos-topbar .photos-subnav");
      const gear = document.querySelector('.photos-topbar [data-action="open-photos-settings"]');
      if (!bar || !nav || !gear) return false;
      const rBar = bar.getBoundingClientRect();
      const rNav = nav.getBoundingClientRect();
      const rGear = gear.getBoundingClientRect();
      return (
        rBar.height <= 56 &&
        Math.abs(rNav.top - rGear.top) <= 8 &&
        rNav.right <= rGear.left + 2
      );
    });
    assert.ok(topbarSingleRow, "Photos compact toolbar must stay on one single row on 390x844 mobile");
    assert.ok((await page.locator(".card-grid").count()) === 0, "Store card-grid leaked into Photos tab!");
    assert.equal(await page.locator(".app-update-card").count(), 0, "Photos tab should not duplicate .app-update-card (lives only in Mine tab)");
    assert.ok((await page.locator(".photo-month-group").count()) >= 2, "Expected date-grouped photo sections!");
    assert.ok((await page.locator(".photo-video-badge").count()) >= 1, "Expected video duration badge on video tile!");

    // Assert actual 3-column square grid geometry on 390x844 mobile viewport
    const gridGeo = await page.evaluate(() => {
      const firstGrid = document.querySelector(".photo-month-grid");
      if (!firstGrid) return null;
      const tiles = Array.from(firstGrid.querySelectorAll(".photo-tile")).slice(0, 4);
      return tiles.map((t) => {
        const r = t.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
      });
    });
    assert.ok(gridGeo && gridGeo.length === 4, "Expected 4 tiles in first month group (2026年12月)");
    assert.ok(Math.abs(gridGeo[1].top - gridGeo[0].top) <= 2, "Tiles 0 and 1 must be on row 1");
    assert.ok(Math.abs(gridGeo[2].top - gridGeo[0].top) <= 2, "Tiles 0 and 2 must be on row 1");
    assert.ok(gridGeo[0].left < gridGeo[1].left && gridGeo[1].left < gridGeo[2].left, "Tiles 0..2 must sit in 3 distinct columns left-to-right");
    assert.ok(Math.abs(gridGeo[0].width - gridGeo[1].width) <= 2 && Math.abs(gridGeo[1].width - gridGeo[2].width) <= 2, "3 columns must have equal widths");
    assert.ok(Math.abs(gridGeo[0].width - gridGeo[0].height) <= 2, "Photo tiles must be square (1:1)");
    assert.ok(gridGeo[3].top >= gridGeo[0].bottom - 1, "Tile 3 must wrap onto row 2 (3 columns per row)");
    assert.ok(Math.abs(gridGeo[3].left - gridGeo[0].left) <= 2, "Tile 3 must align with column 0 on row 2");
    await assertCleanMobileLayout(page, "Mobile Photos Tab");

    // Open Cloud Photos ⚙ settings modal to verify auto-backup panel, toggles, buckets & friendly error UX
    await page.click('[data-action="open-photos-settings"]');
    await page.waitForSelector('.modal-card[data-modal-id="photos-settings"] .photos-panel');
    assert.equal(await page.locator(".backup-toggles .switch-track").count(), 3, "Photos settings should auto-expand 3 pill toggle switches when backup is not yet enabled");
    assert.equal(await page.locator(".backup-progress-box").count(), 0, "Photos settings should hide redundant idle status box when not running and no error");
    assert.equal(await page.locator('.modal-card[data-modal-id="photos-settings"] a[href="/api/family/photos/desktop-uploader.zip"]').count(), 0, "Android WebView Photos settings must hide desktop-uploader.zip");

    // Toggle auto-backup -> MUST invoke AndroidBridge.configurePhotoBackup({enabled: true})
    await page.click('[data-action="photo-toggle-enabled"]');
    const cfgCall = await page.evaluate(() =>
      window.__BRIDGE_LOG__.find((x) => x[0] === "configurePhotoBackup" && x[1].enabled === true)
    );
    assert.ok(cfgCall, "Toggling photo backup switch did not call AndroidBridge.configurePhotoBackup({enabled: true})");

    // Toggle bucket chip -> MUST include WeiXin
    await page.click('[data-action="photo-toggle-bucket"][data-bucket="WeiXin"]');
    const bucketCall = await page.evaluate(() =>
      window.__BRIDGE_LOG__.find((x) => x[0] === "configurePhotoBackup" && Array.isArray(x[1].selectedBuckets) && x[1].selectedBuckets.includes("WeiXin"))
    );
    assert.ok(bucketCall, "Toggling WeiXin bucket chip did not save selectedBuckets");

    // Friendly backup error UX: simulate raw Android DNS error -> calm warning card, collapsible technical detail, 1-tap dismiss
    await page.evaluate(() => {
      window.__BACKUP_STATE__ = Object.assign({}, window.__BACKUP_STATE__, {
        isRunning: false,
        current: 12,
        total: 50,
        lastStatus: "备份中断",
        lastError: 'Unable to resolve host "photos.example.test": No address associated with hostname',
      });
      window.__onPhotoBackupStatus__();
    });
    await page.waitForSelector(".backup-error-card.backup-error-card--warning");
    const friendlyCard = await page.evaluate(() => {
      const card = document.querySelector(".backup-error-card");
      return {
        text: card ? card.textContent : "",
        detailCount: document.querySelectorAll(".backup-error-detail").length,
        retryBtns: document.querySelectorAll('#photo-backup-panel-slot [data-action="photo-backup-now"]').length,
      };
    });
    assert.ok(friendlyCard.text.includes("网络暂时不稳定"), `Expected friendly Chinese network headline, got: ${friendlyCard.text}`);
    assert.ok(friendlyCard.text.includes("12/50"), `Expected preserved progress 12/50 in error card, got: ${friendlyCard.text}`);
    assert.equal(friendlyCard.detailCount, 0, "Raw technical DNS error detail must stay collapsed by default");
    assert.equal(friendlyCard.retryBtns, 1, "Must show single primary retry button without duplicating header trigger");

    // Expand technical details -> must reveal raw DNS error with zero horizontal overflow
    await page.click('[data-action="photo-toggle-error-detail"]');
    await page.waitForSelector(".backup-error-detail");
    const detailText = await page.textContent(".backup-error-detail-text");
    assert.ok(detailText && detailText.includes("Unable to resolve host"), "Expanded detail must include raw technical diagnostic");
    await assertCleanMobileLayout(page, "Mobile Photos Settings (Friendly Backup Error Expanded)");

    // Dismiss error card -> must hide immediately and restore clean panel
    await page.click('[data-action="photo-dismiss-error"]');
    assert.equal(await page.locator(".backup-error-card").count(), 0, "Dismissing backup error card must hide it immediately");
    await page.evaluate(() => {
      window.__BACKUP_STATE__ = Object.assign({}, window.__BACKUP_STATE__, {
        isRunning: false,
        current: 0,
        total: 0,
        lastStatus: "就绪",
        lastError: "",
      });
      window.__onPhotoBackupStatus__();
    });
    await page.click('[data-action="close-photos-settings"]');
    await page.waitForFunction(() => document.querySelectorAll('[data-modal-id="photos-settings"]').length === 0);

    // Open fullscreen lightbox -> verify focus management + inert background
    await page.click('.photo-tile[data-idx="0"]');
    await page.waitForSelector(".photo-lightbox img.photo-lightbox-media");
    await page.waitForFunction(() => {
      const img = document.querySelector(".photo-lightbox img.photo-lightbox-media");
      return Boolean(img && img.complete && img.naturalWidth > 0);
    });
    const openA11y = await page.evaluate(() => {
      const app = document.getElementById("app");
      const dialog = document.getElementById("photo-lightbox-dialog");
      return {
        bodyLocked: document.body.classList.contains("lightbox-open"),
        appInert: Boolean(app && app.inert),
        focusInDialog: Boolean(dialog && (document.activeElement === dialog || dialog.contains(document.activeElement))),
        noOverflow: document.documentElement.scrollWidth <= window.innerWidth + 1,
      };
    });
    assert.equal(openA11y.bodyLocked, true, "Expected body.lightbox-open scroll lock");
    assert.equal(openA11y.appInert, true, "Expected #app to be inert while lightbox is open");
    assert.equal(openA11y.focusInDialog, true, "Expected focus to move inside lightbox dialog on open");
    assert.equal(openA11y.noOverflow, true, "Horizontal overflow inside mobile lightbox!");

    // Navigate to next item (index 1 = playable VP9 MP4 video)
    await page.click('[data-action="photo-lightbox-next"]');
    await page.waitForSelector("#photo-lightbox-video");
    const vidSrc = await page.getAttribute("#photo-lightbox-video", "src");
    assert.ok((vidSrc || "").includes("/api/family/photos/assets/") && (vidSrc || "").includes("/view?type=video"), `Unexpected video src: ${vidSrc}`);

    // Verify video actually decodes and plays, AND survives Android backup progress broadcasts!
    await page.waitForFunction(() => {
      const v = document.getElementById("photo-lightbox-video");
      return Boolean(v && v.readyState >= 2 && v.videoWidth > 0 && Number.isFinite(v.duration) && v.duration > 0);
    });
    const playbackRes = await page.evaluate(async () => {
      const v = document.getElementById("photo-lightbox-video");
      window.__PLAYING_VIDEO_REF__ = v;
      v.muted = true;
      await v.play();
      const startDeadline = Date.now() + 1500;
      while (v.currentTime < 0.05 && Date.now() < startDeadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
      const timeBefore = v.currentTime;

      // Simulate two per-item backup progress updates from PhotoBackupWorker
      window.__BACKUP_STATE__ = Object.assign({}, window.__BACKUP_STATE__, {
        isRunning: true,
        current: 2,
        total: 10,
        lastStatus: "正在上传 2/10",
      });
      window.__onPhotoBackupStatus__();
      await new Promise((r) => setTimeout(r, 100));
      window.__BACKUP_STATE__ = Object.assign({}, window.__BACKUP_STATE__, {
        isRunning: true,
        current: 3,
        total: 10,
        lastStatus: "正在上传 3/10",
      });
      window.__onPhotoBackupStatus__();
      await new Promise((r) => setTimeout(r, 100));

      const afterEl = document.getElementById("photo-lightbox-video");
      const hasSettingsDot = Boolean(document.querySelector(".photos-settings-btn .settings-dot"));
      return {
        sameElement: afterEl === window.__PLAYING_VIDEO_REF__,
        paused: v.paused,
        timeBefore,
        timeAfter: v.currentTime,
        videoWidth: v.videoWidth,
        duration: v.duration,
        hasSettingsDot,
      };
    });
    assert.equal(playbackRes.sameElement, true, "Active <video> was replaced during backup progress update!");
    assert.equal(playbackRes.paused, false, "Video playback paused/reset during backup progress update!");
    assert.ok(playbackRes.timeBefore >= 0.05 && playbackRes.timeAfter > playbackRes.timeBefore, `Video currentTime did not advance across backup update (${playbackRes.timeBefore} -> ${playbackRes.timeAfter})`);
    assert.equal(playbackRes.hasSettingsDot, true, "Photos ⚙ settings button must show background backup activity dot without re-rendering video");

    // Verify Tab focus trap stays strictly inside lightbox dialog
    for (let i = 0; i < 8; i++) {
      await page.keyboard.press("Tab");
      const stillInside = await page.evaluate(() => {
        const dialog = document.getElementById("photo-lightbox-dialog");
        return Boolean(dialog && dialog.contains(document.activeElement));
      });
      assert.equal(stillInside, true, `Tab key #${i + 1} escaped lightbox focus trap!`);
    }

    // Focus video element and verify ArrowRight does NOT hijack media controls to switch slides
    await page.focus("#photo-lightbox-video");
    await page.keyboard.press("ArrowRight");
    assert.equal(
      await page.evaluate(() => document.getElementById("photo-lightbox-video") === window.__PLAYING_VIDEO_REF__),
      true,
      "ArrowRight while <video> is focused must NOT hijack gallery navigation!"
    );

    // Touch-enabled swipe assertions:
    // 1. Swiping directly on <video> (simulating video scrubber/controls interaction) MUST NOT switch slides!
    const cdp = await bctx.newCDPSession(page);
    const vidBox = await page.locator("#photo-lightbox-video").boundingBox();
    assert.ok(vidBox && vidBox.width > 40 && vidBox.height > 40, "Expected visible video bounding box in lightbox");
    await dispatchTouchSwipe(
      cdp,
      vidBox.x + vidBox.width * 0.8,
      vidBox.y + vidBox.height * 0.5,
      vidBox.x + vidBox.width * 0.15,
      vidBox.y + vidBox.height * 0.5
    );
    assert.equal(
      await page.textContent("#photo-lightbox-counter"),
      "2 / 9",
      "Horizontal touch swipe on <video> controls must NOT switch lightbox slides!"
    );
    assert.equal(
      await page.evaluate(() => document.getElementById("photo-lightbox-video") === window.__PLAYING_VIDEO_REF__),
      true,
      "Touch gesture on <video> must keep the same video element mounted!"
    );

    // 2. Navigate to index 0 (photo) via button, then touch-swipe LEFT on photo stage -> advances to index 1 (video)!
    await page.click('[data-action="photo-lightbox-prev"]');
    await page.waitForSelector(".photo-lightbox img.photo-lightbox-media");
    assert.equal(await page.locator("#photo-lightbox-video").count(), 0, "Previous video element must be unmounted on switch");

    const stageBox = await page.locator("#photo-lightbox-stage").boundingBox();
    assert.ok(stageBox && stageBox.width > 200, "Expected visible lightbox stage");
    await dispatchTouchSwipe(
      cdp,
      stageBox.x + stageBox.width * 0.82,
      stageBox.y + stageBox.height * 0.5,
      stageBox.x + stageBox.width * 0.18,
      stageBox.y + stageBox.height * 0.5
    );
    await page.waitForSelector("#photo-lightbox-video");
    assert.equal(await page.textContent("#photo-lightbox-counter"), "2 / 9", "Touch swipe left on image must advance to next slide");

    // 3. Touch-swipe RIGHT on lightbox stage outside <video> -> returns to index 0 (photo)!
    const stageTopY = stageBox.y + 18;
    await dispatchTouchSwipe(
      cdp,
      stageBox.x + stageBox.width * 0.18,
      stageTopY,
      stageBox.x + stageBox.width * 0.82,
      stageTopY
    );
    await page.waitForSelector(".photo-lightbox img.photo-lightbox-media");
    assert.equal(await page.textContent("#photo-lightbox-counter"), "1 / 9", "Touch swipe right on stage must return to previous slide");
    assert.equal(await page.locator("#photo-lightbox-video").count(), 0, "Video must be torn down after swipe-right");

    // Close lightbox via Escape -> verify inert removed & focus restored to tile
    await page.keyboard.press("Escape");
    assert.equal(await page.locator(".photo-lightbox").count(), 0, "Lightbox failed to close on Escape");
    const closeA11y = await page.evaluate(() => {
      const app = document.getElementById("app");
      return {
        bodyLocked: document.body.classList.contains("lightbox-open"),
        appInert: Boolean(app && app.inert),
        activeClass: document.activeElement ? document.activeElement.className : "",
      };
    });
    assert.equal(closeA11y.bodyLocked, false, "Expected body.lightbox-open removed on close");
    assert.equal(closeA11y.appInert, false, "Expected #app.inert removed on close");
    assert.ok(closeA11y.activeClass.includes("photo-tile"), `Expected focus restored to .photo-tile on close, got: ${closeA11y.activeClass}`);

    // Mandatory pagination test: first attempt fails -> auto-pagination pauses (no retry loop) -> manual retry incrementally appends 2026年9月 without wiping DOM!
    await page.evaluate(() => {
      window.__FIRST_PHOTO_TILE_REF__ = document.querySelector('.photo-tile[data-idx="0"]');
    });
    await page.locator("#photo-load-sentinel").scrollIntoViewIfNeeded();
    await page
      .waitForSelector(".photo-load-more-error", { timeout: 2500 })
      .catch(async () => {
        if (bucket202609Attempts === 0) {
          await page.click('[data-action="photos-load-more"]');
        }
      });
    await page.waitForSelector(".photo-load-more-error");
    await page.waitForTimeout(350);
    assert.equal(bucket202609Attempts, 1, `Auto-pagination MUST pause after failure instead of retrying continuously (attempts=${bucket202609Attempts})`);

    expectSimulated502 = false;
    await page.click('[data-action="photos-load-more"]');
    await page.waitForFunction(() => {
      const titles = Array.from(document.querySelectorAll(".photo-month-title")).map((el) => el.textContent.trim());
      return titles.includes("2026年9月") && document.querySelectorAll(".photo-tile").length === 10;
    });
    const preservedDomNode = await page.evaluate(
      () => document.querySelector('.photo-tile[data-idx="0"]') === window.__FIRST_PHOTO_TILE_REF__
    );
    assert.equal(preservedDomNode, true, "Load-more MUST incrementally append DOM nodes without wiping existing photo tiles!");
    assert.equal(await page.locator('[data-action="photos-load-more"]').count(), 0, "Load-more button should disappear once all buckets are loaded");
    console.log("  [PASS] Mobile Photos 3-col geometry, playable video surviving backup updates, a11y focus trap, and incremental pause/retry pagination verified");

    // [Block 3] Active tab persists across page.reload() for Photos tab
    assert.equal(await page.evaluate(() => window.location.hash), "#tab=photos", "Photos tab must sync URL hash to #tab=photos");
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForSelector(".photos-topbar");
    await page.waitForSelector(".photo-month-grid .photo-tile");
    assert.equal(
      await page.locator('.bnav-btn[data-action="nav-photos"].active').count(),
      1,
      "Cloud Photos tab must remain active after page.reload()!"
    );

    // Phase 1 & 2 Native Cloud Photos E2E: Long-press multi-select -> Explore (AI Search, People, Places, Memories) -> Albums (Immich v3!) -> Shared (Partner + Links) -> Trash
    // Long-press (>420ms) on a photo tile must enter multi-select mode and select it without opening Lightbox!
    await page.evaluate(() => {
      const t = document.querySelector('.photo-tile[data-idx="0"]');
      if (t) t.scrollIntoView({ block: "center" });
    });
    const tile0Box = await page.locator('.photo-tile[data-idx="0"]').boundingBox();
    await page.mouse.move(tile0Box.x + tile0Box.width / 2, tile0Box.y + tile0Box.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(480);
    await page.mouse.up();
    await page.waitForSelector(".photo-select-bar");
    assert.equal(await page.locator(".photo-lightbox").count(), 0, "Long-press on photo tile must enter multi-select instead of opening Lightbox");
    assert.ok((await page.textContent(".photo-select-bar")).includes("已选 1 项"), "Long-press must auto-select the held photo");
    // Open Album Picker for this single photo (which is already in 三亚旅行) -> must visibly mark 已在此相册 + 移出!
    await page.click('.photo-select-bar [data-action="photo-batch-album"]');
    await page.waitForSelector(".photo-picker-row.is-in-album");
    assert.ok((await page.textContent(".photo-picker-row.is-in-album")).includes("已在此相册"), "Album picker must clearly indicate albums already containing the photo");
    await page.click('[data-action="close-photo-album-picker"]');
    await page.click('.photo-select-bar [data-action="photo-toggle-select"]');

    await page.click('.photos-subnav-btn[data-sub="explore"]');
    await page.waitForSelector(".photo-ai-search-bar");
    await page.waitForSelector(".photo-person-card");
    await page.waitForSelector(".photo-place-card");
    // Naming a person must open our styled in-app .fh-dialog-card (with circular avatar), never Android WebView window.prompt!
    await page.click(".photo-person-name-btn");
    await page.waitForSelector(".fh-dialog-card .fh-dialog-avatar");
    await page.fill("#fh-dialog-input", "示例主角");
    await page.click("#fh-dialog-ok");
    await page.waitForFunction(() => document.querySelectorAll(".fh-dialog-card").length === 0);
    await page.fill("#photo-ai-search-input", "猫");
    await page.click('[data-action="photo-search-submit"]');
    await page.waitForSelector('.photo-month-grid .photo-tile[data-source="explore"]');
    assert.equal(await page.locator('[data-action="photo-explore-all-to-album"]').count(), 1, "Explore results must offer one-tap 一键加入相册");
    await page.click('[data-action="photo-explore-back"]');
    // Date-range trip organizer: pick Oct 1 ~ Oct 10 -> filter -> one-tap 一键加入相册 button appears
    await page.fill("#photo-date-from", "2026-10-01");
    await page.fill("#photo-date-to", "2026-10-10");
    await page.click('[data-action="photo-search-date"]');
    await page.waitForSelector('.photo-month-grid .photo-tile[data-source="explore"]');
    await page.click('[data-action="photo-explore-back"]');
    // Duplicate Photo Cleanup card in Explore -> open side-by-side comparison -> reload preserves duplicates view -> back
    await page.waitForSelector(".photo-dup-summary-card");
    await page.click('[data-action="photo-dup-open"]');
    await page.waitForSelector(".photo-dup-card");
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForSelector(".photo-dup-card");
    await page.click('[data-action="photo-dup-keep-all"]');
    await page.click('[data-action="photo-dup-back"]');

    await page.click('.photos-subnav-btn[data-sub="albums"]');
    await page.waitForSelector(".photo-album-card");
    assert.ok((await page.textContent(".photo-albums-grid")).includes("三亚旅行"), "Albums grid must render mock album");
    assert.equal(await page.locator(".photo-album-shared-pill").count(), 0, "Owned unshared Immich v3 album must NOT show 家人共享 badge");
    await page.click(".photo-album-card");
    await page.waitForSelector(".photo-album-detail-head");
    await page.waitForSelector('.photo-month-grid .photo-tile[data-source="album"]');
    assert.equal(await page.locator('[data-action="photo-open-album-members"]').count(), 1, "Owned Immich v3 album detail must show 成员 button");
    assert.equal(await page.locator('[data-action="photo-open-smart-rule"]').count(), 1, "Owned album detail must show 智能规则 button");
    // Reload inside Album Detail -> MUST remain on exact same Album Detail page!
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForSelector(".photo-album-detail-head");
    assert.ok((await page.textContent(".photo-album-detail-title")).includes("三亚旅行"), "Reload inside album detail must preserve exact album page!");
    await clickMenuItem(page, '.photo-album-detail-head [data-action="photo-open-smart-rule"]');
    await page.waitForSelector("#edit-rule-on");
    await page.waitForSelector("#edit-rule-autoadd");
    assert.equal(
      await page.isChecked("#edit-rule-autoadd"),
      true,
      "Unconfigured album Smart Rule modal must default '后台自动加入匹配的新照片' switch to ON"
    );
    await maybeSaveGuardScreenshot(page, "smart-rule-modal-390.png");
    await assertCleanMobileLayout(page, "Mobile Smart Rule Modal (Default ON)");
    // Explicitly disable autoAdd, save, reload, and verify OFF state is preserved (never overwritten back to ON)
    await page.locator("label.toggle-row:has(#edit-rule-autoadd)").click();
    assert.equal(await page.isChecked("#edit-rule-autoadd"), false, "Toggling smart rule switch must uncheck #edit-rule-autoadd");
    await page.click('[data-action="photo-save-smart-rule"]');
    await page.waitForSelector("#edit-rule-autoadd", { state: "detached" });
    await page.reload({ waitUntil: "networkidle" });
    await clickMenuItem(page, '.photo-album-detail-head [data-action="photo-open-smart-rule"]');
    await page.waitForSelector("#edit-rule-autoadd");
    assert.equal(
      await page.isChecked("#edit-rule-autoadd"),
      false,
      "Explicitly disabled autoAdd=false must stay OFF after save + reload"
    );
    await page.click('[data-action="close-photo-smart-rule"]');
    // Negative regression: if GET smart-rule fails (HTTP 500), modal MUST show error + retry and MUST NOT expose save form with default autoAdd=true!
    let failSmartRuleGetOnce = true;
    const smartRuleFailHandler = async (route) => {
      if (route.request().method() === "GET" && failSmartRuleGetOnce) {
        failSmartRuleGetOnce = false;
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ message: "模拟规则读取失败" }),
        });
        return;
      }
      await route.continue();
    };
    await page.route("**/api/family/photos/albums/*/smart-rule", smartRuleFailHandler);
    const errCountBeforeSmartRule500 = errors.length;
    try {
      await clickMenuItem(page, '.photo-album-detail-head [data-action="photo-open-smart-rule"]');
      await page.waitForSelector('.modal-card [data-action="photo-open-smart-rule"]');
      assert.equal(await page.locator("#edit-rule-autoadd").count(), 0, "GET smart-rule failure must NOT render default-ON switch form");
      assert.equal(await page.locator('[data-action="photo-save-smart-rule"]').count(), 0, "GET smart-rule failure must NOT allow saving over persisted rule");
      assert.ok((await page.textContent(".modal-card")).includes("模拟规则读取失败"), "GET smart-rule failure must display explicit error state");
      await page.click('.modal-card [data-action="photo-open-smart-rule"]');
      await page.waitForSelector("#edit-rule-autoadd");
      assert.equal(
        await page.isChecked("#edit-rule-autoadd"),
        false,
        "Retrying GET smart-rule after failure must restore persisted autoAdd=false without overwriting"
      );
    } finally {
      await page.unroute("**/api/family/photos/albums/*/smart-rule", smartRuleFailHandler);
      const addedDuring500 = errors.slice(errCountBeforeSmartRule500);
      const unexpected500Errors = addedDuring500.filter((e) => !e.includes("status of 500"));
      assert.deepEqual(unexpected500Errors, [], `Unexpected errors during GET smart-rule 500 test: ${unexpected500Errors.join("; ")}`);
      errors.splice(errCountBeforeSmartRule500);
    }
    // Re-enable autoAdd, save, reload, and verify ON state is persisted
    await page.locator("label.toggle-row:has(#edit-rule-autoadd)").click();
    assert.equal(await page.isChecked("#edit-rule-autoadd"), true);
    await page.click('[data-action="photo-save-smart-rule"]');
    await page.waitForSelector("#edit-rule-autoadd", { state: "detached" });
    await page.reload({ waitUntil: "networkidle" });
    await clickMenuItem(page, '.photo-album-detail-head [data-action="photo-open-smart-rule"]');
    await page.waitForSelector("#edit-rule-autoadd");
    assert.equal(
      await page.isChecked("#edit-rule-autoadd"),
      true,
      "Re-enabled autoAdd=true must stay ON after save + reload"
    );
    await page.click('[data-action="close-photo-smart-rule"]');
    await page.click('[data-action="photo-album-back"]');

    await page.click('.photos-subnav-btn[data-sub="shared"]');
    await page.waitForSelector(".photo-partner-card");
    await page.waitForSelector(".photo-link-row");
    assert.ok((await page.textContent(".photo-links-list")).includes("三亚旅行公开链接"), "Shared tab must render public shared links");

    await page.click('.photos-subnav-btn[data-sub="trash"]');
    await page.waitForSelector(".photo-subtoolbar");
    await page.click('.photos-subnav-btn[data-sub="timeline"]');
    // Back-to-Top button appears when scrolled down >560px and smart sticky bar auto-hides on scroll-down & reveals on scroll-up
    await page.evaluate(() => {
      document.body.style.minHeight = "2200px";
      window.scrollTo(0, 680);
    });
    await page.waitForSelector("#fh-scroll-top-btn.visible");
    await page.evaluate(() => window.scrollTo(0, 620));
    await page.waitForFunction(() => !document.body.classList.contains("smart-bar-hidden"));
    await page.click("#fh-scroll-top-btn");
    await page.waitForFunction(() => (window.scrollY || 0) < 5);
    await page.evaluate(() => {
      document.body.style.minHeight = "";
    });
    await assertCleanMobileLayout(page, "Mobile Photos Phase 1 & 2 Suite");
    console.log("  [PASS] Phase 1 & 2 Native Cloud Photos (multi-select, AI search/people/places/memories, Immich v3 albums, partner sharing, links, trash) verified on 390x844 mobile");

    // Switch to Mine tab via topbar avatar tap -> clean Profile Card with top-right ⚙️ 设置 button (settings never buried below infinite file list!)
    await page.click('.topbar .user-chip[data-action="nav-mine"]');
    await page.waitForSelector(".mine-topbar .unified-seg-bar");
    await page.waitForSelector(".account-profile-card");
    await page.waitForSelector(".app-update-card");
    assert.equal(await page.locator('.mine-topbar [data-action="open-settings"]').count(), 1, "Mine top control bar must expose unified right-side ⚙ settings button");
    assert.equal(await page.locator("main .notif-settings-card").count(), 0, "Settings cards must live in Settings sheet, not buried below file list in Mine");
    const badgesSingleLine = await page.evaluate(() =>
      Array.from(document.querySelectorAll(".badge")).every((b) => Math.round(b.getBoundingClientRect().height) <= 30)
    );
    assert.ok(badgesSingleLine, "No .badge pill should ever wrap onto 2 lines on 390x844 mobile");
    const profileText = await page.textContent(".account-profile-card");
    assert.ok(profileText.includes("owner@example.com"), `Account card missing logged-in email: ${profileText}`);
    assert.equal(await page.locator('main [data-action="open-upload"]').count(), 0, "Mine tab should not have a redundant upload button");
    assert.equal(await page.locator('a[href="/account/shares"]').count(), 0, "Mine tab should not link to ugly legacy /account/shares table");
    assert.equal(await page.locator('[data-action="mine-filter"]').count(), 4, "Mine tab should show all 4 filter pills (all/family/private/public)");
    await page.waitForSelector(".store-card .vis-switch");
    const visSwitchCounts = await page.locator(".store-card .vis-switch").evaluateAll((els) =>
      els.map((el) => el.querySelectorAll('[data-action="set-vis"]').length)
    );
    assert.ok(visSwitchCounts.length >= 4 && visSwitchCounts.every((c) => c === 3), `All Mine cards must have 3-way visibility switch, got: ${visSwitchCounts}`);
    assert.equal(await page.locator('.store-card .card-footer [data-action="share-item"]').count(), 0, "Mine card footer must not have duplicate link+QR buttons");
    const mineFooterAudit = await page.locator(".store-card .mine-actions-row").evaluateAll((rows) =>
      rows.map((r) => ({
        hasPrimaryLabel: r.textContent.includes("预览") || r.textContent.includes("查看"),
        hasShareLabel: r.textContent.includes("分享"),
        hasTrashSvg: Boolean(r.querySelector('[data-action="delete-share"][aria-label="删除"] svg')),
        height: Math.round(r.getBoundingClientRect().height),
      }))
    );
    assert.ok(
      mineFooterAudit.length >= 4 &&
        mineFooterAudit.every((a) => a.hasPrimaryLabel && a.hasShareLabel && a.hasTrashSvg && a.height <= 46),
      `Mine card action row failed design audit: ${JSON.stringify(mineFooterAudit)}`
    );
    await page.waitForSelector(".stage-mini-table");
    assert.ok((await page.textContent(".stage-mini-table")).includes("4200"), "Spreadsheet card thumbnail should render real cell preview");

    // Open Settings sheet from Mine top-right gear button -> enable native notifications & toggle instant/power-saver mode
    await page.click('.mine-topbar [data-action="open-settings"]');
    await page.waitForSelector(".notif-settings-card");
    assert.equal(await page.locator('.modal-card [data-action="signout"]').count(), 1, "Signout button must live inside Settings sheet");
    await page.click('[data-action="notif-toggle-device"]');
    await page.waitForSelector('[data-action="notif-toggle-instant"]');
    const notifCfgCall = await page.evaluate(() =>
      window.__BRIDGE_LOG__.find((x) => x[0] === "configureNotifications" && x[1].enabled === true && x[1].deviceToken)
    );
    assert.ok(notifCfgCall, "Enabling notifications on Android must register token & call configureNotifications");
    await page.click('[data-action="notif-toggle-instant"]');
    const instantOffCall = await page.evaluate(() =>
      window.__BRIDGE_LOG__.find((x) => x[0] === "configureNotifications" && x[1].instantMode === false)
    );
    assert.ok(instantOffCall, "Toggling instantMode off must call configureNotifications({instantMode: false})");
    await page.click('[data-action="close-settings"]');
    await assertCleanMobileLayout(page, "Mobile Mine Tab");

    // [Block 3] Active tab persists across page.reload() for Mine tab
    assert.equal(await page.evaluate(() => window.location.hash), "#tab=mine", "Mine tab must sync URL hash to #tab=mine");
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForSelector(".account-profile-card");
    assert.equal(
      await page.locator('.bnav-btn[data-action="nav-mine"].active').count(),
      1,
      "Mine tab must remain active after page.reload()!"
    );
    console.log("  [PASS] Mobile Mine tab, notifications card & active-tab persistence across reload (Photos + Mine) verified");

    // Switch to Store & test rich file previews + Detail modal clean 2-row owner-bar on Mobile 390x844
    await page.click('[data-action="nav-store"]');
    await page.waitForSelector('.card-title[data-id="preview-pack"]');
    await page.click('.card-title[data-id="preview-pack"]');
    await page.waitForSelector(".detail-stage.rich-preview");
    const detailOrderOk = await page.evaluate(() => {
      const files = document.querySelector(".detail-content .file-list");
      const owner = document.querySelector(".detail-content .owner-bar");
      const row = document.querySelector(".owner-bar .owner-bar-row");
      if (!files || !owner || !row) return false;
      const filesAboveOwner = files.getBoundingClientRect().top < owner.getBoundingClientRect().top;
      return filesAboveOwner && Math.round(row.getBoundingClientRect().height) <= 46;
    });
    assert.ok(detailOrderOk, "Detail modal must place high-frequency file list above owner-bar with clean single-line owner-bar-row!");
    await page.waitForSelector('[data-action="preview-file"][data-file="file-md-1"]');
    await page.click('[data-action="preview-file"][data-file="file-md-1"]');
    await page.waitForSelector(".preview-doc h1");
    assert.ok((await page.textContent(".preview-doc h1")).includes("家庭清单"));
    await page.click('[data-action="preview-file"][data-file="file-xlsx-1"]');
    await page.waitForSelector(".preview-table");
    assert.ok((await page.textContent(".preview-table")).includes("$50"));
    await page.click('[data-action="xlsx-sheet"][data-idx="1"]');
    await page.waitForFunction(() => (document.querySelector(".preview-table")?.textContent || "").includes("已备份"));
    await page.click('[data-action="preview-file"][data-file="file-pdf-1"]');
    await page.waitForSelector("#pdf-preview-canvas");
    await page.waitForFunction(() => {
      const c = document.getElementById("pdf-preview-canvas");
      return c && c.width > 0 && c.height > 0;
    }, { timeout: 10000 });
    await page.click('[data-action="close-detail"]');
    console.log("  [PASS] Mobile rich previews (Markdown, multi-sheet Excel, PDF.js canvas) rendered cleanly");

    assert.deepEqual(errors, [], `JS console/page errors detected on Mobile: ${errors.join("; ")}`);
    await bctx.close();
  }

  // === Scenario 2: Mobile Hardened Android App v2.3.1 (FamilyHubNativeChannel ONLY, no AndroidBridge -> update banner hidden!) ===
  {
    const bctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      userAgent: "Mozilla/5.0 (Linux; Android 14) FamilyHubAndroid/2.3.1",
    });
    await mockAvatars(bctx);
    const urlObj = new URL(ctx.baseUrl);
    await bctx.addCookies([
      { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
    ]);
    await bctx.addInitScript(makeHardenedNativeChannelScript("2.3.1"));
    const page = await bctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
    });
    await page.goto(ctx.baseUrl, { waitUntil: "networkidle" });
    await page.waitForSelector("#store-results .store-card");
    assert.equal(await page.evaluate(() => Boolean(window.AndroidBridge)), false, "Hardened build must not expose window.AndroidBridge");
    assert.equal(await page.locator(".update-banner").count(), 0, "Update banner should NOT show when on v2.3.1 (versionCode 7 >= 4)");

    // Hardened build (no window.AndroidBridge) renders sandbox-isolated Web artifact live preview iframe cleanly below badges
    await page.waitForSelector(".stage-web-thumb.loaded .stage-web-frame .stage-web-iframe", { timeout: 8000 });
    const hardenedWebOverlapOk = await page.evaluate(() => {
      const card = document.querySelector(".card-stage.is-web");
      if (!card) return false;
      const badgeRect = card.querySelector(".stage-badges")?.getBoundingClientRect();
      const frameRect = card.querySelector(".stage-web-frame")?.getBoundingClientRect();
      const iframe = card.querySelector(".stage-web-iframe");
      const sandboxAttr = (iframe && iframe.getAttribute("sandbox")) || "";
      return Boolean(
        badgeRect &&
          frameRect &&
          frameRect.top >= badgeRect.bottom - 2 &&
          sandboxAttr.trim() === "allow-same-origin" &&
          !sandboxAttr.includes("allow-scripts")
      );
    });
    assert.ok(hardenedWebOverlapOk, "Hardened v2.3.1 Web preview frame must start below .stage-badges and sandbox the iframe as allow-same-origin only (never with allow-scripts)");

    // In Mine tab when already up-to-date, personal shares appear cleanly without buried settings; Settings sheet holds Version & Notifications
    await page.click('[data-action="nav-mine"]');
    await page.waitForSelector(".card-grid");
    assert.equal(await page.locator("main .app-update-card").count(), 0, "When app is up-to-date, app-update-card should live inside Settings sheet instead of Mine list");
    await page.click('[data-action="open-settings"]');
    await page.waitForSelector(".modal-card .app-update-card");
    await page.waitForSelector(".modal-card .notif-settings-card");
    assert.equal(
      await page.locator('.modal-card a[href="/api/family/photos/desktop-uploader.zip"]').count(),
      0,
      "Desktop uploader ZIP link must stay hidden on Android WebView"
    );
    await page.click('[data-action="close-settings"]');
    console.log("  [PASS] Hardened FamilyHubNativeChannel (no AndroidBridge), update banner hidden on v2.3.1 & Mine Settings sheet verified");

    // Navigate to Photos tab for clean mobile v2.1.0 grid & lightbox verification (and optional screenshot export)
    await page.click('[data-action="nav-photos"]');
    await page.waitForSelector(".photo-month-grid .photo-tile");
    await page.waitForFunction(() => {
      const imgs = Array.from(document.querySelectorAll(".photo-tile img"));
      return imgs.length >= 6 && imgs.slice(0, 6).every((img) => img.complete && img.naturalWidth > 0);
    });
    await assertCleanMobileLayout(page, "Mobile v2.1.0 Photos Tab");
    if (process.env.PHOTOS_GRID_SCREENSHOT) {
      fs.mkdirSync(path.dirname(process.env.PHOTOS_GRID_SCREENSHOT), { recursive: true });
      await page.screenshot({ path: process.env.PHOTOS_GRID_SCREENSHOT, fullPage: false });
      console.log(`  [INFO] Saved mobile grid screenshot: ${process.env.PHOTOS_GRID_SCREENSHOT}`);
    }

    await page.click('.photo-tile[data-idx="0"]');
    await page.waitForSelector(".photo-lightbox img.photo-lightbox-media");
    await page.waitForFunction(() => {
      const img = document.querySelector(".photo-lightbox img.photo-lightbox-media");
      return Boolean(img && img.complete && img.naturalWidth > 0);
    });
    if (process.env.PHOTOS_LIGHTBOX_SCREENSHOT) {
      fs.mkdirSync(path.dirname(process.env.PHOTOS_LIGHTBOX_SCREENSHOT), { recursive: true });
      await page.screenshot({ path: process.env.PHOTOS_LIGHTBOX_SCREENSHOT, fullPage: false });
      console.log(`  [INFO] Saved mobile lightbox screenshot: ${process.env.PHOTOS_LIGHTBOX_SCREENSHOT}`);
    }
    await page.click('[data-action="photo-lightbox-close"]');
    assert.equal(await page.locator(".photo-lightbox").count(), 0, "Lightbox close button failed");
    assert.deepEqual(errors, [], `JS console/page errors detected on Mobile v2.1.0: ${errors.join("; ")}`);
    await bctx.close();
  }

  // === Scenario 2b: Bound-to-unbound account switch & sign-out native backup isolation + restricted fallback download label ===
  {
    const persistKey = "__ci_android_photo_backup_prefs__";
    const bctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      userAgent: "Mozilla/5.0 (Linux; Android 14) FamilyHubAndroid/2.1",
    });
    await mockAvatars(bctx);
    const urlObj = new URL(ctx.baseUrl);
    await bctx.addCookies([
      { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
    ]);
    await bctx.addInitScript(makeHardenedNativeChannelScript("2.3.1", persistKey));
    const page = await bctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
    });

    // 1. Bound user enables auto-backup -> native prefs hold owner's API key & enabled=true
    await page.goto(ctx.baseUrl, { waitUntil: "networkidle" });
    await page.click('[data-action="nav-photos"]');
    await page.waitForSelector('[data-action="open-photos-settings"]');
    await page.click('[data-action="open-photos-settings"]');
    await page.waitForSelector('[data-action="photo-toggle-enabled"]');
    await page.click('[data-action="photo-toggle-enabled"]');
    const boundNative = await page.evaluate(() => ({
      enabled: window.__BACKUP_STATE__.enabled,
      apiKey: window.__BACKUP_STATE__.apiKey,
      immichEmail: window.__BACKUP_STATE__.immichEmail,
    }));
    assert.equal(boundNative.enabled, true, "Bound user should have native backup enabled");
    assert.equal(boundNative.apiKey, ctx.mockImmich.ownerKey, "Bound user should store owner Immich API key");

    // 2. Direct bound-to-unbound account switch (persisted native prefs still have owner's key + enabled=true!)
    await bctx.clearCookies();
    await bctx.addCookies([
      { name: "access_token", value: ctx.familyCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
    ]);
    await page.goto(ctx.baseUrl, { waitUntil: "networkidle" });
    await page.click('[data-action="nav-photos"]');
    await page.waitForSelector('[data-action="open-photos-settings"]');
    await page.click('[data-action="open-photos-settings"]');
    await page.waitForSelector(".photos-panel");

    const unboundCheck = await page.evaluate(() => {
      const toggle = document.querySelector('[data-action="photo-toggle-enabled"]');
      const nowBtn = document.querySelector('[data-action="photo-backup-now"]');
      return {
        enabled: window.__BACKUP_STATE__.enabled,
        apiKey: window.__BACKUP_STATE__.apiKey,
        immichEmail: window.__BACKUP_STATE__.immichEmail,
        toggleDisabled: Boolean(toggle && toggle.disabled),
        toggleChecked: Boolean(toggle && toggle.checked),
        nowDisabled: Boolean(nowBtn && nowBtn.disabled),
        panelText: document.querySelector(".photos-panel")?.textContent || "",
      };
    });
    assert.equal(unboundCheck.enabled, false, "Unbound account load MUST disable native periodic backup!");
    assert.notEqual(unboundCheck.apiKey, ctx.mockImmich.ownerKey, "Unbound account MUST overwrite previous account's persisted API key!");
    assert.equal(unboundCheck.toggleDisabled, true, "Enable toggle must be disabled for unbound account");
    assert.equal(unboundCheck.toggleChecked, false, "Enable toggle must not be checked for unbound account");
    assert.equal(unboundCheck.nowDisabled, true, "Manual backup button must be disabled for unbound account");
    assert.ok(unboundCheck.panelText.includes("未绑定"), `Expected 未绑定 badge for unbound account, got: ${unboundCheck.panelText}`);

    // Even if toggle/manual action is dispatched programmatically, backup MUST remain disabled and never trigger!
    await page.evaluate(() => {
      const toggle = document.querySelector('[data-action="photo-toggle-enabled"]');
      if (toggle) {
        toggle.disabled = false;
        toggle.checked = true;
        toggle.dispatchEvent(new Event("change", { bubbles: true }));
      }
      const btn = document.querySelector('[data-action="photo-backup-now"]');
      if (btn) {
        btn.disabled = false;
        btn.click();
      }
    });
    const afterAttempt = await page.evaluate(() => ({
      enabled: window.__BACKUP_STATE__.enabled,
      apiKey: window.__BACKUP_STATE__.apiKey,
      triggered: window.__BRIDGE_LOG__.some((x) => x[0] === "triggerPhotoBackupNow"),
    }));
    assert.equal(afterAttempt.enabled, false, "Programmatic toggle must NOT re-enable backup for unbound account");
    assert.notEqual(afterAttempt.apiKey, ctx.mockImmich.ownerKey, "Old owner key must NEVER reappear");
    assert.equal(afterAttempt.triggered, false, "Manual backup trigger must be blocked for unbound account");

    // 3. Switch to restricted user (lacks asset.download) -> verify explicitly labeled preview/playback lightbox download links & sign-out revocation!
    await bctx.clearCookies();
    await bctx.addCookies([
      { name: "access_token", value: ctx.restrictedCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
    ]);
    await page.goto(ctx.baseUrl, { waitUntil: "networkidle" });
    await page.click('[data-action="nav-photos"]');
    await page.waitForSelector(".photo-month-grid .photo-tile");

    // Open image lightbox -> verify stable variant=preview URL and explicit label
    await page.click('.photo-tile[data-idx="0"]');
    await page.waitForSelector("#photo-lightbox-dl-foot");
    const imgDl = await page.evaluate(() => ({
      href: document.getElementById("photo-lightbox-dl-foot")?.getAttribute("href") || "",
      text: document.getElementById("photo-lightbox-dl-foot")?.textContent?.trim() || "",
    }));
    assert.ok(imgDl.href.includes("variant=preview"), `Restricted image lightbox must link to variant=preview, got: ${imgDl.href}`);
    assert.ok(imgDl.text.includes("下载预览图"), `Restricted image lightbox must label preview download, got: ${imgDl.text}`);

    // Next slide (video) -> verify stable variant=playback URL and explicit label
    await page.click('[data-action="photo-lightbox-next"]');
    await page.waitForSelector("#photo-lightbox-video");
    const vidDl = await page.evaluate(() => ({
      href: document.getElementById("photo-lightbox-dl-foot")?.getAttribute("href") || "",
      text: document.getElementById("photo-lightbox-dl-foot")?.textContent?.trim() || "",
    }));
    assert.ok(vidDl.href.includes("variant=playback"), `Restricted video lightbox must link to variant=playback, got: ${vidDl.href}`);
    assert.ok(vidDl.text.includes("下载播放版"), `Restricted video lightbox must label playback download, got: ${vidDl.text}`);
    await page.click('[data-action="photo-lightbox-close"]');

    // Enable backup on restricted user, then click sign-out -> MUST revoke native backup BEFORE /api/auth/signOut!
    await page.click('[data-action="open-photos-settings"]');
    await page.waitForSelector('[data-action="photo-toggle-enabled"]');
    await page.click('[data-action="photo-toggle-enabled"]');
    assert.equal(await page.evaluate(() => window.__BACKUP_STATE__.enabled), true);
    await page.click('[data-action="close-photos-settings"]');

    let revokedBeforeSignOut = false;
    let resolveSignOutDone;
    const signOutDone = new Promise((r) => { resolveSignOutDone = r; });
    await page.route("**/api/auth/token", async (route) => {
      await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
    });
    await page.route("**/api/auth/signOut", async (route) => {
      const snap = await page.evaluate(() => ({
        enabled: window.__BACKUP_STATE__.enabled,
        apiKey: window.__BACKUP_STATE__.apiKey,
      }));
      revokedBeforeSignOut = snap.enabled === false && snap.apiKey !== ctx.mockImmich.restrictedKey;
      await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
      resolveSignOutDone();
    });
    await page.click('[data-action="nav-mine"]');
    await page.click('[data-action="open-settings"]');
    await page.waitForSelector('[data-action="signout"]');
    await page.click('[data-action="signout"]');
    await page.waitForSelector('[data-action="confirm-dialog-ok"]');
    await Promise.all([
      signOutDone,
      page.waitForEvent("load"),
      page.click('[data-action="confirm-dialog-ok"]'),
    ]);
    await page.waitForLoadState("networkidle");
    assert.equal(revokedBeforeSignOut, true, "handleSignOut MUST disable native backup & overwrite API key BEFORE /api/auth/signOut!");
    const postLogoutNative = await page.evaluate(() => ({
      enabled: window.__BACKUP_STATE__.enabled,
      apiKey: window.__BACKUP_STATE__.apiKey,
    }));
    assert.equal(postLogoutNative.enabled, false, "Native backup must stay disabled after sign-out reload");
    assert.notEqual(postLogoutNative.apiKey, ctx.mockImmich.restrictedKey, "Restricted user's API key must remain overwritten after sign-out reload");
    assert.deepEqual(errors, [], `JS console/page errors detected in account-switch scenario: ${errors.join("; ")}`);
    console.log("  [PASS] [R2-Blocker2+Major4] Bound-to-unbound native backup isolation, sign-out revocation & labeled preview/playback lightbox links verified");
    await bctx.close();
  }

  // === Scenario 3: Desktop Web (1280x800, no AndroidBridge) ===
  {
    const bctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await mockAvatars(bctx);
    const urlObj = new URL(ctx.baseUrl);
    await bctx.addCookies([
      { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
    ]);
    const page = await bctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
    });
    await page.goto(ctx.baseUrl, { waitUntil: "networkidle" });
    await page.waitForSelector("#store-search");

    // [M11+] Default brand icon uses 0-request inlined WebP data URI (custom icons use content-hashed immutable URL)
    const brandSrc = await page.getAttribute(".brand-mark-img", "src");
    assert.ok(
      (brandSrc || "").startsWith("data:image/webp;base64,"),
      `Expected zero-request inline WebP data URI for default brand icon, got: ${(brandSrc || "").slice(0, 64)}`
    );

    // [M12] Chinese IME composition in #store-search never rebuilds <input> or steals focus
    const imeResult = await page.evaluate(() => {
      const input = document.getElementById("store-search");
      input.focus();
      const initialCount = document.querySelectorAll("#store-results .store-card").length;

      // Start Chinese IME composition (typing "shili")
      input.dispatchEvent(new CompositionEvent("compositionstart", { data: "" }));
      input.value = "shili";
      input.dispatchEvent(new InputEvent("input", { data: "shili", isComposing: true, bubbles: true }));

      const sameDuringCompose = document.getElementById("store-search") === input;
      const focusedDuringCompose = document.activeElement === input;
      const countDuringCompose = document.querySelectorAll("#store-results .store-card").length;

      // Commit Chinese candidate "示例"
      input.value = "示例";
      input.dispatchEvent(new CompositionEvent("compositionend", { data: "示例" }));
      input.dispatchEvent(new InputEvent("input", { data: "示例", isComposing: false, bubbles: true }));

      const sameAfterCommit = document.getElementById("store-search") === input;
      const focusedAfterCommit = document.activeElement === input;
      const cardsAfterCommit = Array.from(document.querySelectorAll("#store-results .card-title")).map((el) =>
        el.textContent.trim()
      );

      // Clear search via normal input -> still never rebuilds <input>
      input.value = "";
      input.dispatchEvent(new InputEvent("input", { data: "", isComposing: false, bubbles: true }));
      const sameAfterClear = document.getElementById("store-search") === input;
      const countAfterClear = document.querySelectorAll("#store-results .store-card").length;

      return {
        initialCount,
        sameDuringCompose,
        focusedDuringCompose,
        countDuringCompose,
        sameAfterCommit,
        focusedAfterCommit,
        cardsAfterCommit,
        sameAfterClear,
        countAfterClear,
      };
    });
    assert.equal(imeResult.initialCount, 4, "Expected 4 initial store cards (3 shares + 1 family web artifact)");
    assert.equal(imeResult.sameDuringCompose, true, "Search <input> was rebuilt during IME composition!");
    assert.equal(imeResult.focusedDuringCompose, true, "Search <input> lost focus during IME composition!");
    assert.equal(imeResult.countDuringCompose, 4, "Store results should not prematurely filter during IME composition");
    assert.equal(imeResult.sameAfterCommit, true, "Search <input> was rebuilt after IME commit!");
    assert.equal(imeResult.focusedAfterCommit, true, "Search <input> lost focus after IME commit!");
    assert.deepEqual(imeResult.cardsAfterCommit, ["示例宠物包"], `Expected filtered card 示例宠物包, got: ${JSON.stringify(imeResult.cardsAfterCommit)}`);
    assert.equal(imeResult.sameAfterClear, true, "Search <input> was rebuilt on normal input clear!");
    assert.equal(imeResult.countAfterClear, 4, "Expected 4 store cards restored after clearing search");
    console.log("  [PASS] [M11+M12] Dynamic brand icon version & Chinese IME search input stability verified");

    // Web App category filter shows hosted artifact with direct /a/<slug>/ link
    await page.click('[data-action="category"][data-val="web"]');
    const webCards = await page.evaluate(() =>
      Array.from(document.querySelectorAll("#store-results .store-card")).map((c) => ({
        title: c.querySelector(".card-title")?.textContent?.trim(),
        href: c.querySelector('a[href^="/a/"]')?.getAttribute("href"),
      }))
    );
    assert.deepEqual(webCards, [{ title: "三亚旅行手册", href: "/a/sanya-guide/" }]);
    console.log("  [PASS] Web App (网页应用) category filter & direct /a/<slug>/ link verified");

    await page.waitForSelector('.nav-tab[data-tab="photos"]');
    await page.click('.nav-tab[data-tab="photos"]');
    await page.waitForSelector(".photos-topbar");
    assert.equal(await page.locator(".photos-hero-card").count(), 0, "Desktop Photos first screen must NOT render bulky hero card");
    assert.equal(await page.locator(".photos-panel").count(), 0, "Desktop Photos first screen must NOT render bulky backup panel");
    await page.click('[data-action="open-photos-settings"]');
    await page.waitForSelector('.modal-card[data-modal-id="photos-settings"] .photos-panel');
    assert.equal(
      await page.locator('.modal-card[data-modal-id="photos-settings"] a[href="/api/family/photos/desktop-uploader.zip"]').count(),
      1,
      "Desktop Web Photos ⚙ settings modal must expose zero-config desktop uploader ZIP link"
    );
    await page.click('[data-action="close-photos-settings"]');
    await page.waitForFunction(() => document.querySelectorAll('[data-modal-id="photos-settings"]').length === 0);
    await page.waitForSelector(".photo-month-grid .photo-tile");
    await page.waitForFunction(() => {
      const imgs = Array.from(document.querySelectorAll(".photo-tile img"));
      return imgs.length >= 6 && imgs.slice(0, 6).every((img) => img.complete && img.naturalWidth > 0);
    });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
    assert.ok(overflow, "Desktop Photos tab has horizontal overflow!");

    // Desktop lightbox keyboard navigation (ArrowRight -> video, ArrowLeft -> image, Escape -> close)
    await page.click('.photo-tile[data-idx="0"]');
    await page.waitForSelector(".photo-lightbox img.photo-lightbox-media");
    await page.keyboard.press("ArrowRight");
    await page.waitForSelector("#photo-lightbox-video");
    await page.keyboard.press("ArrowLeft");
    await page.waitForSelector(".photo-lightbox img.photo-lightbox-media");
    await page.keyboard.press("Escape");
    assert.equal(await page.locator(".photo-lightbox").count(), 0, "Desktop lightbox failed to close on Escape");

    assert.deepEqual(errors, [], `JS errors on Desktop: ${errors.join("; ")}`);
    console.log("  [PASS] Desktop Web topbar navigation, Photos gallery & keyboard lightbox verified (0 errors)");
    await bctx.close();
  }

  // === Scenario 4: [R3-Minor1] Empty first filtered page with hasMore=true still keeps Load More button ===
  {
    const bctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await mockAvatars(bctx);
    const urlObj = new URL(ctx.baseUrl);
    await bctx.addCookies([
      { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
    ]);
    const page = await bctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
    });

    // Simulate page 1 returning 0 visible items after filtering, while nextBucket still exists
    let firstTimelineHit = true;
    await page.route("**/api/family/photos/timeline", async (route) => {
      if (firstTimelineHit && !route.request().url().includes("bucket=")) {
        firstTimelineHit = false;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            connected: true,
            immichEmail: "owner-photos@example.com",
            canDownloadOriginal: true,
            totalCount: 10,
            buckets: [
              { timeBucket: "2026-12-01", count: 4 },
              { timeBucket: "2026-11-01", count: 3 },
              { timeBucket: "2026-10-01", count: 2 },
              { timeBucket: "2026-09-01", count: 1 },
            ],
            loadedBuckets: ["2026-12-01"],
            nextBucket: "2026-11-01",
            nextOffset: 0,
            hasMore: true,
            truncated: false,
            items: [],
          }),
        });
        return;
      }
      await route.continue();
    });

    // Pause automatic IntersectionObserver trigger briefly by delaying bucket=2026-11-01 until clicked or checking button presence
    let releaseSecondPage;
    const secondPageGate = new Promise((resolve) => { releaseSecondPage = resolve; });
    await page.route("**/api/family/photos/timeline?bucket=2026-11-01*", async (route) => {
      await secondPageGate;
      await route.continue();
    });

    await page.goto(ctx.baseUrl, { waitUntil: "networkidle" });
    await page.click('[data-action="nav-photos"]');
    await page.waitForSelector("#photo-load-sentinel");
    assert.equal(
      await page.locator('[data-action="photos-load-more"]').count(),
      1,
      "Load-more button MUST remain visible when first page yields 0 visible items but nextBucket exists!"
    );
    releaseSecondPage();
    await page.waitForSelector(".photo-month-grid .photo-tile");
    assert.ok((await page.locator(".photo-tile").count()) >= 3, "Expected subsequent bucket items to load cleanly");
    assert.deepEqual(errors, [], `JS errors in empty-first-page scenario: ${errors.join("; ")}`);
    console.log("  [PASS] [R3-Minor1] Empty first filtered page with hasMore keeps Load More button and loads subsequent buckets");
    await bctx.close();
  }

  // === Scenario 5: [R2-M5] sessionStorage fallback overrides stale URL hash/query on reload when replaceState fails ===
  {
    const bctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await mockAvatars(bctx);
    const urlObj = new URL(ctx.baseUrl);
    await bctx.addCookies([
      { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
    ]);
    await bctx.addInitScript(`
      window.history.replaceState = function () {
        throw new DOMException("replaceState blocked", "SecurityError");
      };
    `);
    const page = await bctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
    });

    // 5a: Valid stale hash (#tab=store) -> switch to photos -> reload MUST restore photos!
    await page.goto(`${ctx.baseUrl}/#tab=store`, { waitUntil: "networkidle" });
    await page.click('[data-action="nav-photos"]');
    await page.waitForSelector(".photos-topbar");
    assert.equal(await page.evaluate(() => window.location.hash), "#tab=store", "Stale hash remains when replaceState throws");
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForSelector(".photos-topbar");
    assert.equal(
      await page.evaluate(() => document.querySelector('[data-action="nav-photos"]')?.classList.contains("active")),
      true,
      "Reload with unchanged stale hash MUST restore photos via sessionStorage fallback"
    );

    // Explicit navigation to a DIFFERENT URL (#tab=mine) MUST override the stored fallback!
    await page.goto(`${ctx.baseUrl}/#tab=mine`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-action="nav-mine"].active');

    // 5b: Valid legacy query (?tab=mine) -> switch to photos -> reload MUST restore photos!
    await page.goto(`${ctx.baseUrl}/?tab=mine`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-action="nav-mine"].active');
    await page.click('[data-action="nav-photos"]');
    await page.waitForSelector(".photos-topbar");
    assert.equal(await page.evaluate(() => window.location.search), "?tab=mine", "Stale legacy query remains when replaceState throws");
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForSelector(".photos-topbar");
    assert.equal(
      await page.evaluate(() => document.querySelector('[data-action="nav-photos"]')?.classList.contains("active")),
      true,
      "Reload with unchanged stale legacy query MUST restore photos via sessionStorage fallback"
    );

    assert.deepEqual(errors, [], `JS errors in replaceState fallback scenario: ${errors.join("; ")}`);
    console.log("  [PASS] [R2-M5] sessionStorage fallback overrides stale hash & legacy query on reload when replaceState fails");
    await bctx.close();
  }

  // === Scenario 6: [R2-B3] Android sign-out distinguishes confirmed revocation from missing/failing secure channel ===
  {
    // 6a: Android UA with NO secure channel (WEB_MESSAGE_LISTENER unsupported, bridge disabled)
    const bctxNoBridge = await browser.newContext({
      viewport: { width: 390, height: 844 },
      userAgent: "Mozilla/5.0 (Linux; Android 10) AppleWebKit/537.36 FamilyHubAndroid/2.3.1",
    });
    await mockAvatars(bctxNoBridge);
    const urlObj = new URL(ctx.baseUrl);
    await bctxNoBridge.addCookies([
      { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
    ]);
    const pageNoBridge = await bctxNoBridge.newPage();
    let signOutHitsNoBridge = 0;
    await pageNoBridge.route("**/api/auth/signOut", async (route) => {
      signOutHitsNoBridge++;
      await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
    });
    await pageNoBridge.goto(`${ctx.baseUrl}/#tab=mine`, { waitUntil: "networkidle" });
    await pageNoBridge.click('[data-action="open-settings"]');
    await pageNoBridge.waitForSelector('[data-action="signout"]');
    await pageNoBridge.click('[data-action="signout"]');
    await pageNoBridge.waitForSelector('[data-action="confirm-dialog-ok"]');
    await pageNoBridge.click('[data-action="confirm-dialog-ok"]');
    await pageNoBridge.waitForSelector('#signout-revocation-error[data-revocation-status="bridge_unavailable"]');
    assert.equal(
      signOutHitsNoBridge,
      0,
      "Sign-out MUST NOT silently call /api/auth/signOut when Android native secure channel is unavailable"
    );
    await bctxNoBridge.close();

    // 6b: Android channel present, but configurePhotoBackup rejects with an error during sign-out
    const bctxFailBridge = await browser.newContext({
      viewport: { width: 390, height: 844 },
      userAgent: "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 FamilyHubAndroid/2.3.1",
    });
    await mockAvatars(bctxFailBridge);
    await bctxFailBridge.addCookies([
      { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
    ]);
    await bctxFailBridge.addInitScript(`
      (function () {
        const listeners = [];
        window.FamilyHubNativeChannel = {
          onmessage: null,
          addEventListener: (t, fn) => { if (t === "message") listeners.push(fn); },
          postMessage: (raw) => {
            const req = JSON.parse(raw || "{}");
            let reply;
            if (req.method === "configurePhotoBackup" && req.args && req.args.config && req.args.config.clearCredentials) {
              reply = JSON.stringify({ id: req.id, ok: false, error: "revocation_bridge_failure" });
            } else if (req.method === "getPhotoBackupStatus") {
              reply = JSON.stringify({ id: req.id, ok: true, result: JSON.stringify({ enabled: true, hasApiKey: true, immichEmail: "owner-photos@example.com" }) });
            } else if (req.method === "getAppVersion") {
              reply = JSON.stringify({ id: req.id, ok: true, result: "2.3.1" });
            } else if (req.method === "getAppVersionCode") {
              reply = JSON.stringify({ id: req.id, ok: true, result: 7 });
            } else if (req.method === "getNotificationStatus") {
              reply = JSON.stringify({ id: req.id, ok: true, result: "{}" });
            } else {
              reply = JSON.stringify({ id: req.id, ok: true, result: "[]" });
            }
            queueMicrotask(() => {
              const ev = { data: reply };
              if (typeof window.FamilyHubNativeChannel.onmessage === "function") window.FamilyHubNativeChannel.onmessage(ev);
              for (const fn of listeners) fn(ev);
            });
          }
        };
      })();
    `);
    const pageFailBridge = await bctxFailBridge.newPage();
    let signOutHitsFailBridge = 0;
    await pageFailBridge.route("**/api/auth/signOut", async (route) => {
      signOutHitsFailBridge++;
      await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
    });
    await pageFailBridge.goto(`${ctx.baseUrl}/#tab=mine`, { waitUntil: "networkidle" });
    await pageFailBridge.click('[data-action="open-settings"]');
    await pageFailBridge.waitForSelector('[data-action="signout"]');
    await pageFailBridge.click('[data-action="signout"]');
    await pageFailBridge.waitForSelector('[data-action="confirm-dialog-ok"]');
    await pageFailBridge.click('[data-action="confirm-dialog-ok"]');
    await pageFailBridge.waitForSelector('#signout-revocation-error[data-revocation-status="bridge_error"]');
    assert.equal(
      signOutHitsFailBridge,
      0,
      "Sign-out MUST NOT silently swallow bridge revocation errors and proceed to /api/auth/signOut"
    );
    await bctxFailBridge.close();
    console.log("  [PASS] [R2-B3] Android sign-out visibly distinguishes bridge_unavailable & bridge_error from confirmed revocation");
  }

  // === Scenario 7: [R3-M1] Sign-out fences in-flight loadPhotosConfig() AND in-flight settings callbacks ===
  {
    const urlObj = new URL(ctx.baseUrl);

    // 7a: In-flight loadPhotosConfig() (delayed getPhotoBackupStatus + delayed /api/family/photos/config) during sign-out
    const bctxInFlightCfg = await browser.newContext({
      viewport: { width: 390, height: 844 },
      userAgent: "Mozilla/5.0 (Linux; Android 14) FamilyHubAndroid/2.3.1",
    });
    await mockAvatars(bctxInFlightCfg);
    await bctxInFlightCfg.addCookies([
      { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
    ]);
    await bctxInFlightCfg.addInitScript(`
      (function () {
        const listeners = [];
        window.__BRIDGE_EVENTS__ = [];
        window.__HELD_STATUS_REPLIES__ = [];
        window.__BACKUP_STATE__ = { enabled: true, hasApiKey: true, immichEmail: "owner-photos@example.com" };
        function sendReply(payload) {
          queueMicrotask(() => {
            const ev = { data: JSON.stringify(payload) };
            if (typeof window.FamilyHubNativeChannel.onmessage === "function") window.FamilyHubNativeChannel.onmessage(ev);
            for (const fn of listeners) fn(ev);
          });
        }
        window.__FLUSH_HELD_STATUS__ = () => {
          const items = window.__HELD_STATUS_REPLIES__.splice(0);
          for (const fn of items) fn();
        };
        window.FamilyHubNativeChannel = {
          onmessage: null,
          addEventListener: (t, fn) => { if (t === "message") listeners.push(fn); },
          postMessage: (raw) => {
            const req = JSON.parse(raw || "{}");
            window.__BRIDGE_EVENTS__.push({ method: req.method, args: req.args || {} });
            if (req.method === "getPhotoBackupStatus") {
              window.__HELD_STATUS_REPLIES__.push(() => {
                sendReply({ id: req.id, ok: true, result: JSON.stringify(window.__BACKUP_STATE__) });
              });
              return;
            }
            if (req.method === "configurePhotoBackup") {
              const cfg = (req.args && req.args.config) || {};
              if (cfg.clearCredentials) {
                window.__BACKUP_STATE__ = { enabled: false, hasApiKey: false, immichEmail: "" };
              } else if (cfg.apiKey) {
                window.__BACKUP_STATE__ = { enabled: true, hasApiKey: true, immichEmail: cfg.immichEmail || "" };
              }
              sendReply({ id: req.id, ok: true, result: JSON.stringify(window.__BACKUP_STATE__) });
              return;
            }
            if (req.method === "getAppVersion") return sendReply({ id: req.id, ok: true, result: "2.3.1" });
            if (req.method === "getAppVersionCode") return sendReply({ id: req.id, ok: true, result: 7 });
            if (req.method === "getNotificationStatus") return sendReply({ id: req.id, ok: true, result: JSON.stringify({ enabled: false, registered: false, hasPermission: true, deviceId: "" }) });
            if (req.method === "configureNotifications") return sendReply({ id: req.id, ok: true, result: JSON.stringify({ enabled: false, registered: false, hasPermission: true, deviceId: "" }) });
            sendReply({ id: req.id, ok: true, result: "[]" });
          }
        };
      })();
    `);

    const pageCfg = await bctxInFlightCfg.newPage();
    let releaseSignOut7a;
    const signOutGate7a = new Promise((resolve) => { releaseSignOut7a = resolve; });
    let signOutReached7aResolve;
    const signOutReached7a = new Promise((resolve) => { signOutReached7aResolve = resolve; });
    await pageCfg.route("**/api/auth/signOut", async (route) => {
      signOutReached7aResolve();
      await signOutGate7a;
      await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
    });

    // Boot directly onto #tab=photos so loadPhotoTimeline renders nav-mine while loadPhotosConfig awaits getPhotoBackupStatus!
    await pageCfg.goto(`${ctx.baseUrl}/#tab=photos`, { waitUntil: "domcontentloaded" });
    await pageCfg.waitForSelector('[data-action="nav-mine"]');
    await pageCfg.waitForFunction(() => window.__HELD_STATUS_REPLIES__.length >= 1);

    // Switch to Mine tab and click sign-out inside Settings while loadPhotosConfig() is mid-flight waiting on getPhotoBackupStatus
    await pageCfg.click('[data-action="nav-mine"]');
    await pageCfg.click('[data-action="open-settings"]');
    await pageCfg.waitForSelector('[data-action="signout"]');
    await pageCfg.click('[data-action="signout"]');
    await pageCfg.waitForSelector('[data-action="confirm-dialog-ok"]');
    await pageCfg.click('[data-action="confirm-dialog-ok"]');
    await signOutReached7a;

    // Now release the stale in-flight getPhotoBackupStatus reply!
    await pageCfg.evaluate(() => window.__FLUSH_HELD_STATUS__());
    await pageCfg.waitForTimeout(150);

    const res7a = await pageCfg.evaluate(() => {
      const cfgCalls = window.__BRIDGE_EVENTS__.filter((e) => e.method === "configurePhotoBackup");
      return { cfgCalls, state: window.__BACKUP_STATE__ };
    });
    assert.equal(res7a.cfgCalls.length, 1, `Expected ONLY the single revocation configurePhotoBackup call, got: ${JSON.stringify(res7a.cfgCalls)}`);
    assert.equal(Boolean(res7a.cfgCalls[0].args?.config?.clearCredentials), true);
    assert.equal(res7a.state.hasApiKey, false, "Stale in-flight loadPhotosConfig MUST NOT re-push credentials after sign-out revocation!");
    assert.equal(res7a.state.enabled, false);
    releaseSignOut7a();
    await bctxInFlightCfg.close();

    // 7b: In-flight photo-toggle-enabled callback (awaiting hasPhotoPermission) during sign-out
    const bctxInFlightToggle = await browser.newContext({
      viewport: { width: 390, height: 844 },
      userAgent: "Mozilla/5.0 (Linux; Android 14) FamilyHubAndroid/2.3.1",
    });
    await mockAvatars(bctxInFlightToggle);
    await bctxInFlightToggle.addCookies([
      { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
    ]);
    await bctxInFlightToggle.addInitScript(`
      (function () {
        const listeners = [];
        window.__BRIDGE_EVENTS__ = [];
        window.__HELD_PERM_REPLIES__ = [];
        window.__BACKUP_STATE__ = { enabled: false, hasApiKey: true, immichEmail: "owner-photos@example.com", hasPermission: true, selectedBuckets: ["Camera"] };
        function sendReply(payload) {
          queueMicrotask(() => {
            const ev = { data: JSON.stringify(payload) };
            if (typeof window.FamilyHubNativeChannel.onmessage === "function") window.FamilyHubNativeChannel.onmessage(ev);
            for (const fn of listeners) fn(ev);
          });
        }
        window.__FLUSH_HELD_PERM__ = () => {
          const items = window.__HELD_PERM_REPLIES__.splice(0);
          for (const fn of items) fn();
        };
        window.FamilyHubNativeChannel = {
          onmessage: null,
          addEventListener: (t, fn) => { if (t === "message") listeners.push(fn); },
          postMessage: (raw) => {
            const req = JSON.parse(raw || "{}");
            window.__BRIDGE_EVENTS__.push({ method: req.method, args: req.args || {} });
            if (req.method === "hasPhotoPermission") {
              window.__HELD_PERM_REPLIES__.push(() => {
                sendReply({ id: req.id, ok: true, result: true });
              });
              return;
            }
            if (req.method === "getPhotoBackupStatus") {
              return sendReply({ id: req.id, ok: true, result: JSON.stringify(window.__BACKUP_STATE__) });
            }
            if (req.method === "configurePhotoBackup") {
              const cfg = (req.args && req.args.config) || {};
              if (cfg.clearCredentials) {
                window.__BACKUP_STATE__ = { enabled: false, hasApiKey: false, immichEmail: "", hasPermission: true, selectedBuckets: ["Camera"] };
              } else {
                if (typeof cfg.enabled === "boolean") window.__BACKUP_STATE__.enabled = cfg.enabled;
                if (cfg.apiKey) {
                  window.__BACKUP_STATE__.hasApiKey = true;
                  window.__BACKUP_STATE__.immichEmail = cfg.immichEmail || "";
                }
              }
              return sendReply({ id: req.id, ok: true, result: JSON.stringify(window.__BACKUP_STATE__) });
            }
            if (req.method === "getAppVersion") return sendReply({ id: req.id, ok: true, result: "2.3.1" });
            if (req.method === "getAppVersionCode") return sendReply({ id: req.id, ok: true, result: 7 });
            if (req.method === "getNotificationStatus") return sendReply({ id: req.id, ok: true, result: JSON.stringify({ enabled: false, registered: false, hasPermission: true, deviceId: "" }) });
            if (req.method === "configureNotifications") return sendReply({ id: req.id, ok: true, result: JSON.stringify({ enabled: false, registered: false, hasPermission: true, deviceId: "" }) });
            sendReply({ id: req.id, ok: true, result: "[]" });
          }
        };
      })();
    `);

    const pageToggle = await bctxInFlightToggle.newPage();
    let releaseSignOut7b;
    const signOutGate7b = new Promise((resolve) => { releaseSignOut7b = resolve; });
    let signOutReached7bResolve;
    const signOutReached7b = new Promise((resolve) => { signOutReached7bResolve = resolve; });
    await pageToggle.route("**/api/auth/signOut", async (route) => {
      signOutReached7bResolve();
      await signOutGate7b;
      await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
    });

    await pageToggle.goto(`${ctx.baseUrl}/#tab=photos`, { waitUntil: "networkidle" });
    await pageToggle.waitForSelector('[data-action="open-photos-settings"]');
    await pageToggle.click('[data-action="open-photos-settings"]');
    await pageToggle.waitForSelector('[data-action="photo-toggle-enabled"]');

    // Clear initial bootstrap events so we inspect only events from toggle + signout onward
    await pageToggle.evaluate(() => { window.__BRIDGE_EVENTS__ = []; });

    // Toggle auto-backup ON -> awaits held hasPhotoPermission
    await pageToggle.click('[data-action="photo-toggle-enabled"]');
    await pageToggle.waitForFunction(() => window.__HELD_PERM_REPLIES__.length >= 1);

    // Navigate to Mine and click sign-out inside Settings while toggle callback is still pending
    await pageToggle.click('[data-action="close-photos-settings"]');
    await pageToggle.click('[data-action="nav-mine"]');
    await pageToggle.click('[data-action="open-settings"]');
    await pageToggle.waitForSelector('[data-action="signout"]');
    await pageToggle.click('[data-action="signout"]');
    await pageToggle.waitForSelector('[data-action="confirm-dialog-ok"]');
    await pageToggle.click('[data-action="confirm-dialog-ok"]');
    await signOutReached7b;

    // Now release the pending hasPhotoPermission reply!
    await pageToggle.evaluate(() => window.__FLUSH_HELD_PERM__());
    await pageToggle.waitForTimeout(150);

    const res7b = await pageToggle.evaluate(() => {
      const cfgCalls = window.__BRIDGE_EVENTS__.filter((e) => e.method === "configurePhotoBackup");
      return { cfgCalls, state: window.__BACKUP_STATE__ };
    });
    assert.equal(res7b.cfgCalls.length, 1, `Expected ONLY the single revocation configurePhotoBackup call, got: ${JSON.stringify(res7b.cfgCalls)}`);
    assert.equal(Boolean(res7b.cfgCalls[0].args?.config?.clearCredentials), true);
    assert.equal(res7b.state.enabled, false, "Stale toggle callback MUST NOT re-enable backup after sign-out revocation!");
    assert.equal(res7b.state.hasApiKey, false);
    releaseSignOut7b();
    await bctxInFlightToggle.close();
    console.log("  [PASS] [R3-M1] Sign-out epoch fence discards in-flight loadPhotosConfig() and settings callbacks");
  }

  // === Scenario 7c: [Codex M3] Sign-out revokes Android & Desktop Web Push notifications BEFORE /api/auth/signOut ===
  {
    const urlObj = new URL(ctx.baseUrl);

    // Part A: Android App sign-out revokes server device registration AND native notification credentials before /api/auth/signOut
    const bctxAnd = await browser.newContext({
      viewport: { width: 390, height: 844 },
      userAgent: "Mozilla/5.0 (Linux; Android 14) FamilyHubAndroid/2.3.1",
    });
    await mockAvatars(bctxAnd);
    await bctxAnd.addCookies([
      { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
    ]);
    await bctxAnd.addInitScript(makeHardenedNativeChannelScript("2.3.1"));
    const pageAnd = await bctxAnd.newPage();
    await pageAnd.goto(`${ctx.baseUrl}/#tab=mine`, { waitUntil: "networkidle" });
    await pageAnd.click('[data-action="open-settings"]');
    await pageAnd.waitForSelector('[data-action="notif-toggle-device"]');
    await pageAnd.click('[data-action="notif-toggle-device"]');
    await pageAnd.waitForSelector('[data-action="notif-toggle-instant"]');
    const activeDevId = await pageAnd.evaluate(() => window.__NOTIF_STATE__.deviceId);
    assert.ok(activeDevId && activeDevId.startsWith("and-"), `Expected registered Android deviceId, got: ${activeDevId}`);

    let notifClearedBeforeSignOut = false;
    let deletedOnServerBeforeSignOut = false;
    let resolveAndSignOutDone;
    const andSignOutDone = new Promise((r) => { resolveAndSignOutDone = r; });
    await pageAnd.route("**/api/auth/signOut", async (route) => {
      const snap = await pageAnd.evaluate(() => ({ ...window.__NOTIF_STATE__ }));
      notifClearedBeforeSignOut = snap.enabled === false && snap.registered === false && snap.deviceId === "";
      const cfgNow = await (await fetch(`${ctx.baseUrl}/api/family/notifications/config`, { headers: { Cookie: ctx.ownerCookie } })).json();
      deletedOnServerBeforeSignOut = !cfgNow.myDevices.some((d) => d.deviceId === activeDevId);
      await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
      resolveAndSignOutDone();
    });
    await pageAnd.click('[data-action="signout"]');
    await pageAnd.waitForSelector('[data-action="confirm-dialog-ok"]');
    await Promise.all([
      andSignOutDone,
      pageAnd.waitForEvent("load"),
      pageAnd.click('[data-action="confirm-dialog-ok"]'),
    ]);
    await pageAnd.waitForLoadState("networkidle");
    assert.equal(notifClearedBeforeSignOut, true, "Android sign-out MUST clear native notification credentials BEFORE /api/auth/signOut");
    assert.equal(deletedOnServerBeforeSignOut, true, "Android sign-out MUST delete server notification device BEFORE /api/auth/signOut");
    await bctxAnd.close();

    // Part B: Shared Android device account switch automatically clears stale previous-account deviceId on load
    const regOldAcct = await (await fetch(`${ctx.baseUrl}/api/family/notifications/register`, {
      method: "POST",
      headers: { Cookie: ctx.ownerCookie, "Content-Type": "application/json" },
      body: JSON.stringify({ platform: "android", deviceId: "and-prev-owner-99", deviceName: "Prev Owner Phone" }),
    })).json();
    assert.equal(regOldAcct.ok, true);
    const bctxSwitch = await browser.newContext({
      viewport: { width: 390, height: 844 },
      userAgent: "Mozilla/5.0 (Linux; Android 14) FamilyHubAndroid/2.3.1",
    });
    await mockAvatars(bctxSwitch);
    await bctxSwitch.addCookies([
      { name: "access_token", value: ctx.familyCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
    ]);
    await bctxSwitch.addInitScript(makeHardenedNativeChannelScript("2.3.1"));
    await bctxSwitch.addInitScript(`
      window.__NOTIF_STATE__.deviceId = "and-prev-owner-99";
      window.__NOTIF_STATE__.registered = true;
      window.__NOTIF_STATE__.enabled = true;
    `);
    const pageSwitch = await bctxSwitch.newPage();
    await pageSwitch.goto(`${ctx.baseUrl}/#tab=mine`, { waitUntil: "networkidle" });
    const afterSwitchState = await pageSwitch.evaluate(() => ({ ...window.__NOTIF_STATE__ }));
    assert.equal(afterSwitchState.registered, false, "Account switch on shared Android device must wipe stale other-account notification registration");
    assert.equal(afterSwitchState.enabled, false);
    assert.equal(afterSwitchState.deviceId, "");
    await bctxSwitch.close();
    await fetch(`${ctx.baseUrl}/api/family/notifications/devices/and-prev-owner-99`, { method: "DELETE", headers: { Cookie: ctx.ownerCookie } });

    // Part C: Desktop Web sign-out unsubscribes browser PushSubscription, deletes server device & clears localStorage
    const regWebDev = await (await fetch(`${ctx.baseUrl}/api/family/notifications/register`, {
      method: "POST",
      headers: { Cookie: ctx.ownerCookie, "Content-Type": "application/json" },
      body: JSON.stringify({
        platform: "webpush",
        deviceId: "wp-signout-test-1",
        deviceName: "Windows · Edge",
        subscription: { endpoint: "https://push.example.invalid/signout-test", keys: { p256dh: "AAAA", auth: "BBBB" } },
      }),
    })).json();
    assert.equal(regWebDev.ok, true);

    const bctxWeb = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await mockAvatars(bctxWeb);
    await bctxWeb.addCookies([
      { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
    ]);
    // context.addInitScript 也会在子 frame 里执行：网页卡片缩略图 iframe 是 sandbox="allow-same-origin"，
    // 与父页同源、共享 localStorage / sessionStorage，退出时 render() 重挂它会把预置的 device id 写回去。
    // 只面向顶层页面的预置脚本一律先判断 window !== window.top 直接返回。
    await bctxWeb.addInitScript(`(function () {
      if (window !== window.top) return;
      try {
        if (window.location && window.location.origin && window.location.origin.startsWith("http")) {
          window.localStorage.setItem("family_hub_device_id", "wp-signout-test-1");
        }
      } catch (_e) {}
      window.__WP_UNSUBSCRIBED__ = false;
      const fakeSub = {
        endpoint: "https://push.example.invalid/signout-test",
        unsubscribe: async () => { window.__WP_UNSUBSCRIBED__ = true; return true; },
        toJSON: () => ({ endpoint: "https://push.example.invalid/signout-test", keys: { p256dh: "AAAA", auth: "BBBB" } })
      };
      const fakeReg = {
        pushManager: { getSubscription: async () => (window.__WP_UNSUBSCRIBED__ ? null : fakeSub) },
        update: async () => {}
      };
      Object.defineProperty(window, "PushManager", { value: function PushManager() {}, configurable: true });
      Object.defineProperty(navigator, "serviceWorker", {
        value: {
          register: async () => fakeReg,
          getRegistration: async () => fakeReg,
          ready: Promise.resolve(fakeReg),
          addEventListener: () => {}
        },
        configurable: true
      });
    })();`);
    const pageWeb = await bctxWeb.newPage();
    const webErrors = [];
    pageWeb.on("pageerror", (e) => webErrors.push(e.message));
    let webUnsubBeforeSignOut = false;
    let webStorageClearedBeforeSignOut = false;
    let webServerDeletedBeforeSignOut = false;
    let resolveWebSignOutDone;
    const webSignOutDone = new Promise((r) => { resolveWebSignOutDone = r; });
    await pageWeb.route("**/api/auth/signOut", async (route) => {
      const snap = await pageWeb.evaluate(() => ({
        unsub: Boolean(window.__WP_UNSUBSCRIBED__),
        devId: window.localStorage.getItem("family_hub_device_id"),
      }));
      webUnsubBeforeSignOut = snap.unsub === true;
      webStorageClearedBeforeSignOut = snap.devId === null;
      const cfgNow = await (await fetch(`${ctx.baseUrl}/api/family/notifications/config`, { headers: { Cookie: ctx.ownerCookie } })).json();
      webServerDeletedBeforeSignOut = !cfgNow.myDevices.some((d) => d.deviceId === "wp-signout-test-1");
      await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
      resolveWebSignOutDone();
    });
    await pageWeb.goto(`${ctx.baseUrl}/#tab=mine`, { waitUntil: "networkidle" });
    await pageWeb.click('[data-action="open-settings"]');
    await pageWeb.waitForSelector('[data-action="signout"]');
    await pageWeb.click('[data-action="signout"]');
    await pageWeb.waitForSelector('[data-action="confirm-dialog-ok"]');
    await Promise.all([
      webSignOutDone,
      pageWeb.waitForEvent("load"),
      pageWeb.click('[data-action="confirm-dialog-ok"]'),
    ]);
    await pageWeb.waitForLoadState("networkidle");
    assert.equal(webUnsubBeforeSignOut, true, "Desktop Web sign-out MUST unsubscribe PushSubscription BEFORE /api/auth/signOut");
    assert.equal(webStorageClearedBeforeSignOut, true, "Desktop Web sign-out MUST clear localStorage family_hub_device_id BEFORE /api/auth/signOut");
    assert.equal(webServerDeletedBeforeSignOut, true, "Desktop Web sign-out MUST delete server Web Push registration BEFORE /api/auth/signOut");
    assert.deepEqual(webErrors, [], `Unexpected JS errors in Desktop Web sign-out test: ${webErrors.join("; ")}`);
    await bctxWeb.close();
    console.log("  [PASS] [Codex M3] Android & Desktop Web Push sign-out revocation and shared-device account-switch cleanup verified");
  }

  // === Scenario 8: Anonymous Guest viewing Public Share vs Family Share ===
  {
    const pubRes = await fetch(`${ctx.baseUrl}/api/family/shares/preview-pack/settings`, {
      method: "PUT",
      headers: { Cookie: ctx.ownerCookie, "Content-Type": "application/json" },
      body: JSON.stringify({ visibility: "public" }),
    });
    assert.equal(pubRes.status, 200);

    const bctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await bctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
    page.on("console", (msg) => {
      if (msg.type() === "error" && !msg.text().includes("Failed to load resource")) {
        errors.push(`console.error: ${msg.text()}`);
      }
    });

    await page.goto(`${ctx.baseUrl}/s/preview-pack`, { waitUntil: "networkidle" });
    await page.waitForSelector(".detail-card h1");
    assert.ok((await page.textContent(".detail-card h1")).includes("预览测试包"));
    assert.equal(await page.locator(".badge-public").count(), 1, "Public share page should show public badge");
    assert.equal(await page.locator(".bottom-nav").count(), 0, "Anonymous public share page should not render bottom nav");
    assert.ok(!(await page.textContent("body")).includes("owner@example.com"), "Public share page must not expose owner email");
    const guestOverflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
    assert.ok(guestOverflow, "Anonymous public share page has horizontal overflow on mobile!");
    await page.click('[data-action="preview-file"][data-file="file-md-1"]');
    await page.waitForSelector(".preview-doc h1");
    assert.ok((await page.textContent(".preview-doc h1")).includes("家庭清单"));
    await page.click('[data-action="open-qr"]');
    await page.waitForSelector(".qr-box img");
    await page.click('[data-action="close-qr"]');

    await page.goto(`${ctx.baseUrl}/s/sample-pack`, { waitUntil: "networkidle" });
    await page.waitForSelector(".gate-card .oauth-btn");
    assert.equal(await page.locator(".detail-card").count(), 0, "Family-only share must not render content for anonymous guest");

    assert.deepEqual(errors, [], `JS errors on Anonymous Guest scenario: ${errors.join("; ")}`);
    console.log("  [PASS] Anonymous guest public share view + preview + QR & family share auth gate verified");
    await bctx.close();
  }

  // === Scenario 9: Batch 1 v2.3.2 Regression Suite (Mikan Hub + P0-01~P0-12 + M3 + M4) ===
  {
    const urlObj = new URL(ctx.baseUrl);

    // 9A: Mikan Hub rebrand + P0-01 draft guard + P0-02 Web history popstate + P0-03 maxSize & abort + P0-06 local DOM updates + P0-07 scanner leak + P0-08/P0-09/P0-10/P0-11
    const bctxWeb = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await mockAvatars(bctxWeb);
    await bctxWeb.addCookies([
      { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
    ]);
    await bctxWeb.addInitScript(`
      // Mock getUserMedia + HTMLMediaElement.play with controllable delayed resolution for P0-07 camera leak tests
      window.__STOPPED_TRACKS__ = 0;
      window.__STREAMS__ = [];
      window.__GUM_MODE__ = "manual"; // "manual" | "auto"
      window.__GUM_RESOLVER__ = null;
      window.__HOLD_NEXT_PLAY__ = false;
      window.__PLAY_RESOLVER__ = null;
      if (!navigator.mediaDevices) navigator.mediaDevices = {};
      navigator.mediaDevices.getUserMedia = () => {
        const rec = { id: window.__STREAMS__.length + 1, stopped: false };
        window.__STREAMS__.push(rec);
        const mkStream = () => ({
          __id: rec.id,
          getTracks: () => [{
            stop: () => {
              if (!rec.stopped) {
                rec.stopped = true;
                window.__STOPPED_TRACKS__ += 1;
              }
            }
          }]
        });
        if (window.__GUM_MODE__ === "auto") {
          return Promise.resolve(mkStream());
        }
        return new Promise((resolve) => {
          window.__GUM_RESOLVER__ = () => resolve(mkStream());
        });
      };
      const origSrcDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "srcObject");
      Object.defineProperty(HTMLMediaElement.prototype, "srcObject", {
        configurable: true,
        get() { return this.__mockSrcObj || (origSrcDesc && origSrcDesc.get ? origSrcDesc.get.call(this) : null); },
        set(v) {
          if (this.id === "scanner-video") {
            this.__mockSrcObj = v;
            return;
          }
          if (origSrcDesc && origSrcDesc.set) origSrcDesc.set.call(this, v);
        }
      });
      const origPlay = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function () {
        if (this.id === "scanner-video") {
          if (window.__HOLD_NEXT_PLAY__) {
            window.__HOLD_NEXT_PLAY__ = false;
            return new Promise((resolve) => {
              window.__PLAY_RESOLVER__ = () => resolve();
            });
          }
          return Promise.resolve();
        }
        return origPlay.apply(this, arguments);
      };
    `);
    const page = await bctxWeb.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));

    // Augment first store item with a real wide cover PNG so P0-10 verifies actual badge visibility over .stage-img!
    const wideCoverPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAASwAAACWCAYAAABkW7XSAAAACXBIWXMAAAsTAAALEwEAmpwYAAAAPklEQVR4nO3BMQEAAADCoPVP7WsIoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgKcB2WAAASg1l/sAAAAASUVORK5CYII=",
      "base64"
    );
    await page.route("**/api/family/store", async (route) => {
      const resp = await route.fetch();
      const body = await resp.json();
      if (body && Array.isArray(body.items) && body.items.length > 0 && !body.items.some((it) => it.previewFileId)) {
        body.items[0].previewFileId = "cover-img-p010";
      }
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    });
    await page.route("**/api/shares/*/files/cover-img-p010*", (route) =>
      route.fulfill({ status: 200, contentType: "image/png", body: wideCoverPng })
    );

    await page.goto(ctx.baseUrl, { waitUntil: "networkidle" });
    await page.waitForSelector(".brand-title");

    // Brand rename check
    assert.equal((await page.textContent(".brand-title")).trim(), "Mikan Hub", "Topbar brand must display Mikan Hub");
    assert.ok((await page.title()).includes("Mikan Hub"), `Document title must contain Mikan Hub, got: ${await page.title()}`);

    // P0-10: Force-assert .stage-badges & .stage-img exist, z-index > img z-index, and badge is actually painted above photo cover
    await page.waitForFunction(() => {
      const img = document.querySelector(".store-card img.stage-img");
      return Boolean(img && img.complete && img.naturalWidth > 0);
    });
    const badgeCheck = await page.evaluate(() => {
      const cardWithImg = Array.from(document.querySelectorAll(".store-card")).find(
        (c) => c.querySelector(".stage-img") && c.querySelector(".stage-badges")
      );
      if (!cardWithImg) return { found: false };
      const img = cardWithImg.querySelector(".stage-img");
      const badgeWrap = cardWithImg.querySelector(".stage-badges");
      const firstBadge = badgeWrap.querySelector(".badge") || badgeWrap;
      const z = parseInt(getComputedStyle(badgeWrap).zIndex, 10) || 0;
      const imgZ = parseInt(getComputedStyle(img).zIndex, 10) || 0;
      // Ensure wide image covers badge area for hit-test
      const prevImgW = img.style.width;
      const prevImgH = img.style.height;
      const prevPe = badgeWrap.style.pointerEvents;
      img.style.width = "100%";
      img.style.height = "100%";
      badgeWrap.style.pointerEvents = "auto";
      const br = firstBadge.getBoundingClientRect();
      const ir = img.getBoundingClientRect();
      const cx = br.left + br.width / 2;
      const cy = br.top + br.height / 2;
      const stack = document.elementsFromPoint(cx, cy);
      const badgeIdx = stack.findIndex((el) => el === badgeWrap || badgeWrap.contains(el));
      const imgIdx = stack.indexOf(img);
      badgeWrap.style.pointerEvents = prevPe;
      img.style.width = prevImgW;
      img.style.height = prevImgH;
      return {
        found: true,
        z,
        imgZ,
        badgeW: br.width,
        badgeH: br.height,
        overlapsImg: br.left < ir.right && br.right > ir.left && br.top < ir.bottom && br.bottom > ir.top,
        badgeIdx,
        imgIdx,
      };
    });
    assert.equal(badgeCheck.found, true, "P0-10: Store must have a card with both .stage-img and .stage-badges");
    assert.ok(badgeCheck.z >= 2 && badgeCheck.z > badgeCheck.imgZ, `P0-10: .stage-badges z-index (${badgeCheck.z}) must be >= 2 and > .stage-img (${badgeCheck.imgZ})`);
    assert.ok(badgeCheck.badgeW > 0 && badgeCheck.badgeH > 0, "P0-10: Badge must have positive rendered size");
    assert.equal(badgeCheck.overlapsImg, true, "P0-10: Test probe must actually overlap .stage-img cover region");
    assert.ok(
      badgeCheck.badgeIdx >= 0 && badgeCheck.imgIdx >= 0 && badgeCheck.badgeIdx < badgeCheck.imgIdx,
      `P0-10: .stage-badges must render ABOVE .stage-img in hit-test stack, got ${JSON.stringify(badgeCheck)}`
    );
    await page.unroute("**/api/family/store");
    await page.unroute("**/api/shares/*/files/cover-img-p010*");

    // P0-06: Like button updates in-place without rebuilding card DOM node
    await page.evaluate(() => {
      const card = document.querySelector(".store-card");
      if (card) card.setAttribute("data-sentinel-card", "alive");
    });
    const likeBefore = await page.locator(".store-card .like-btn").first().textContent();
    await page.locator(".store-card .like-btn").first().click();
    await page.waitForFunction((prev) => {
      const b = document.querySelector(".store-card .like-btn");
      return b && b.textContent !== prev;
    }, likeBefore);
    const cardPreserved = await page.evaluate(() => {
      const card = document.querySelector(".store-card");
      return Boolean(card && card.getAttribute("data-sentinel-card") === "alive");
    });
    assert.equal(cardPreserved, true, "P0-06: Liking a card must update in-place without rebuilding #app / card DOM");

    // P0-02 (Web popstate): detail -> QR -> goBack closes QR -> goBack closes detail; Forward does not resurrect closed overlay
    await page.locator('.store-card [data-action="open-detail"]').first().click();
    await page.waitForSelector(".modal-card .detail-content");
    await page.locator('.modal-card [data-action="open-qr"]').first().click();
    await page.waitForSelector(".qr-box img");
    await page.goBack();
    await page.waitForFunction(() => !document.querySelector(".qr-box"));
    assert.equal(await page.locator(".modal-card .detail-content").count(), 1, "P0-02: First popstate must close QR while keeping detail modal open");
    await page.goBack();
    await page.waitForFunction(() => !document.querySelector(".modal-card .detail-content"));
    await page.goForward();
    await page.waitForTimeout(80);
    assert.equal(await page.locator(".modal-card .detail-content").count(), 0, "P0-02: Browser Forward into closed overlay entry must not corrupt overlay stack");

    // P0-06: Detail preview switch preserves actual scrollTop AND stacked Detail+QR modals preserve BOTH scrollTop values across render()
    await page.locator('.store-card .card-title[data-id="preview-pack"]').click();
    await page.waitForSelector("#detail-stage-slot");
    await page.evaluate(() => {
      const mc = document.querySelector('.modal-card[data-modal-id="detail"]');
      if (mc) {
        mc.setAttribute("data-sentinel-modal", "alive");
        mc.style.maxHeight = "300px";
        const mb = mc.querySelector(":scope > .modal-body");
        mb.style.overflowAnchor = "none";
        mb.scrollTop = 120;
      }
    });
    const detailScrollBefore = await page.evaluate(() => document.querySelector('.modal-card[data-modal-id="detail"] > .modal-body').scrollTop);
    assert.equal(detailScrollBefore, 120, `P0-06: Detail modal scrollTop should start at 120, got ${detailScrollBefore}`);
    await page.evaluate(() => {
      document.querySelector('[data-action="preview-file"][data-file="file-md-1"]').click();
    });
    await page.waitForSelector(".preview-doc h1");
    const detailAfterPreview = await page.evaluate(() => {
      const mc = document.querySelector('.modal-card[data-modal-id="detail"]');
      return {
        sameNode: Boolean(mc && mc.getAttribute("data-sentinel-modal") === "alive"),
        scrollTop: mc ? mc.querySelector(":scope > .modal-body").scrollTop : -1,
      };
    });
    assert.equal(detailAfterPreview.sameNode, true, "P0-06: Switching detail preview must update #detail-stage-slot in-place without rebuilding modal");
    assert.equal(detailAfterPreview.scrollTop, 120, `P0-06: Detail modal scrollTop must stay 120, got ${detailAfterPreview.scrollTop}`);

    // Stacked modals: open QR modal over Detail modal, scroll BOTH, trigger render() via send-item-notify, verify BOTH scrollTop values preserved!
    await page.locator('.modal-card[data-modal-id="detail"] [data-action="open-qr"]').first().click();
    await page.waitForSelector('.modal-card[data-modal-id="qr"] .qr-box img');
    await page.addStyleTag({ content: '.modal-card[data-modal-id="detail"], .modal-card[data-modal-id="qr"] { max-height: 220px !important; }' });
    const stackedBefore = await page.evaluate(() => {
      const d = document.querySelector('.modal-card[data-modal-id="detail"] > .modal-body');
      const q = document.querySelector('.modal-card[data-modal-id="qr"] > .modal-body');
      d.scrollTop = 95;
      q.scrollTop = 65;
      return { detailTop: d.scrollTop, qrTop: q.scrollTop };
    });
    assert.ok(stackedBefore.detailTop >= 50 && stackedBefore.qrTop >= 40, `P0-06: Both stacked modals must scroll, got ${JSON.stringify(stackedBefore)}`);
    await page.route("**/api/family/notifications/send", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true,"targeted":0}' })
    );
    await page.evaluate(() => {
      document.querySelector('.modal-card[data-modal-id="qr"] [data-action="send-item-notify"]').click();
    });
    await page.waitForFunction(() => (document.querySelector(".toast")?.textContent || "").includes("设备"));
    const stackedAfter = await page.evaluate(() => {
      const d = document.querySelector('.modal-card[data-modal-id="detail"] > .modal-body');
      const q = document.querySelector('.modal-card[data-modal-id="qr"] > .modal-body');
      return { detailTop: d ? d.scrollTop : -1, qrTop: q ? q.scrollTop : -1 };
    });
    assert.equal(stackedAfter.detailTop, stackedBefore.detailTop, `P0-06: Underlying detail modal scrollTop must be preserved across stacked render()`);
    assert.equal(stackedAfter.qrTop, stackedBefore.qrTop, `P0-06: Top stacked QR modal scrollTop must be preserved across render()`);
    await page.unroute("**/api/family/notifications/send");
    await page.click('[data-action="close-qr"]');
    await page.waitForFunction(() => !document.querySelector('.modal-card[data-modal-id="qr"]'));
    await page.click('[data-action="close-detail"]');
    await page.waitForFunction(() => !document.querySelector(".modal-card"));

    // P0-07 (Part 1): Closing scanner while getUserMedia is pending stops camera tracks immediately upon resolution
    await page.click('[data-action="open-scanner"]');
    await page.waitForSelector(".scanner-overlay");
    await page.waitForFunction(() => typeof window.__GUM_RESOLVER__ === "function");
    await page.click('[data-action="close-scanner"]');
    await page.waitForFunction(() => !document.querySelector(".scanner-overlay"));
    await page.evaluate(() => { window.__GUM_RESOLVER__(); });
    await page.waitForTimeout(80);
    const stoppedTracks = await page.evaluate(() => window.__STOPPED_TRACKS__);
    assert.equal(stoppedTracks, 1, "P0-07: Late-resolving getUserMedia after scanner close MUST immediately call track.stop()");

    // P0-07 (Part 2): Stale session video.play() resolving AFTER a newer scanner session started MUST NOT stop the new session's camera!
    await page.evaluate(() => {
      window.__GUM_MODE__ = "auto";
      window.__HOLD_NEXT_PLAY__ = true;
      window.__PLAY_RESOLVER__ = null;
    });
    await page.click('[data-action="open-scanner"]');
    await page.waitForFunction(() => typeof window.__PLAY_RESOLVER__ === "function");
    const staleStreamIdx = await page.evaluate(() => window.__STREAMS__.length - 1);
    await page.click('[data-action="close-scanner"]');
    await page.waitForFunction(() => !document.querySelector(".scanner-overlay"));
    // Re-open scanner immediately -> new session gets a fresh stream and its play() resolves immediately
    await page.click('[data-action="open-scanner"]');
    await page.waitForSelector(".scanner-overlay");
    await page.waitForFunction((prevIdx) => window.__STREAMS__.length > prevIdx + 1, staleStreamIdx);
    const newStreamIdx = await page.evaluate(() => window.__STREAMS__.length - 1);
    // Now resolve the STALE session's delayed video.play()!
    await page.evaluate(() => { window.__PLAY_RESOLVER__(); });
    await page.waitForTimeout(100);
    const playRaceStreams = await page.evaluate(([oldI, newI]) => ({
      oldStopped: window.__STREAMS__[oldI].stopped,
      newStopped: window.__STREAMS__[newI].stopped,
      overlayOpen: Boolean(document.querySelector(".scanner-overlay")),
    }), [staleStreamIdx, newStreamIdx]);
    assert.equal(playRaceStreams.oldStopped, true, "P0-07: Old scanner stream must be stopped");
    assert.equal(playRaceStreams.newStopped, false, "P0-07: Late video.play() from stale session MUST NOT stop new scanner session's stream!");
    assert.equal(playRaceStreams.overlayOpen, true, "P0-07: Active new scanner overlay must remain open");
    await page.click('[data-action="close-scanner"]');
    await page.waitForFunction(() => !document.querySelector(".scanner-overlay"));

    // P0-01 + P0-02: Draft confirmation cannot be bypassed by continuous Back presses (even after opening confirm via Close button or Forward!)
    await page.click('.topbar .topbar-upload-btn[data-action="open-upload"]');
    await page.waitForSelector(".tier-option-sub");
    assert.equal(await page.locator(".tier-option-sub").count(), 3, "P0-01: All 3 visibility options must include concise descriptions");
    await page.fill("#up-title", "草稿测试");
    // Open confirm via backdrop/close button -> continuous goBack MUST NOT bypass draft confirmation or leave the page!
    await page.click('[data-action="close-upload"]');
    await page.waitForSelector(".confirm-backdrop");
    await page.goBack();
    await page.waitForFunction(() => !document.querySelector(".confirm-backdrop"));
    assert.equal(await page.inputValue("#up-title"), "草稿测试", "P0-02: First Back closes confirm dialog while preserving draft");
    // Second Back MUST re-open draft confirmation (NOT leave the page!)
    await page.goBack();
    await page.waitForSelector(".confirm-backdrop");
    // Third Back closes confirm dialog again -> draft STILL intact
    await page.goBack();
    await page.waitForFunction(() => !document.querySelector(".confirm-backdrop"));
    assert.equal(await page.inputValue("#up-title"), "草稿测试", "P0-02: Continuous Back must never bypass draft confirmation");
    // Browser Forward into closed confirm entry -> must not corrupt stack; subsequent Back still triggers confirm!
    await page.goForward();
    await page.waitForTimeout(80);
    await page.goBack();
    await page.waitForSelector(".confirm-backdrop");
    // R2+R3 P0-01/P0-02: Multi-step Back (depth 2 -> 0), abnormal/foreign popstate landings (including during pendingHistoryUnwind
    // and same-session mismatched layer/seq), AND cross-document beforeunload draft protection!
    await page.setInputFiles("#upload-file-input", {
      name: "draft-keep.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("draft-keep-content"),
    });
    const waitNextPopstate = () =>
      page.evaluate(
        () =>
          new Promise((resolve) => {
            window.addEventListener("popstate", () => setTimeout(() => resolve(window.history.state), 0), { once: true });
          })
      );

    // (1) Multi-step Back history.go(-2) from depth 2 ["upload","confirm"] -> depth 0, awaiting ACTUAL popstate!
    const popMulti = waitNextPopstate();
    await page.evaluate(() => window.history.go(-2));
    const rebuiltAfterMulti = await popMulti;
    await page.waitForSelector(".confirm-backdrop");
    assert.equal(rebuiltAfterMulti && rebuiltAfterMulti.__fhDepth, 2, "R3 P0-01/P0-02: History stack must be rebuilt to depth 2 (upload+confirm)");
    assert.equal(rebuiltAfterMulti && rebuiltAfterMulti.__fhLayer, "confirm", "R3 P0-01/P0-02: Rebuilt top history layer must be confirm");
    assert.ok(Number.isInteger(rebuiltAfterMulti && rebuiltAfterMulti.__fhSeq) && rebuiltAfterMulti.__fhSeq > 0, "R3 P0-01/P0-02: Rebuilt history seq must be positive integer");
    assert.equal(await page.inputValue("#up-title"), "草稿测试", "R3 P0-01/P0-02: Multi-step history.go(-2) MUST preserve draft title");
    assert.equal(await page.locator('[data-action="remove-upload-file"]').count(), 1, "R3 P0-01/P0-02: Multi-step history.go(-2) MUST preserve attached draft file");

    // (2) Foreign/external popstate landing during active pendingHistoryUnwind (e.g. confirm-dialog-cancel unwind lands on foreign state!)
    // MUST NOT skip draft protection!
    const foreignPopDone = page.evaluate(() => {
      return new Promise((resolve) => {
        window.addEventListener("popstate", () => setTimeout(() => resolve(window.history.state), 0), { once: true });
        // Click cancel (starts pendingHistoryUnwind expecting depth 1/upload), then immediately dispatch a foreign popstate!
        const cancelBtn = document.querySelector('[data-action="confirm-dialog-cancel"]');
        if (cancelBtn) cancelBtn.click();
        window.dispatchEvent(new PopStateEvent("popstate", { state: { foreign: true } }));
      });
    });
    const stateAfterForeignUnwind = await foreignPopDone;
    await page.waitForSelector(".confirm-backdrop");
    assert.equal(stateAfterForeignUnwind && stateAfterForeignUnwind.__fhDepth, 2, "R3 P0-01/P0-02: Foreign landing during unwind must conservatively rebuild upload+confirm");
    assert.equal(stateAfterForeignUnwind && stateAfterForeignUnwind.__fhLayer, "confirm");
    assert.equal(await page.inputValue("#up-title"), "草稿测试", "R3 P0-01/P0-02: Foreign landing during unwind must preserve draft title");

    // (3) Same-session popstate entry with MISMATCHED layer/seq at depth 1 -> MUST NOT be trusted as valid depth; must run conservative recovery!
    const mismatchState = await page.evaluate(() => {
      const cur = window.history.state || {};
      window.dispatchEvent(
        new PopStateEvent("popstate", {
          state: { __fhSession: cur.__fhSession, __fhDepth: 1, __fhLayer: "wrong-layer", __fhSeq: 999999 },
        })
      );
      return window.history.state;
    });
    await page.waitForSelector(".confirm-backdrop");
    assert.equal(mismatchState && mismatchState.__fhDepth, 2, "R3 P0-01/P0-02: Mismatched same-session layer/seq must trigger full conservative rebuild");
    assert.equal(mismatchState && mismatchState.__fhLayer, "confirm");
    assert.equal(await page.inputValue("#up-title"), "草稿测试");
    assert.equal(await page.locator('[data-action="remove-upload-file"]').count(), 1);

    // (4) Cross-document navigation protection: beforeunload MUST preventDefault while draft exists, and allow after discard!
    const preventedWithDraft = await page.evaluate(() => {
      const ev = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(ev);
      return ev.defaultPrevented;
    });
    assert.equal(preventedWithDraft, true, "R3 P0-01/P0-02: beforeunload MUST protect active upload draft against cross-document leave");

    await page.click('[data-action="confirm-dialog-cancel"]');
    await page.waitForFunction(() => !document.querySelector(".confirm-backdrop"));
    assert.equal(await page.inputValue("#up-title"), "草稿测试", "P0-01: Keeping draft must preserve entered upload title");
    await page.click('[data-action="close-upload"]');
    await page.waitForSelector(".confirm-backdrop");
    await page.click('[data-action="confirm-dialog-ok"]');
    await page.waitForFunction(() => !document.querySelector('[data-action="submit-upload"]'));

    const preventedAfterDiscard = await page.evaluate(() => {
      const ev = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(ev);
      return ev.defaultPrevented;
    });
    assert.equal(preventedAfterDiscard, false, "R3 P0-01/P0-02: beforeunload must NOT block navigation once upload draft is discarded");

    // P0-02: Uploading a Family share from "我的" (mine) tab and clicking "完成并查看" MUST land on "广场" (#tab=store), NOT revert to #tab=mine!
    await page.click('[data-action="nav-mine"]');
    await page.waitForSelector(".account-profile-card");
    assert.ok(page.url().includes("#tab=mine"), `Expected #tab=mine before upload, got ${page.url()}`);
    await page.route("**/api/shares/*/files*", (route) =>
      route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ id: "file-land-1" }) })
    );
    await page.route("**/api/shares/*/complete", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: "{}" })
    );
    await page.route("**/api/family/shares/*/settings", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' })
    );
    let holdPostCommitNotifyResolve = null;
    let postCommitNotifyReachedResolve = null;
    const postCommitNotifyReached = new Promise((r) => { postCommitNotifyReachedResolve = r; });
    await page.route("**/api/family/notifications/send", async (route) => {
      postCommitNotifyReachedResolve();
      await new Promise((r) => { holdPostCommitNotifyResolve = r; });
      await route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"notify_down"}' });
    });
    await page.route("**/api/family/shares/*", async (route) => {
      const url = route.request().url();
      if (route.request().method() === "GET" && !url.includes("/qr.")) {
        const sid = url.split("/").pop();
        if (sid !== "preview-pack" && sid !== "sample-pack" && sid !== "owner-private-doc") {
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              item: {
                id: sid,
                name: "从我的上传的家庭分享",
                visibility: "family",
                shareUrl: `${ctx.baseUrl}/s/${sid}`,
                qrSvgUrl: `/api/family/shares/sample-pack/qr.svg`,
                qrPngUrl: `/api/family/shares/sample-pack/qr.png`,
              },
              unlocked: true,
            }),
          });
        }
      }
      return route.continue();
    });

    await page.click('.topbar .topbar-upload-btn[data-action="open-upload"]');
    await page.waitForSelector("#upload-dropzone");
    await page.click('[data-action="pick-upload-vis"][data-vis="family"]');
    await page.setInputFiles("#upload-file-input", {
      name: "family-from-mine.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("family-from-mine-content"),
    });
    await page.click('[data-action="submit-upload"]');
    // P0-03: Once committed (during post-commit notify), abort button MUST be gone!
    await postCommitNotifyReached;
    assert.equal(await page.locator('[data-action="abort-upload"]').count(), 0, "P0-03: Post-commit notify/refresh phase MUST NOT show abort button");
    holdPostCommitNotifyResolve();
    // Even though notify failed (500), committed upload still completes honestly with post-commit warning!
    await page.waitForSelector('[data-action="finish-upload"]');
    assert.equal(await page.locator(".upload-post-commit-warning").count(), 1, "P0-03: Post-commit notify failure must show honest post-commit warning");
    await page.click('[data-action="finish-upload"]');
    await page.waitForSelector("#store-search");
    await page.waitForTimeout(120);
    assert.ok(page.url().includes("#tab=store"), `P0-02: finish-upload for family share from Mine MUST land on #tab=store after history unwind, got ${page.url()}`);
    assert.equal(await page.locator("#store-search").count(), 1, "P0-02: Active tab must stay on Store after async history unwind");
    await page.unroute("**/api/shares/*/files*");
    await page.unroute("**/api/shares/*/complete");
    await page.unroute("**/api/family/shares/*/settings");
    await page.unroute("**/api/family/notifications/send");
    await page.unroute("**/api/family/shares/*");

    // P0-03: Pre-commit aborts & failures + R3 REAL server /draft + /reclaim (backed by real ctx.mockPingvin + .hub-attempt.json)!
    // Notice: ZERO mocked DELETE /api/shares/:id; reclamation executes through the REAL Hub /reclaim -> Pingvin DELETE chain!
    const reclaimAttemptsObserved = [];
    let holdChunkUploadResolve = null;
    let uploadSubScenario = "chunk-abort";
    const lastDraftShareIds = [];
    const pingvinDelBeforeE2E = ctx.mockPingvin.deleteCalls.length;
    await page.route("**/api/family/shares/*/draft", async (route) => {
      const u = new URL(route.request().url());
      const parts = u.pathname.split("/");
      const sid = parts[parts.length - 2];
      lastDraftShareIds.push(sid);
      const realResp = await route.fetch();
      if (uploadSubScenario === "lost-create-resp") {
        // Real server + Pingvin persisted Share + .hub-attempt.json, THEN drop HTTP response to browser!
        assert.equal(realResp.status(), 201, "Real /draft must create share before simulated response drop");
        return route.abort("failed");
      }
      return route.fulfill({ response: realResp });
    });
    await page.route("**/api/family/shares/*/reclaim", async (route) => {
      const body = JSON.parse(route.request().postData() || "{}");
      reclaimAttemptsObserved.push(body.attemptId || "");
      return route.continue();
    });
    await page.route("**/api/shares/*/files*", async (route) => {
      if (uploadSubScenario === "settings-fail" || uploadSubScenario === "settings-lost-after-commit") {
        return route.fulfill({ status: 201, contentType: "application/json", body: '{"id":"f-sf-1"}' });
      }
      await new Promise((r) => { holdChunkUploadResolve = r; });
      try {
        await route.abort("aborted");
      } catch {}
    });
    await page.route("**/api/shares/*/complete", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: "{}" })
    );
    await page.route("**/api/family/shares/*/settings", async (route) => {
      if (uploadSubScenario === "settings-lost-after-commit") {
        // Actually forward PUT /settings to real server so permissions + 'committed' status persist in DB,
        // THEN abort the HTTP response to simulate network drop after server commit!
        const realResp = await route.fetch();
        assert.equal(realResp.status(), 200, "Real server PUT /settings must persist before simulated response loss");
        return route.abort("failed");
      }
      return route.fulfill({ status: 500, contentType: "application/json", body: '{"message":"settings_db_error"}' });
    });

    await page.click('.topbar .topbar-upload-btn[data-action="open-upload"]');
    await page.waitForSelector("#upload-dropzone");
    await page.setInputFiles("#upload-file-input", {
      name: "abort-test.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("hello-abort-test-payload"),
    });
    // (a) Abort during chunk upload -> calls REAL POST /api/family/shares/:id/reclaim -> Pingvin deletes!
    await page.click('[data-action="submit-upload"]');
    await page.waitForSelector('[data-action="abort-upload"]');
    assert.equal(await page.locator("#up-title").isDisabled(), true, "P0-03: Title input must be disabled during upload");
    assert.equal(await page.locator("#upload-dropzone.is-disabled").count(), 1, "P0-03: Dropzone must be locked during upload");
    await page.click('[data-action="abort-upload"]');
    if (holdChunkUploadResolve) holdChunkUploadResolve();
    await page.waitForFunction(() => !document.querySelector('[data-action="abort-upload"]'), { timeout: 5000 });
    assert.equal(reclaimAttemptsObserved.length, 1, "P0-03: Aborting upload must call POST /api/family/shares/:id/reclaim");
    assert.ok(reclaimAttemptsObserved[0].startsWith("u_"), "R3 P0-03: Reclaim must carry attemptId");
    assert.equal(ctx.mockPingvin.deleteCalls.length, pingvinDelBeforeE2E + 1, "R3 P0-03: Real Hub /reclaim must delete aborted draft on Pingvin");

    // (b) /complete succeeds, /settings fails (500) -> STILL pre-commit, MUST reclaim via real /reclaim!
    uploadSubScenario = "settings-fail";
    await page.click('[data-action="submit-upload"]');
    await page.waitForFunction(() => (document.querySelector("#upload-progress-slot")?.textContent || "").includes("保存访问权限失败"), { timeout: 5000 });
    assert.equal(ctx.mockPingvin.deleteCalls.length, pingvinDelBeforeE2E + 2, "P0-03: Failure before /settings commits MUST reclaim via real /reclaim");

    // (c) POST /draft response lost after real Pingvin persisted Share + .hub-attempt.json -> real /reclaim verifies binding & deletes!
    uploadSubScenario = "lost-create-resp";
    await page.click('[data-action="submit-upload"]');
    await page.waitForFunction(() => !document.querySelector('[data-action="abort-upload"]') && (document.querySelector("#upload-progress-slot")?.textContent || "").includes("出错"), { timeout: 5000 });
    assert.equal(ctx.mockPingvin.deleteCalls.length, pingvinDelBeforeE2E + 3, "P0-03: Lost-response draft with persisted attempt binding must be reclaimed via real /reclaim");

    // (d) R3 P0-03: PUT /settings persists in DB, then HTTP response is lost -> real /reclaim returns 409 already_committed and NEVER calls Pingvin DELETE!
    uploadSubScenario = "settings-lost-after-commit";
    await page.click('[data-action="submit-upload"]');
    await page.waitForFunction(() => (document.querySelector("#upload-progress-slot")?.textContent || "").includes("权限已落库提交"), { timeout: 5000 });
    assert.equal(ctx.mockPingvin.deleteCalls.length, pingvinDelBeforeE2E + 3, "R3 P0-03: Committed share MUST NEVER be deleted by /reclaim when /settings response is lost!");

    // Clean up committed test share via mockPingvin DELETE (avoids concurrent SQLite lock with background loadHubLists)
    const committedE2ESid = lastDraftShareIds[lastDraftShareIds.length - 1];
    if (committedE2ESid) {
      await fetch(`${ctx.mockPingvin.url}/api/shares/${encodeURIComponent(committedE2ESid)}`, {
        method: "DELETE",
        headers: { Cookie: ctx.ownerCookie },
      });
    }
    await page.unroute("**/api/family/shares/*/draft");
    await page.unroute("**/api/family/shares/*/reclaim");
    await page.unroute("**/api/shares/*/files*");
    await page.unroute("**/api/shares/*/complete");
    await page.unroute("**/api/family/shares/*/settings");

    // P0-09: Force-assert .toast exists on 390px narrow screen, wraps across lines, and sits above bottom nav!
    await page.fill("#up-custom-id", "").catch(() => {});
    await page.click('[data-action="close-upload"]');
    await page.waitForSelector(".confirm-backdrop");
    await page.click('[data-action="confirm-dialog-ok"]');
    await page.waitForFunction(() => !document.querySelector('[data-action="submit-upload"]'));
    await page.click('[data-action="nav-mine"]');
    await page.click('[data-action="open-settings"]');
    await page.waitForSelector('[data-action="signout"]');
    await page.route("**/api/family/notifications/test", (route) =>
      route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ message: "这是一条用于验证窄屏折行和底部安全距离的较长提示消息内容测试" }) })
    );
    // Trigger a guaranteed long toast via copy-link or long error message on narrow 390px screen
    await page.evaluate(() => {
      const btn = document.querySelector('[data-action="signout"]');
      if (btn) btn.scrollIntoView();
    });
    await page.click('[data-action="close-settings"]');
    // Use failed /api/auth/signOut in P0-08 below to also assert toast existence + style, AND trigger an explicit long toast via oversize upload right here!
    await page.route("**/api/family/shares/sample-pack", (route) =>
      route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ message: "这是一条用于验证窄屏多行折行和底部安全偏移距离的较长错误提示消息" }) })
    );
    await page.click('[data-action="nav-store"]');
    await page.waitForSelector('.store-card .card-title[data-id="sample-pack"]');
    await page.click('.store-card .card-title[data-id="sample-pack"]');
    await page.waitForSelector(".toast");
    const toastStyle = await page.evaluate(() => {
      const t = document.querySelector(".toast");
      if (!t) return null;
      const cs = getComputedStyle(t);
      const rect = t.getBoundingClientRect();
      const lineHeight = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.4 || 18;
      return {
        whiteSpace: cs.whiteSpace,
        bottomPx: parseFloat(cs.bottom),
        width: rect.width,
        height: rect.height,
        lineHeight,
        viewportW: window.innerWidth,
      };
    });
    assert.ok(toastStyle !== null, "P0-09: .toast element MUST exist for assertion (never silently skip)");
    assert.equal(toastStyle.whiteSpace, "normal", "P0-09: Toast must allow wrapping instead of single-line nowrap clip");
    assert.ok(toastStyle.bottomPx >= 95, `P0-09: Toast bottom should be >= 96px, got ${toastStyle.bottomPx}`);
    assert.ok(toastStyle.width <= toastStyle.viewportW - 16, `P0-09: Toast must fit within 390px viewport, got ${toastStyle.width}`);
    assert.ok(toastStyle.height > toastStyle.lineHeight * 1.4, `P0-09: Long toast must wrap onto multiple lines on 390px screen, got height=${toastStyle.height}, lineHeight=${toastStyle.lineHeight}`);
    await page.unroute("**/api/family/shares/sample-pack");
    await page.click('[data-action="close-detail"]');
    await page.waitForFunction(() => !document.querySelector(".modal-card"));

    // P0-08: Sign-out confirmation cancel does NOT sign out; failed /api/auth/signOut does NOT reload
    await page.click('[data-action="nav-mine"]');
    await page.click('[data-action="open-settings"]');
    await page.waitForSelector('[data-action="signout"]');
    let signOutFailHits = 0;
    await page.route("**/api/auth/signOut", async (route) => {
      signOutFailHits++;
      await route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"server_error"}' });
    });
    await page.click('[data-action="signout"]');
    await page.waitForSelector(".confirm-backdrop");
    await page.click('[data-action="confirm-dialog-cancel"]');
    await page.waitForFunction(() => !document.querySelector(".confirm-backdrop"));
    assert.equal(signOutFailHits, 0, "P0-08: Canceling sign-out confirmation must not call /api/auth/signOut");

    await page.evaluate(() => { window.__NO_RELOAD_SENTINEL__ = "stayed"; });
    await page.click('[data-action="signout"]');
    await page.waitForSelector('[data-action="confirm-dialog-ok"]');
    await page.click('[data-action="confirm-dialog-ok"]');
    await page.waitForFunction(() => (document.querySelector(".toast")?.textContent || "").includes("退出登录失败"));
    assert.equal(signOutFailHits, 1, "P0-08: Confirmed sign-out must call /api/auth/signOut");
    assert.equal(await page.evaluate(() => window.__NO_RELOAD_SENTINEL__), "stayed", "P0-08: Failed /api/auth/signOut must NOT reload page");

    assert.deepEqual(errors, [], `JS errors in Scenario 9A: ${errors.join("; ")}`);
    await bctxWeb.close();

    // 9B: P0-05 Boot failure, 200 malformed JSON/shape, detail malformed JSON, and headers-arrived body-stalled timeout!
    const bctxErr = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await mockAvatars(bctxErr);
    await bctxErr.addCookies([
      { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
    ]);
    await bctxErr.addInitScript(`
      // Simulate older WebView without AbortSignal.timeout + clamp 15s request timeout to 250ms for stalled-body test
      if (typeof AbortSignal !== "undefined") {
        try { Object.defineProperty(AbortSignal, "timeout", { value: undefined, configurable: true }); } catch (_e) {}
      }
      const origSetTimeout = window.setTimeout;
      window.setTimeout = function (fn, ms, ...rest) {
        const clamped = typeof ms === "number" && ms >= 10000 ? 250 : ms;
        return origSetTimeout.call(window, fn, clamped, ...rest);
      };
      // Support stalling response body AFTER headers arrive (200 OK) when flagged
      window.__STALL_STORE_BODY_ONCE__ = true;
      const origFetch = window.fetch;
      window.fetch = async function (input, init) {
        const url = typeof input === "string" ? input : (input && input.url) || "";
        if (url.includes("/api/family/store") && window.__STALL_STORE_BODY_ONCE__) {
          window.__STALL_STORE_BODY_ONCE__ = false;
          const sig = init && init.signal;
          const stalledStream = new ReadableStream({
            start(controller) {
              if (sig) {
                sig.addEventListener("abort", () => {
                  try { controller.error(sig.reason || new DOMException("Timed out", "TimeoutError")); } catch (_e) {}
                });
              }
            }
          });
          return new Response(stalledStream, { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return origFetch.apply(this, arguments);
      };
    `);
    const pageErr = await bctxErr.newPage();
    const errPageErrors = [];
    pageErr.on("pageerror", (e) => errPageErrors.push(e.message));
    let failMeOnce = true;
    await pageErr.route("**/api/family/me", async (route) => {
      if (failMeOnce) {
        failMeOnce = false;
        return route.fulfill({ status: 502, contentType: "text/html", body: "Bad Gateway" });
      }
      return route.continue();
    });
    let storeMode = "malformed-200";
    await pageErr.route("**/api/family/store", async (route) => {
      if (storeMode === "malformed-200") {
        storeMode = "bad-json-200";
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ unexpected: true }) });
      }
      if (storeMode === "bad-json-200") {
        storeMode = "ok";
        return route.fulfill({ status: 200, contentType: "application/json", body: "<<<not-json>>>" });
      }
      return route.continue();
    });
    await pageErr.goto(ctx.baseUrl, { waitUntil: "networkidle" });
    await pageErr.waitForSelector('[data-action="retry-bootstrap"]');
    // First retry hits stalled response body AFTER 200 headers arrived -> MUST time out into retryable error state!
    await pageErr.click('[data-action="retry-bootstrap"]');
    await pageErr.waitForSelector('[data-state="load-error"] [data-action="retry-hub-lists"]', { timeout: 5000 });
    assert.ok(
      (await pageErr.textContent('[data-state="load-error"]')).includes("超时"),
      "P0-05: Stalled response body after 200 headers MUST time out into retryable error state"
    );
    // Second retry hits 200 with missing items array -> MUST enter error state (NOT fake empty list!)
    await pageErr.click('[data-action="retry-hub-lists"]');
    await pageErr.waitForFunction(() => (document.querySelector('[data-state="load-error"]')?.textContent || "").includes("格式异常"), { timeout: 5000 });
    // Third retry hits 200 with invalid JSON -> MUST enter error state!
    await pageErr.click('[data-action="retry-hub-lists"]');
    await pageErr.waitForSelector('[data-state="load-error"] [data-action="retry-hub-lists"]');
    // Fourth retry succeeds -> renders store cards
    await pageErr.click('[data-action="retry-hub-lists"]');
    await pageErr.waitForSelector(".store-card");

    // Detail modal 200 invalid JSON -> MUST NOT throw unhandled pageerror; MUST render retryable detail error card and recover on retry!
    let badDetailOnce = true;
    await pageErr.route("**/api/family/shares/preview-pack", async (route) => {
      if (badDetailOnce) {
        badDetailOnce = false;
        return route.fulfill({ status: 200, contentType: "application/json", body: "{broken-json" });
      }
      return route.continue();
    });
    await pageErr.click('.store-card .card-title[data-id="preview-pack"]');
    await pageErr.waitForSelector('[data-state="detail-load-error"] [data-action="retry-detail-modal"]');
    await pageErr.click('[data-action="retry-detail-modal"]');
    await pageErr.waitForSelector(".modal-card .detail-content");
    assert.deepEqual(errPageErrors, [], `P0-05: Malformed JSON / stalled body must not cause unhandled pageerror: ${errPageErrors.join("; ")}`);
    await bctxErr.close();

    // 9B2: P0-03 maxSize client-side guard rejects oversized file before hitting /api/shares
    const bctxMax = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await mockAvatars(bctxMax);
    await bctxMax.addCookies([
      { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
    ]);
    const pageMax = await bctxMax.newPage();
    let maxSizePostHits = 0;
    await pageMax.route("**/api/family/me", async (route) => {
      const resp = await route.fetch();
      const body = await resp.json();
      body.maxSize = 10; // 10 bytes cap
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    });
    await pageMax.route("**/api/shares", (route) => {
      maxSizePostHits++;
      return route.fulfill({ status: 201, contentType: "application/json", body: '{"id":"should-not-happen"}' });
    });
    await pageMax.goto(ctx.baseUrl, { waitUntil: "networkidle" });
    await pageMax.click('.topbar .topbar-upload-btn[data-action="open-upload"]');
    await pageMax.waitForSelector("#upload-dropzone");
    await pageMax.setInputFiles("#upload-file-input", {
      name: "too-big.bin",
      mimeType: "application/octet-stream",
      buffer: Buffer.alloc(64, 65),
    });
    await pageMax.waitForFunction(() => (document.querySelector(".toast")?.textContent || "").includes("超过单次上传上限"));
    assert.equal(await pageMax.locator('[data-action="remove-upload-file"]').count(), 0, "P0-03: Oversized file must not be added to upload list");
    assert.equal(maxSizePostHits, 0, "P0-03: Oversized file must never trigger POST /api/shares");
    await bctxMax.close();

    // 9C: P0-02 Android back key (busy upload stays open, non-store tab returns to store) + P0-06 update progress local DOM + P0-12 capability negotiation, strict batchId/receipt & legacy conservative path
    const bctxAnd = await browser.newContext({
      viewport: { width: 390, height: 844 },
      userAgent: "Mozilla/5.0 (Linux; Android 14) FamilyHubAndroid/2.3.2",
    });
    await mockAvatars(bctxAnd);
    await bctxAnd.addCookies([
      { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
    ]);
    await bctxAnd.addInitScript(makeHardenedNativeChannelScript("2.3.2"));
    await bctxAnd.addInitScript(`
      window.__SHARE_QUEUE__ = [
        { batchId: "batch-short-1", items: [{ name: "broken.bin", mime: "application/octet-stream", size: 20, data: "12345" }] }
      ];
      window.__CLEARED_BATCHES__ = [];
      window.__FAIL_NEXT_CLEAR_RECEIPT__ = false;
      window.__HOLD_NEXT_CHUNK__ = false;
      window.__CHUNK_RESOLVER__ = null;
      const __extraListeners = [];
      const origAdd = window.FamilyHubNativeChannel.addEventListener;
      window.FamilyHubNativeChannel.addEventListener = (type, fn) => {
        if (type === "message" && typeof fn === "function") __extraListeners.push(fn);
        return origAdd(type, fn);
      };
      const origPost = window.FamilyHubNativeChannel.postMessage;
      window.FamilyHubNativeChannel.postMessage = (raw) => {
        const req = JSON.parse(raw || "{}");
        const reply = (ok, result, error) => {
          const payload = JSON.stringify({ id: req.id, ok, result, error });
          queueMicrotask(() => {
            const ev = { data: payload };
            if (typeof window.FamilyHubNativeChannel.onmessage === "function") window.FamilyHubNativeChannel.onmessage(ev);
            for (const fn of __extraListeners) fn(ev);
          });
        };
        if (req.method === "getBridgeCapabilities") {
          return reply(true, JSON.stringify({
            protocolVersion: 2,
            appVersion: "2.3.2",
            appVersionCode: 8,
            sharedFileBatchId: true,
            sharedFileClearReceipt: true,
          }));
        }
        if (req.method === "getPendingSharedFiles") {
          const head = window.__SHARE_QUEUE__[0];
          if (!head) return reply(true, "[]");
          return reply(true, JSON.stringify(head.items.map((it) => ({
            batchId: head.batchId,
            name: it.name,
            mime: it.mime,
            size: it.size,
          }))));
        }
        if (req.method === "readSharedFileChunk") {
          const batch = window.__SHARE_QUEUE__.find((b) => b.batchId === req.args.batchId);
          const item = batch && batch.items[req.args.index];
          const doReply = () => {
            if (!item || req.args.offset > 0) return reply(true, "");
            return reply(true, btoa(item.data));
          };
          if (window.__HOLD_NEXT_CHUNK__) {
            window.__HOLD_NEXT_CHUNK__ = false;
            window.__CHUNK_RESOLVER__ = doReply;
            return;
          }
          return doReply();
        }
        if (req.method === "clearPendingSharedFiles") {
          const bid = (req.args && req.args.batchId) || "";
          if (window.__FAIL_NEXT_CLEAR_RECEIPT__ === "bad_type") {
            window.__FAIL_NEXT_CLEAR_RECEIPT__ = false;
            return reply(true, JSON.stringify({ ok: true, cleared: true, batchId: bid, removedCount: "1", remainingBatches: 0 }));
          }
          if (window.__FAIL_NEXT_CLEAR_RECEIPT__) {
            window.__FAIL_NEXT_CLEAR_RECEIPT__ = false;
            return reply(true, JSON.stringify({ ok: true, cleared: false, batchId: bid, removedCount: 0, remainingBatches: window.__SHARE_QUEUE__.length }));
          }
          const idx = window.__SHARE_QUEUE__.findIndex((b) => b.batchId === bid);
          if (idx >= 0) {
            const removed = window.__SHARE_QUEUE__.splice(idx, 1)[0];
            window.__CLEARED_BATCHES__.push(bid);
            return reply(true, JSON.stringify({
              ok: true,
              cleared: true,
              batchId: bid,
              removedCount: removed.items.length,
              remainingBatches: window.__SHARE_QUEUE__.length,
            }));
          }
          return reply(true, JSON.stringify({ ok: true, cleared: false, batchId: bid, removedCount: 0, remainingBatches: window.__SHARE_QUEUE__.length }));
        }
        return origPost(raw);
      };
    `);
    const pageAnd = await bctxAnd.newPage();
    let maxSizeOverrideAnd = null;
    await pageAnd.route("**/api/family/me", async (route) => {
      const resp = await route.fetch();
      const body = await resp.json();
      if (maxSizeOverrideAnd !== null) body.maxSize = maxSizeOverrideAnd;
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    });
    maxSizeOverrideAnd = 12; // 12 bytes cap for P0-12 oversize queue-preservation test
    await pageAnd.goto(ctx.baseUrl, { waitUntil: "networkidle" });
    await pageAnd.waitForSelector("#store-search");

    // P0-12 (1): short-read MUST NOT clear native queue and MUST expose explicit retry button
    assert.deepEqual(await pageAnd.evaluate(() => window.__CLEARED_BATCHES__), [], "P0-12: Short read must NOT clear native pending share queue");
    assert.equal(await pageAnd.locator('[data-action="submit-upload"]').count(), 0, "P0-12: Short read must not open truncated file in upload modal");
    assert.equal(await pageAnd.locator('[data-action="retry-pending-share"]').count(), 1, "P0-12: Short read must expose explicit retry button");

    // P0-12 (2): Consecutive 2 batches queued back-to-back -> first fits (5B + 6B = 11B <= 12B), BOTH consumed & cleared in order!
    await pageAnd.evaluate(() => {
      window.__SHARE_QUEUE__ = [
        { batchId: "batch-good-1", items: [{ name: "first.txt", mime: "text/plain", size: 5, data: "hello" }] },
        { batchId: "batch-good-2", items: [{ name: "second.txt", mime: "text/plain", size: 6, data: "second" }] },
      ];
    });
    await pageAnd.click('[data-action="retry-pending-share"]');
    await pageAnd.waitForFunction(() => document.querySelectorAll('[data-action="remove-upload-file"]').length === 2);
    assert.deepEqual(
      await pageAnd.evaluate(() => window.__CLEARED_BATCHES__),
      ["batch-good-1", "batch-good-2"],
      "P0-12: Two consecutive queued batches must both be imported and cleared in exact batchId order"
    );

    // P0-12 (3): Oversize batch (11B existing + 5B new = 16B > 12B cap) -> MUST preserve native queue & NOT clear it!
    await pageAnd.fill("#up-title", "保留草稿标题");
    await pageAnd.evaluate(() => {
      window.__SHARE_QUEUE__ = [
        { batchId: "batch-over-3", items: [{ name: "third.txt", mime: "text/plain", size: 5, data: "third" }] },
      ];
      window.__onAndroidShareReceived__();
    });
    await pageAnd.waitForSelector('.pending-share-retry-notice[data-reason="oversize"] [data-action="retry-pending-share"]');
    assert.deepEqual(
      await pageAnd.evaluate(() => window.__CLEARED_BATCHES__),
      ["batch-good-1", "batch-good-2"],
      "P0-12: Oversize batch MUST NOT be cleared from native queue before acceptance!"
    );
    assert.equal(await pageAnd.inputValue("#up-title"), "保留草稿标题", "P0-12: Oversize rejection must preserve existing draft title");

    // Remove one file (6B) so 5B + 5B = 10B <= 12B, then test P0-12 (4): concurrent upload submission DURING chunk read!
    await pageAnd.locator('[data-action="remove-upload-file"]').nth(1).click();
    await pageAnd.waitForFunction(() => document.querySelectorAll('[data-action="remove-upload-file"]').length === 1);

    let holdBusyUploadResolve = null;
    await pageAnd.route("**/api/shares", async (route) => {
      if (route.request().method() === "POST") {
        const body = JSON.parse(route.request().postData() || "{}");
        return route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ id: body.id }) });
      }
      return route.continue();
    });
    await pageAnd.route("**/api/shares/*/files*", async (route) => {
      await new Promise((r) => { holdBusyUploadResolve = r; });
      try { await route.abort("aborted"); } catch {}
    });
    await pageAnd.route("**/api/shares/*", async (route) => {
      if (route.request().method() === "DELETE") {
        return route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
      }
      return route.continue();
    });

    // Hold chunk read mid-flight -> start uploading existing draft -> release chunk read!
    await pageAnd.evaluate(() => { window.__HOLD_NEXT_CHUNK__ = true; });
    await pageAnd.click('[data-action="retry-pending-share"]');
    await pageAnd.waitForFunction(() => typeof window.__CHUNK_RESOLVER__ === "function");
    await pageAnd.click('[data-action="submit-upload"]');
    await pageAnd.waitForSelector('[data-action="abort-upload"]');
    await pageAnd.evaluate(() => { window.__CHUNK_RESOLVER__(); });
    await pageAnd.waitForSelector('.pending-share-retry-notice[data-reason="busy"]');
    assert.equal(
      await pageAnd.locator('[data-action="remove-upload-file"]').count(),
      1,
      "P0-12: Concurrent upload submission during share read MUST NOT reset upload form or wipe active uploadFiles!"
    );
    assert.deepEqual(
      await pageAnd.evaluate(() => window.__CLEARED_BATCHES__),
      ["batch-good-1", "batch-good-2"],
      "P0-12: Batch read during concurrent upload MUST stay retained in native queue!"
    );

    // P0-02 Android back key during active upload (uploadBusy === true) MUST return true & toast without closing modal
    const backWhileBusy = await pageAnd.evaluate(() => window.__handleAndroidBack__());
    assert.equal(backWhileBusy, true, "P0-02: Android back during uploadBusy MUST return true");
    await pageAnd.waitForFunction(() => (document.querySelector(".toast")?.textContent || "").includes("正在上传中"));
    assert.equal(await pageAnd.locator('[data-action="abort-upload"]').count(), 1, "P0-02: Upload modal must stay open during busy back press");
    await pageAnd.click('[data-action="abort-upload"]');
    if (holdBusyUploadResolve) holdBusyUploadResolve();
    await pageAnd.waitForFunction(() => !document.querySelector('[data-action="abort-upload"]'), { timeout: 5000 });

    // Now that upload is no longer busy, test R3 P0-12 unconfirmed clear receipt (BOTH cleared:false AND bad field type removedCount:"1"):
    // Retrying an ALREADY-IMPORTED batch MUST NEVER duplicate files in draft (NO manual file removal!) and MUST NOT hit oversize cap (10B+5B>12B)!
    await pageAnd.evaluate(() => { window.__FAIL_NEXT_CLEAR_RECEIPT__ = true; });
    await pageAnd.click('[data-action="retry-pending-share"]');
    await pageAnd.waitForSelector('.pending-share-retry-notice[data-reason="clear_unconfirmed"]');
    assert.equal(await pageAnd.locator('[data-action="remove-upload-file"]').count(), 2, "R3 P0-12: Batch imported once (total 2 files)");
    assert.deepEqual(
      await pageAnd.evaluate(() => window.__CLEARED_BATCHES__),
      ["batch-good-1", "batch-good-2"],
      "R3 P0-12: Unconfirmed clear receipt MUST NOT assume batch was cleared"
    );
    // Retry #1 returns bad receipt field type (removedCount: "1" string instead of integer) -> still rejected, STILL 2 files (zero duplication)!
    await pageAnd.evaluate(() => { window.__FAIL_NEXT_CLEAR_RECEIPT__ = "bad_type"; });
    await pageAnd.click('[data-action="retry-pending-share"]');
    await pageAnd.waitForSelector('.pending-share-retry-notice[data-reason="clear_unconfirmed"]');
    assert.equal(await pageAnd.locator('[data-action="remove-upload-file"]').count(), 2, "R3 P0-12: Retry after invalid receipt type MUST NOT duplicate already-imported files!");
    // Retry #2 succeeds with valid receipt -> clears batch-over-3 WITHOUT duplicating files and WITHOUT needing manual removal!
    await pageAnd.click('[data-action="retry-pending-share"]');
    await pageAnd.waitForFunction(() => !document.querySelector('.pending-share-retry-notice'));
    assert.equal(await pageAnd.locator('[data-action="remove-upload-file"]').count(), 2, "R3 P0-12: Confirmed clear retry must keep exact 2 files with ZERO duplicates");
    assert.deepEqual(
      await pageAnd.evaluate(() => window.__CLEARED_BATCHES__),
      ["batch-good-1", "batch-good-2", "batch-over-3"],
      "R3 P0-12: Retry after unconfirmed clear must complete batch-over-3 cleanup cleanly"
    );
    await pageAnd.click('[data-action="close-upload"]');
    await pageAnd.waitForSelector('[data-action="confirm-dialog-ok"]');
    await pageAnd.click('[data-action="confirm-dialog-ok"]');
    await pageAnd.waitForFunction(() => !document.querySelector('[data-action="submit-upload"]'));

    // P0-02 Android back key: Mine tab -> returns true and switches to Store -> Store returns false
    await pageAnd.click('[data-action="nav-mine"]');
    await pageAnd.waitForSelector(".account-profile-card");
    const backFromMine = await pageAnd.evaluate(() => window.__handleAndroidBack__());
    assert.equal(backFromMine, true, "P0-02: Android back on non-store tab must return true and switch to store");
    await pageAnd.waitForSelector("#store-search");
    const backFromStore = await pageAnd.evaluate(() => window.__handleAndroidBack__());
    assert.equal(backFromStore, false, "P0-02: Android back on store tab with no overlays should return false");

    // P0-06 App update progress updates in-place without rebuilding #store-search
    await pageAnd.evaluate(() => {
      const inp = document.getElementById("store-search");
      if (inp) {
        inp.setAttribute("data-search-sentinel", "alive");
        inp.focus();
      }
      window.__onAppUpdateProgress__({ percent: 42, status: "下载中 42%", error: "", downloading: true });
    });
    const searchSurvivedUpdate = await pageAnd.evaluate(() => {
      const inp = document.getElementById("store-search");
      return Boolean(inp && inp.getAttribute("data-search-sentinel") === "alive" && document.activeElement === inp);
    });
    assert.equal(searchSurvivedUpdate, true, "P0-06: __onAppUpdateProgress__ must update locally without rebuilding #store-search or stealing focus");
    await bctxAnd.close();

    // 9C2: [R2 P0-12] Legacy v2.3.1 client (no getBridgeCapabilities, no batchId) MUST walk conservative path and NEVER call clearPendingSharedFiles!
    const bctxLegacyShare = await browser.newContext({
      viewport: { width: 390, height: 844 },
      userAgent: "Mozilla/5.0 (Linux; Android 14) FamilyHubAndroid/2.3.1",
    });
    await mockAvatars(bctxLegacyShare);
    await bctxLegacyShare.addCookies([
      { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
    ]);
    await bctxLegacyShare.addInitScript(makeHardenedNativeChannelScript("2.3.1"));
    await bctxLegacyShare.addInitScript(`
      window.__LEGACY_CLEAR_CALLS__ = 0;
      const __legListeners = [];
      const origAddL = window.FamilyHubNativeChannel.addEventListener;
      window.FamilyHubNativeChannel.addEventListener = (type, fn) => {
        if (type === "message" && typeof fn === "function") __legListeners.push(fn);
        return origAddL(type, fn);
      };
      const origPostL = window.FamilyHubNativeChannel.postMessage;
      window.FamilyHubNativeChannel.postMessage = (raw) => {
        const req = JSON.parse(raw || "{}");
        const reply = (ok, result, error) => {
          const payload = JSON.stringify({ id: req.id, ok, result, error });
          queueMicrotask(() => {
            const ev = { data: payload };
            if (typeof window.FamilyHubNativeChannel.onmessage === "function") window.FamilyHubNativeChannel.onmessage(ev);
            for (const fn of __legListeners) fn(ev);
          });
        };
        if (req.method === "getBridgeCapabilities") {
          return reply(false, null, "unknown_method");
        }
        if (req.method === "getPendingSharedFiles") {
          return reply(true, JSON.stringify([{ name: "legacy-share.txt", mime: "text/plain", size: 6 }]));
        }
        if (req.method === "readSharedFileChunk") {
          if (req.args && req.args.offset > 0) return reply(true, "");
          return reply(true, btoa("legacy"));
        }
        if (req.method === "clearPendingSharedFiles") {
          window.__LEGACY_CLEAR_CALLS__++;
          return reply(true, true);
        }
        return origPostL(raw);
      };
    `);
    const pageLegacyShare = await bctxLegacyShare.newPage();
    await pageLegacyShare.goto(ctx.baseUrl, { waitUntil: "networkidle" });
    await pageLegacyShare.waitForSelector('[data-action="remove-upload-file"]');
    assert.equal(await pageLegacyShare.locator('[data-action="remove-upload-file"]').count(), 1, "R2 P0-12: Legacy v2.3.1 client must still import shared file into draft");
    assert.equal(
      await pageLegacyShare.evaluate(() => window.__LEGACY_CLEAR_CALLS__),
      0,
      "R2 P0-12: Legacy v2.3.1 client without batchId MUST NEVER call clearPendingSharedFiles!"
    );
    await bctxLegacyShare.close();

    // 9C2b: [R3 P0-12] Partial capability client (sharedFileBatchId:true, sharedFileClearReceipt:false) MUST NOT call clearPendingSharedFiles!
    const bctxPartialCap = await browser.newContext({
      viewport: { width: 390, height: 844 },
      userAgent: "Mozilla/5.0 (Linux; Android 14) FamilyHubAndroid/2.3.2",
    });
    await mockAvatars(bctxPartialCap);
    await bctxPartialCap.addCookies([
      { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
    ]);
    await bctxPartialCap.addInitScript(makeHardenedNativeChannelScript("2.3.2"));
    await bctxPartialCap.addInitScript(`
      window.__PARTIAL_CLEAR_CALLS__ = 0;
      const __pListeners = [];
      const origAddP = window.FamilyHubNativeChannel.addEventListener;
      window.FamilyHubNativeChannel.addEventListener = (type, fn) => {
        if (type === "message" && typeof fn === "function") __pListeners.push(fn);
        return origAddP(type, fn);
      };
      const origPostP = window.FamilyHubNativeChannel.postMessage;
      window.FamilyHubNativeChannel.postMessage = (raw) => {
        const req = JSON.parse(raw || "{}");
        const reply = (ok, result, error) => {
          const payload = JSON.stringify({ id: req.id, ok, result, error });
          queueMicrotask(() => {
            const ev = { data: payload };
            if (typeof window.FamilyHubNativeChannel.onmessage === "function") window.FamilyHubNativeChannel.onmessage(ev);
            for (const fn of __pListeners) fn(ev);
          });
        };
        if (req.method === "getBridgeCapabilities") {
          return reply(true, JSON.stringify({ protocolVersion: 2, sharedFileBatchId: true, sharedFileClearReceipt: false }));
        }
        if (req.method === "getPendingSharedFiles") {
          return reply(true, JSON.stringify([{ batchId: "b-partial-1", name: "partial.txt", mime: "text/plain", size: 4 }]));
        }
        if (req.method === "readSharedFileChunk") {
          return reply(true, req.args && req.args.offset > 0 ? "" : btoa("abcd"));
        }
        if (req.method === "clearPendingSharedFiles") {
          window.__PARTIAL_CLEAR_CALLS__++;
          return reply(true, true);
        }
        return origPostP(raw);
      };
    `);
    const pagePartialCap = await bctxPartialCap.newPage();
    await pagePartialCap.goto(ctx.baseUrl, { waitUntil: "networkidle" });
    await pagePartialCap.waitForSelector('[data-action="remove-upload-file"]');
    assert.equal(await pagePartialCap.locator('[data-action="remove-upload-file"]').count(), 1);
    assert.equal(
      await pagePartialCap.evaluate(() => window.__PARTIAL_CLEAR_CALLS__),
      0,
      "R3 P0-12: MUST NOT call clearPendingSharedFiles unless BOTH sharedFileBatchId AND sharedFileClearReceipt are negotiated"
    );
    await bctxPartialCap.close();

    // 9C3: [R2+R3 P0-05] Malformed items (null, primitive, missing id, valid id missing nested creator/files/openPath) AND malformed photo continuation page!
    const bctxP05 = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await mockAvatars(bctxP05);
    await bctxP05.addCookies([
      { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
    ]);
    const pageP05 = await bctxP05.newPage();
    const p05Errors = [];
    pageP05.on("pageerror", (e) => p05Errors.push(e.message));
    let p05Mode = "null-item";
    await pageP05.route("**/api/family/store", async (route) => {
      if (p05Mode === "null-item") {
        return route.fulfill({ status: 200, contentType: "application/json", body: '{"items":[null]}' });
      }
      if (p05Mode === "non-object-item") {
        return route.fulfill({ status: 200, contentType: "application/json", body: '{"items":["bad-string", 123]}' });
      }
      if (p05Mode === "missing-id") {
        return route.fulfill({ status: 200, contentType: "application/json", body: '{"items":[{}]}' });
      }
      if (p05Mode === "missing-creator") {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ items: [{ id: "valid-id-1", name: "Broken Share", visibility: "family", files: [] }] }),
        });
      }
      if (p05Mode === "missing-files") {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            items: [{ id: "valid-id-2", name: "No Files Array", visibility: "family", creator: { displayName: "owner" } }],
          }),
        });
      }
      if (p05Mode === "bad-artifact") {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            items: [{ itemType: "artifact", id: "artifact:bad", name: "No OpenPath", visibility: "family", creator: { displayName: "owner" } }],
          }),
        });
      }
      return route.continue();
    });
    let photoContMode = "malformed";
    const photoContRequestedBuckets = [];
    await pageP05.route("**/api/family/photos/timeline*", async (route) => {
      const u = new URL(route.request().url());
      const bucket = u.searchParams.get("bucket");
      if (!bucket) {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            connected: true,
            totalCount: 2,
            buckets: ["2026-04-01", "2026-03-01", "2026-02-01", "2026-01-01"],
            loadedBuckets: ["2026-04-01"],
            hasMore: true,
            nextBucket: "2026-03-01",
            nextOffset: 0,
            items: [
              {
                id: "p05-img-1",
                type: "IMAGE",
                fileCreatedAt: "2026-04-01T10:00:00Z",
                thumbUrl: "/assets/family/icons/icon-192.png",
                viewUrl: "/assets/family/icons/icon-192.png",
                downloadUrl: "/assets/family/icons/icon-192.png",
              },
            ],
          }),
        });
      }
      photoContRequestedBuckets.push(bucket);
      const validItem2 = {
        id: "p05-img-2",
        type: "IMAGE",
        fileCreatedAt: "2026-03-15T10:00:00Z",
        thumbUrl: "/assets/family/icons/icon-192.png",
        viewUrl: "/assets/family/icons/icon-192.png",
        downloadUrl: "/assets/family/icons/icon-192.png",
      };
      if (photoContMode === "malformed") {
        // Contains a valid-id record missing thumbUrl/viewUrl/downloadUrl AND tries to consume nextBucket -> null!
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            connected: true,
            totalCount: 2,
            loadedBuckets: ["2026-03-01"],
            hasMore: false,
            nextBucket: null,
            nextOffset: 0,
            items: [{ id: "p05-broken-2", type: "IMAGE" }],
          }),
        });
      }
      if (photoContMode === "missing-cursor") {
        // Truncated continuation omitting hasMore/nextBucket/nextOffset -> MUST NOT silently normalize to end-of-list!
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            connected: true,
            totalCount: 2,
            loadedBuckets: ["2026-03-01"],
            items: [validItem2],
          }),
        });
      }
      if (photoContMode === "contradictory-true-null") {
        // hasMore === true but nextBucket === null -> MUST enter retryable error without mutating list/cursor!
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            connected: true,
            totalCount: 2,
            loadedBuckets: ["2026-03-01"],
            hasMore: true,
            nextBucket: null,
            nextOffset: 0,
            items: [validItem2],
          }),
        });
      }
      if (photoContMode === "contradictory-false-bucket") {
        // hasMore === false but nextBucket is non-null -> MUST enter retryable error!
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            connected: true,
            totalCount: 2,
            loadedBuckets: ["2026-03-01"],
            hasMore: false,
            nextBucket: "2026-02-01",
            nextOffset: 0,
            items: [validItem2],
          }),
        });
      }
      if (photoContMode === "stalled-cursor") {
        // hasMore === true with same bucket & non-advancing offset=0 -> MUST enter retryable error!
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            connected: true,
            totalCount: 2,
            loadedBuckets: [],
            hasMore: true,
            nextBucket: "2026-03-01",
            nextOffset: 0,
            items: [validItem2],
          }),
        });
      }
      if (photoContMode === "regressed-cursor") {
        // hasMore === true jumping backwards to already-loaded bucket 2026-04-01 -> MUST enter retryable error!
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            connected: true,
            totalCount: 2,
            loadedBuckets: ["2026-03-01"],
            hasMore: true,
            nextBucket: "2026-04-01",
            nextOffset: 0,
            items: [validItem2],
          }),
        });
      }
      if (photoContMode === "illegal-bucket") {
        // Non-YYYY-MM-DD bucket string -> MUST reject and preserve list + original cursor!
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            connected: true,
            totalCount: 2,
            loadedBuckets: ["2026-03-01"],
            hasMore: true,
            nextBucket: "not-a-bucket!",
            nextOffset: 0,
            items: [validItem2],
          }),
        });
      }
      if (photoContMode === "unknown-bucket") {
        // Valid YYYY-MM-DD syntax, but NOT in trusted initial buckets order -> MUST reject!
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            connected: true,
            totalCount: 2,
            loadedBuckets: ["2026-03-01"],
            hasMore: true,
            nextBucket: "2025-01-01",
            nextOffset: 0,
            items: [validItem2],
          }),
        });
      }
      if (photoContMode === "reordered-buckets") {
        // Response attempts to reorder buckets so 2026-04-01 appears after 2026-03-01 -> MUST reject!
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            connected: true,
            totalCount: 2,
            buckets: ["2026-03-01", "2026-04-01", "2026-02-01"],
            loadedBuckets: ["2026-03-01"],
            hasMore: true,
            nextBucket: "2026-04-01",
            nextOffset: 0,
            items: [validItem2],
          }),
        });
      }
      if (photoContMode === "unsafe-offset") {
        // Non-safe integer offset (> Number.MAX_SAFE_INTEGER) -> MUST reject!
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            connected: true,
            totalCount: 2,
            loadedBuckets: [],
            hasMore: true,
            nextBucket: "2026-03-01",
            nextOffset: 9007199254740992,
            items: [validItem2],
          }),
        });
      }
      if (photoContMode === "oversize-offset") {
        // Offset exceeding server MAX_PHOTO_TIMELINE_OFFSET (1000000) -> MUST reject!
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            connected: true,
            totalCount: 2,
            buckets: ["2026-04-01", "2026-03-01", "2026-02-01"],
            loadedBuckets: [],
            hasMore: true,
            nextBucket: "2026-03-01",
            nextOffset: 1000001,
            items: [validItem2],
          }),
        });
      }
      if (photoContMode === "missing-target-bucket-has-older") {
        // Synthetic HTTP 200 hasMore=false when target 2026-03-01 disappeared while older 2026-02-01 still exists -> MUST reject!
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            connected: true,
            totalCount: 2,
            buckets: ["2026-04-01", "2026-02-01"],
            loadedBuckets: [],
            hasMore: false,
            nextBucket: null,
            nextOffset: 0,
            items: [],
          }),
        });
      }
      if (photoContMode === "premature-exhaustion-has-older") {
        // Claims hasMore=false after loading 2026-03-01 while older 2026-02-01 still remains in buckets -> MUST reject!
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            connected: true,
            totalCount: 2,
            buckets: ["2026-04-01", "2026-03-01", "2026-02-01"],
            loadedBuckets: ["2026-03-01"],
            hasMore: false,
            nextBucket: null,
            nextOffset: 0,
            items: [validItem2],
          }),
        });
      }
      if (photoContMode === "empty-buckets-false") {
        // Normalized empty buckets claiming hasMore=false -> MUST reject!
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            connected: true,
            totalCount: 0,
            buckets: [],
            loadedBuckets: [],
            hasMore: false,
            nextBucket: null,
            nextOffset: 0,
            items: [],
          }),
        });
      }
      if (photoContMode === "missing-buckets-array") {
        // Omits buckets array on continuation claiming hasMore=false -> MUST reject!
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            connected: true,
            totalCount: 2,
            loadedBuckets: ["2026-03-01"],
            hasMore: false,
            nextBucket: null,
            nextOffset: 0,
            items: [validItem2],
          }),
        });
      }
      if (photoContMode === "skipped-middle-bucket") {
        // [Codex R1 Major] Known tail is [2026-03-01, 2026-02-01, 2026-01-01], but loadedBuckets skips 2026-02-01!
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            connected: true,
            totalCount: 2,
            buckets: ["2026-04-01", "2026-03-01", "2026-02-01", "2026-01-01"],
            loadedBuckets: ["2026-03-01", "2026-01-01"],
            hasMore: false,
            nextBucket: null,
            nextOffset: 0,
            items: [validItem2],
          }),
        });
      }
      if (photoContMode === "omitted-known-tail") {
        // [Codex R1 Major] Response shrinks buckets catalog to drop previously known tail 2026-02-01 & 2026-01-01!
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            connected: true,
            totalCount: 2,
            buckets: ["2026-04-01", "2026-03-01"],
            loadedBuckets: ["2026-03-01"],
            hasMore: false,
            nextBucket: null,
            nextOffset: 0,
            items: [validItem2],
          }),
        });
      }
      if (photoContMode === "omitted-known-middle-in-buckets") {
        // [Codex R1 Major] Response omits previously known middle bucket 2026-02-01 from buckets array!
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            connected: true,
            totalCount: 2,
            buckets: ["2026-04-01", "2026-03-01", "2026-01-01"],
            loadedBuckets: ["2026-03-01", "2026-01-01"],
            hasMore: false,
            nextBucket: null,
            nextOffset: 0,
            items: [validItem2],
          }),
        });
      }
      if (photoContMode === "skipped-middle-bucket-has-more") {
        // [Codex R1 Major] Cross-bucket hasMore=true advances to 2026-01-01 while skipping 2026-02-01!
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            connected: true,
            totalCount: 2,
            buckets: ["2026-04-01", "2026-03-01", "2026-02-01", "2026-01-01"],
            loadedBuckets: ["2026-03-01"],
            hasMore: true,
            nextBucket: "2026-01-01",
            nextOffset: 0,
            items: [validItem2],
          }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          connected: true,
          totalCount: 2,
          buckets: ["2026-04-01", "2026-03-01", "2026-02-01", "2026-01-01"],
          loadedBuckets: ["2026-03-01", "2026-02-01", "2026-01-01"],
          hasMore: false,
          nextBucket: null,
          nextOffset: 0,
          items: [validItem2],
        }),
      });
    });

    await pageP05.goto(ctx.baseUrl, { waitUntil: "networkidle" });
    await pageP05.waitForSelector('#store-results [data-state="load-error"] [data-action="retry-hub-lists"]');
    for (const nextMode of ["non-object-item", "missing-id", "missing-creator", "missing-files", "bad-artifact"]) {
      p05Mode = nextMode;
      await pageP05.click('[data-action="retry-hub-lists"]');
      await pageP05.waitForSelector('#store-results [data-state="load-error"] [data-action="retry-hub-lists"]');
    }
    p05Mode = "valid";
    await pageP05.click('[data-action="retry-hub-lists"]');
    await pageP05.waitForSelector('.store-card .card-title[data-id="sample-pack"]');

    // Cloud Photos continuation page malformed / missing-cursor / contradictory-cursor / non-advancing-cursor /
    // illegal-bucket / unknown-bucket / reordered-buckets / unsafe-offset / oversize-offset /
    // unprovable hasMore=false (missing target bucket with older remaining, premature exhaustion, empty/missing buckets) ->
    // MUST NOT silently normalize to last page, MUST NOT mutate items or consume nextBucket cursor, and retry recovers!
    await pageP05.click('[data-action="nav-photos"]');
    await pageP05.waitForSelector('.photo-tile[data-idx="0"]');
    // Sentinel auto-observer or explicit click triggers continuation load for bucket 2026-03-01 -> enters retryable error state!
    const errBtn = pageP05.locator(".photo-load-more-error [data-action='photos-load-more']");
    if ((await errBtn.count()) === 0) {
      await pageP05.click('[data-action="photos-load-more"]').catch(() => {});
    }
    await pageP05.waitForSelector(".photo-load-more-error [data-action='photos-load-more']");
    assert.equal(await pageP05.locator(".photo-tile").count(), 1, "R3 P0-05: Malformed continuation page must not append broken items");

    for (const badCursorMode of [
      "missing-cursor",
      "contradictory-true-null",
      "contradictory-false-bucket",
      "stalled-cursor",
      "regressed-cursor",
      "illegal-bucket",
      "unknown-bucket",
      "reordered-buckets",
      "unsafe-offset",
      "oversize-offset",
      "missing-target-bucket-has-older",
      "premature-exhaustion-has-older",
      "empty-buckets-false",
      "missing-buckets-array",
      "skipped-middle-bucket",
      "skipped-middle-bucket-has-more",
    ]) {
      const countBefore = photoContRequestedBuckets.length;
      photoContMode = badCursorMode;
      await pageP05.click(".photo-load-more-error [data-action='photos-load-more']");
      await pageP05.waitForFunction(
        (prev) => document.querySelectorAll(".photo-load-more-error [data-action='photos-load-more']").length === 1 && prev >= 0,
        countBefore
      );
      await pageP05.waitForFunction(() => document.querySelector(".photo-load-more-error [data-action='photos-load-more']") && !document.querySelector(".photo-load-more-error [data-action='photos-load-more']").disabled);
      assert.equal(
        photoContRequestedBuckets.length,
        countBefore + 1,
        `R5 P0-05 (${badCursorMode}): Retry must have issued one request targeting preserved bucket`
      );
      assert.equal(
        photoContRequestedBuckets[photoContRequestedBuckets.length - 1],
        "2026-03-01",
        `R5 P0-05 (${badCursorMode}): Original cursor 2026-03-01 must remain preserved`
      );
      assert.equal(
        await pageP05.locator(".photo-tile").count(),
        1,
        `R5 P0-05 (${badCursorMode}): Invalid cursor continuation MUST NOT mutate photoItems`
      );
    }

    const reqsBeforeRetry = photoContRequestedBuckets.length;
    assert.ok(reqsBeforeRetry >= 17, "R5 P0-05: All malformed/cursor-invalid/unprovable-exhaustion/gapped-tail continuation attempts must have hit bucket 2026-03-01");
    assert.ok(photoContRequestedBuckets.every((b) => b === "2026-03-01"), "R5 P0-05: Every continuation attempt must target preserved bucket 2026-03-01");

    // trustedTail shrinkage modes (omitted-known-tail & omitted-known-middle-in-buckets) MUST reject unverified tail
    // and cleanly recover via page-1 reload (never deadlocking on stale bucket snapshots or appending unverified items)
    for (const driftMode of ["omitted-known-tail", "omitted-known-middle-in-buckets"]) {
      photoContMode = driftMode;
      const errRetry = pageP05.locator(".photo-load-more-error [data-action='photos-load-more']");
      if ((await errRetry.count()) > 0) {
        await errRetry.click();
      } else {
        await pageP05.click('[data-action="photos-load-more"]');
      }
      await pageP05.waitForFunction(() => document.querySelectorAll(".photo-tile").length === 1);
      await pageP05.waitForTimeout(150);
      assert.equal(
        await pageP05.locator(".photo-tile").count(),
        1,
        `R5 P0-05 (${driftMode}): trustedTail shrinkage MUST NOT append unverified items`
      );
    }

    photoContMode = "valid";
    await pageP05.click('[data-action="photos-load-more"]');
    await pageP05.waitForSelector('.photo-tile[data-idx="1"]');
    assert.equal(await pageP05.locator(".photo-tile").count(), 2, "R5 P0-05: Retry after invalid cursors must recover and append page 2");
    assert.deepEqual(p05Errors, [], `R4 P0-05: Malformed payloads must NEVER throw uncaught exceptions, got ${JSON.stringify(p05Errors)}`);
    await bctxP05.close();

    // 9C4: [Final P0-05 E2E] Real server + mockImmich end-to-end test: target bucket 2026-09-01 disappears while older
    // bucket 2026-08-01 still exists -> real server returns 409 immich_cursor_bucket_missing, client automatically resets
    // stale cursor & reloads page 1 cleanly to obtain cursor 2026-08-01; then 502 preserves cursor 2026-08-01 and retry recovers!
    const bctxP05Real = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await mockAvatars(bctxP05Real);
    await bctxP05Real.addCookies([
      { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
    ]);
    const pageP05Real = await bctxP05Real.newPage();
    const p05RealErrors = [];
    pageP05Real.on("pageerror", (e) => p05RealErrors.push(e.message));
    const observedContReqs = [];
    const observedRefreshReqs = [];
    pageP05Real.on("response", (resp) => {
      if (resp.url().includes("/api/family/photos/timeline?bucket=")) {
        observedContReqs.push({ url: resp.url(), status: resp.status() });
      } else if (resp.url().includes("/api/family/photos/timeline?refresh=1")) {
        observedRefreshReqs.push({ url: resp.url(), status: resp.status() });
      }
    });
    // Hold the very first continuation request briefly until we switch mockImmich to "missing-target-with-older"
    let releaseFirstCont;
    const firstContGate = new Promise((resolve) => { releaseFirstCont = resolve; });
    let gatedFirstCont = false;
    // Also hold the first 2026-08-01 continuation briefly so we can test 502 cursor preservation on 2026-08-01
    let releaseAugCont;
    const augContGate = new Promise((resolve) => { releaseAugCont = resolve; });
    let gatedAugCont = false;
    await pageP05Real.route("**/api/family/photos/timeline?bucket=2026-09-01*", async (route) => {
      if (!gatedFirstCont) {
        gatedFirstCont = true;
        await firstContGate;
      }
      await route.continue();
    });
    await pageP05Real.route("**/api/family/photos/timeline?bucket=2026-08-01*", async (route) => {
      if (!gatedAugCont) {
        gatedAugCont = true;
        await augContGate;
      }
      await route.continue();
    });
    try {
      await pageP05Real.goto(ctx.baseUrl, { waitUntil: "networkidle" });
      await pageP05Real.click('[data-action="nav-photos"]');
      await pageP05Real.waitForSelector(".photo-month-grid .photo-tile");
      const initialTileCount = await pageP05Real.locator(".photo-tile").count();
      assert.ok(initialTileCount >= 3, `Expected >=3 initial photos before continuation, got ${initialTileCount}`);

      // Wait for real 409 on 2026-09-01 -> automatic clean ?refresh=1 reload -> fresh cursor 2026-08-01!
      const refreshDone = pageP05Real.waitForResponse(
        (r) => r.url().includes("/api/family/photos/timeline?refresh=1") && r.status() === 200,
        { timeout: 8000 }
      );
      ctx.mockImmich.setNextTimelineMode("missing-target-with-older");
      releaseFirstCont();
      if (!gatedFirstCont) {
        await pageP05Real.click('[data-action="photos-load-more"]').catch(() => {});
      }
      await refreshDone;
      await pageP05Real.waitForFunction(
        () => document.querySelectorAll(".photo-tile").length >= 3 && !document.querySelector(".photo-load-more-error"),
        null,
        { timeout: 8000 }
      );
      assert.ok(
        observedContReqs.some((r) => r.status === 409 && r.url.includes("bucket=2026-09-01")),
        `E2E P0-05: Expected real server 409 for vanished bucket 2026-09-01, got ${JSON.stringify(observedContReqs)}`
      );
      assert.ok(
        observedRefreshReqs.some((r) => r.status === 200),
        `E2E P0-05: Expected automatic clean ?refresh=1 reload after 409, got ${JSON.stringify(observedRefreshReqs)}`
      );
      assert.equal(await pageP05Real.locator(".photo-tile").count(), initialTileCount, "E2E P0-05: Loaded photos must remain intact after 409 clean recovery");

      // Next continuation while upstream returns non-array buckets -> real server returns 502 on 2026-08-01, preserves cursor & tiles!
      ctx.mockImmich.setNextTimelineMode("buckets-non-array");
      releaseAugCont();
      if (!gatedAugCont) {
        await pageP05Real.click('[data-action="photos-load-more"]').catch(() => {});
      }
      await pageP05Real.waitForSelector(".photo-load-more-error [data-action='photos-load-more']");
      assert.ok(
        observedContReqs.some((r) => r.status === 502 && r.url.includes("bucket=2026-08-01")),
        `E2E P0-05: Expected real server 502 for recovered cursor 2026-08-01, got ${JSON.stringify(observedContReqs)}`
      );
      assert.equal(await pageP05Real.locator(".photo-tile").count(), initialTileCount);

      // Restore missing-target-with-older (where 2026-08-01 exists) and click retry -> loads bucket 2026-08-01 cleanly and appends tile!
      ctx.mockImmich.setNextTimelineMode("missing-target-with-older");
      await pageP05Real.click(".photo-load-more-error [data-action='photos-load-more']");
      await pageP05Real.waitForFunction(
        (minCount) => document.querySelectorAll(".photo-tile").length > minCount,
        initialTileCount
      );
      assert.equal(await pageP05Real.locator('[data-action="photos-load-more"]').count(), 0, "Load-more disappears once final bucket legitimately finishes");
      assert.deepEqual(p05RealErrors, [], `E2E P0-05 real-server flow must not throw pageerror: ${p05RealErrors.join("; ")}`);
    } finally {
      ctx.mockImmich.setNextTimelineMode(null);
      await bctxP05Real.close();
    }

    // 9D: [M3] Web sign-out blocks on: (1) both server & browser fail, (2) missing local ID + push query error (unknown), (3) proxy-level 404!
    const bctxM3 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await mockAvatars(bctxM3);
    await bctxM3.addCookies([
      { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
    ]);
    // 只面向顶层页面：同源缩略图 iframe 共享 localStorage，不能在子 frame 里重写 device id（见 Part C 注释）
    await bctxM3.addInitScript(`(function () {
      if (window !== window.top) return;
      window.__M3_PUSH_MODE__ = "unsub_false"; // "unsub_false" | "query_throw" | "absent"
      try {
        if (window.location && window.location.origin && window.location.origin.startsWith("http")) {
          window.localStorage.setItem("family_hub_device_id", "wp-m3-fail-dev");
        }
      } catch (_e) {}
      const fakeSub = {
        endpoint: "https://push.example.invalid/m3-fail",
        unsubscribe: async () => false,
        toJSON: () => ({ endpoint: "https://push.example.invalid/m3-fail", keys: { p256dh: "AAAA", auth: "BBBB" } })
      };
      const fakeReg = {
        pushManager: {
          getSubscription: async () => {
            if (window.__M3_PUSH_MODE__ === "query_throw") throw new Error("push_query_failed");
            if (window.__M3_PUSH_MODE__ === "absent") return null;
            return fakeSub;
          }
        },
        update: async () => {}
      };
      Object.defineProperty(window, "PushManager", { value: function PushManager() {}, configurable: true });
      Object.defineProperty(navigator, "serviceWorker", {
        value: {
          register: async () => fakeReg,
          getRegistration: async () => {
            if (window.__M3_PUSH_MODE__ === "query_throw") throw new Error("sw_reg_query_failed");
            return fakeReg;
          },
          ready: Promise.resolve(fakeReg),
          addEventListener: () => {}
        },
        configurable: true
      });
    })();`);
    const pageM3 = await bctxM3.newPage();
    let m3SignOutHits = 0;
    let m3DeleteMode = "500";
    await pageM3.route("**/api/family/notifications/devices/wp-m3-fail-dev", (route) => {
      if (m3DeleteMode === "missing-deleted") {
        return route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' });
      }
      if (m3DeleteMode === "404") {
        return route.fulfill({ status: 404, contentType: "text/html", body: "404 Not Found (proxy)" });
      }
      return route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"db_down"}' });
    });
    await pageM3.route("**/api/auth/signOut", (route) => {
      m3SignOutHits++;
      return route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
    });
    await pageM3.goto(`${ctx.baseUrl}/#tab=mine`, { waitUntil: "networkidle" });
    await pageM3.click('[data-action="open-settings"]');

    // Case 1: Server 500 + browser unsubscribe=false -> abort & preserve localStorage
    await pageM3.evaluate(() => { window.localStorage.setItem("family_hub_device_id", "wp-m3-fail-dev"); });
    await pageM3.click('[data-action="signout"]');
    await pageM3.waitForSelector('[data-action="confirm-dialog-ok"]');
    await pageM3.click('[data-action="confirm-dialog-ok"]');
    await pageM3.waitForSelector('#signout-revocation-error[data-revocation-status="web_revocation_failed"]');
    assert.equal(m3SignOutHits, 0, "M3: Sign-out must abort when both server DELETE and browser unsubscribe fail");
    assert.equal(
      await pageM3.evaluate(() => window.localStorage.getItem("family_hub_device_id")),
      "wp-m3-fail-dev",
      "M3: localStorage family_hub_device_id must NOT be cleared when revocation fails"
    );

    // Case 2: Proxy-level HTTP 404 on DELETE (even with no browser subscription) -> MUST NOT trust 404 as absent!
    m3DeleteMode = "404";
    await pageM3.evaluate(() => {
      window.__M3_PUSH_MODE__ = "absent";
      window.localStorage.setItem("family_hub_device_id", "wp-m3-fail-dev");
    });
    await pageM3.click('[data-action="signout"]');
    await pageM3.waitForSelector('[data-action="confirm-dialog-ok"]');
    await pageM3.click('[data-action="confirm-dialog-ok"]');
    await pageM3.waitForSelector('#signout-revocation-error[data-revocation-status="web_revocation_failed"]');
    assert.equal(m3SignOutHits, 0, "M3: Proxy-level HTTP 404 on DELETE MUST be treated as unknown and abort sign-out");
    assert.equal(
      await pageM3.evaluate(() => window.localStorage.getItem("family_hub_device_id")),
      "wp-m3-fail-dev",
      "M3: Proxy-level HTTP 404 must NOT clear localStorage device ID"
    );

    // Case 2B (R2 M3): HTTP 200 { ok: true } WITHOUT explicit deleted === true -> MUST be treated as unknown and abort sign-out!
    m3DeleteMode = "missing-deleted";
    await pageM3.click('[data-action="signout"]');
    await pageM3.waitForSelector('[data-action="confirm-dialog-ok"]');
    await pageM3.click('[data-action="confirm-dialog-ok"]');
    await pageM3.waitForSelector('#signout-revocation-error[data-revocation-status="web_revocation_failed"]');
    assert.equal(m3SignOutHits, 0, "R2 M3: HTTP 200 {ok:true} without explicit deleted boolean MUST abort sign-out");
    assert.equal(
      await pageM3.evaluate(() => window.localStorage.getItem("family_hub_device_id")),
      "wp-m3-fail-dev",
      "R2 M3: Missing deleted boolean must preserve localStorage device ID"
    );

    // Case 3: No local device ID AND push subscription query throws -> state is UNKNOWN, MUST abort sign-out!
    await pageM3.evaluate(() => {
      window.__M3_PUSH_MODE__ = "query_throw";
      window.localStorage.removeItem("family_hub_device_id");
    });
    await pageM3.reload({ waitUntil: "networkidle" });
    await pageM3.click('[data-action="open-settings"]');
    await pageM3.click('[data-action="signout"]');
    await pageM3.waitForSelector('[data-action="confirm-dialog-ok"]');
    await pageM3.click('[data-action="confirm-dialog-ok"]');
    await pageM3.waitForSelector('#signout-revocation-error[data-revocation-status="web_revocation_failed"]');
    assert.equal(m3SignOutHits, 0, "M3: Missing local deviceId + PushManager query failure MUST treat state as unknown and block sign-out");
    await bctxM3.close();

    // 9D2: [R2 M3 Android] Android sign-out MUST NOT clear native credentials when getNotificationStatus fails OR server DELETE result is unknown!
    await fetch(`${ctx.baseUrl}/api/family/notifications/register`, {
      method: "POST",
      headers: { Cookie: ctx.ownerCookie, "Content-Type": "application/json" },
      body: JSON.stringify({ platform: "android", deviceId: "and-m3-keep-creds", deviceName: "Android M3 Test" }),
    });
    const bctxM3And = await browser.newContext({
      viewport: { width: 390, height: 844 },
      userAgent: "Mozilla/5.0 (Linux; Android 14) FamilyHubAndroid/2.3.2",
    });
    await mockAvatars(bctxM3And);
    await bctxM3And.addCookies([
      { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
    ]);
    await bctxM3And.addInitScript(makeHardenedNativeChannelScript("2.3.2"));
    await bctxM3And.addInitScript(`
      window.__NOTIF_STATE__ = { enabled: true, instantMode: true, hasPermission: true, deviceId: "and-m3-keep-creds", registered: true, serviceRunning: true, lastEventId: 5, lastError: "" };
      window.__FAIL_NOTIF_STATUS__ = false;
      window.__NOTIF_CLEAR_CALLS__ = 0;
      const __m3Listeners = [];
      const origAddM3 = window.FamilyHubNativeChannel.addEventListener;
      window.FamilyHubNativeChannel.addEventListener = (type, fn) => {
        if (type === "message" && typeof fn === "function") __m3Listeners.push(fn);
        return origAddM3(type, fn);
      };
      const origPostM3 = window.FamilyHubNativeChannel.postMessage;
      window.FamilyHubNativeChannel.postMessage = (raw) => {
        const req = JSON.parse(raw || "{}");
        const reply = (ok, result, error) => {
          const payload = JSON.stringify({ id: req.id, ok, result, error });
          queueMicrotask(() => {
            const ev = { data: payload };
            if (typeof window.FamilyHubNativeChannel.onmessage === "function") window.FamilyHubNativeChannel.onmessage(ev);
            for (const fn of __m3Listeners) fn(ev);
          });
        };
        if (req.method === "getNotificationStatus" && window.__FAIL_NOTIF_STATUS__ === "empty_object") {
          return reply(true, "{}");
        }
        if (req.method === "getNotificationStatus" && window.__FAIL_NOTIF_STATUS__) {
          return reply(false, null, "status_query_boom");
        }
        if (req.method === "configureNotifications" && req.args && req.args.config && req.args.config.clearCredentials) {
          window.__NOTIF_CLEAR_CALLS__++;
        }
        return origPostM3(raw);
      };
    `);
    const pageM3And = await bctxM3And.newPage();
    let m3AndDeleteMode = "missing-deleted";
    let m3AndSignOutHits = 0;
    await pageM3And.route("**/api/family/notifications/devices/and-m3-keep-creds", (route) => {
      if (m3AndDeleteMode === "missing-deleted") {
        return route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' });
      }
      return route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"db_down"}' });
    });
    await pageM3And.route("**/api/auth/signOut", (route) => {
      m3AndSignOutHits++;
      return route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
    });
    await pageM3And.goto(`${ctx.baseUrl}/#tab=mine`, { waitUntil: "networkidle" });
    await pageM3And.click('[data-action="open-settings"]');

    // (1) Server returns HTTP 200 {ok:true} without deleted===true -> MUST NOT clear native credentials!
    await pageM3And.click('[data-action="signout"]');
    await pageM3And.waitForSelector('[data-action="confirm-dialog-ok"]');
    await pageM3And.click('[data-action="confirm-dialog-ok"]');
    await pageM3And.waitForSelector('#signout-revocation-error[data-revocation-status="server_revocation_failed"]');
    assert.equal(m3AndSignOutHits, 0);
    assert.equal(await pageM3And.evaluate(() => window.__NOTIF_CLEAR_CALLS__), 0, "R2 M3: Unknown server delete result MUST NOT clear Android native credentials");
    assert.equal(await pageM3And.evaluate(() => window.__NOTIF_STATE__.deviceId), "and-m3-keep-creds", "R2 M3: Android native deviceId must remain intact");

    // (2) getNotificationStatus throws -> MUST fail closed and MUST NOT clear native credentials!
    await pageM3And.evaluate(() => { window.__FAIL_NOTIF_STATUS__ = true; });
    await pageM3And.click('[data-action="signout"]');
    await pageM3And.waitForSelector('[data-action="confirm-dialog-ok"]');
    await pageM3And.click('[data-action="confirm-dialog-ok"]');
    await pageM3And.waitForSelector('#signout-revocation-error[data-revocation-status="bridge_error"]');
    assert.equal(m3AndSignOutHits, 0);
    assert.equal(await pageM3And.evaluate(() => window.__NOTIF_CLEAR_CALLS__), 0, "R2 M3: Failed getNotificationStatus MUST NOT clear Android native credentials");
    assert.equal(await pageM3And.evaluate(() => window.__NOTIF_STATE__.deviceId), "and-m3-keep-creds", "R2 M3: Android native deviceId must remain intact after status query failure");

    // (3) R3 M3: getNotificationStatus returns empty "{}" (missing registered/enabled/deviceId) -> sign-out MUST fail closed and NEVER clear credentials!
    await pageM3And.evaluate(() => { window.__FAIL_NOTIF_STATUS__ = "empty_object"; });
    await pageM3And.click('[data-action="signout"]');
    await pageM3And.waitForSelector('[data-action="confirm-dialog-ok"]');
    await pageM3And.click('[data-action="confirm-dialog-ok"]');
    await pageM3And.waitForSelector('#signout-revocation-error[data-revocation-status="bridge_error"]');
    assert.equal(m3AndSignOutHits, 0);
    assert.equal(await pageM3And.evaluate(() => window.__NOTIF_CLEAR_CALLS__), 0, "R3 M3: Empty {} status object MUST NOT be treated as valid unregistered state");

    // (4) R3 M3: Manual disable (notif-toggle-device off) when getNotificationStatus fails OR returns "{}" MUST NEVER fall back to cache/empty or clear credentials!
    await pageM3And.evaluate(() => { window.__FAIL_NOTIF_STATUS__ = true; });
    await pageM3And.click('[data-action="notif-toggle-device"]');
    await pageM3And.waitForFunction(() => (document.querySelector(".toast")?.textContent || "").includes("无法确认本机通知状态"));
    assert.equal(await pageM3And.evaluate(() => window.__NOTIF_CLEAR_CALLS__), 0, "R3 M3: Manual disable with status query error MUST NOT clear native credentials");
    assert.equal(await pageM3And.evaluate(() => window.__NOTIF_STATE__.deviceId), "and-m3-keep-creds");

    await pageM3And.evaluate(() => { window.__FAIL_NOTIF_STATUS__ = "empty_object"; });
    await pageM3And.click('[data-action="notif-toggle-device"]');
    await pageM3And.waitForFunction(() => (document.querySelector(".toast")?.textContent || "").includes("无法确认本机通知状态"));
    assert.equal(await pageM3And.evaluate(() => window.__NOTIF_CLEAR_CALLS__), 0, "R3 M3: Manual disable with empty {} status MUST NOT clear native credentials");
    await bctxM3And.close();

    // (5) R3 M3: Shared-device account-switch isolation on v2.3.2 uses dedicated auditable isolateAccountNotifications method!
    const bctxIso = await browser.newContext({
      viewport: { width: 390, height: 844 },
      userAgent: "Mozilla/5.0 (Linux; Android 14) FamilyHubAndroid/2.3.2",
    });
    await mockAvatars(bctxIso);
    await bctxIso.addCookies([
      { name: "access_token", value: ctx.familyCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
    ]);
    await bctxIso.addInitScript(makeHardenedNativeChannelScript("2.3.2"));
    await bctxIso.addInitScript(`
      window.__NOTIF_STATE__ = { enabled: true, instantMode: true, hasPermission: true, deviceId: "and-m3-keep-creds", registered: true, serviceRunning: true, lastEventId: 1, lastError: "" };
    `);
    const pageIso = await bctxIso.newPage();
    await pageIso.goto(`${ctx.baseUrl}/#tab=mine`, { waitUntil: "networkidle" });
    await pageIso.waitForFunction(() => window.__NOTIF_STATE__.deviceId === "");
    const isoCall = await pageIso.evaluate(() => window.__BRIDGE_LOG__.find((x) => x[0] === "isolateAccountNotifications"));
    assert.ok(isoCall, "R3 M3: Account-switch local isolation must use dedicated isolateAccountNotifications bridge method");
    assert.equal(isoCall[1].expectedDeviceId, "and-m3-keep-creds");
    assert.equal(isoCall[1].reason, "account_switch_isolation");
    await bctxIso.close();

    await fetch(`${ctx.baseUrl}/api/family/notifications/devices/and-m3-keep-creds`, {
      method: "DELETE",
      headers: { Cookie: ctx.ownerCookie },
    });

    // 9E: [M4] Sign-out MUST wait for in-flight /register AND confirmed revocation BEFORE calling /api/auth/signOut,
    // AND MUST retain failed compensation deviceId so direct sign-out retry inevitably re-executes server DELETE!
    const bctxM4 = await browser.newContext({
      viewport: { width: 390, height: 844 },
      userAgent: "Mozilla/5.0 (Linux; Android 14) FamilyHubAndroid/2.3.2",
    });
    await mockAvatars(bctxM4);
    await bctxM4.addCookies([
      { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
    ]);
    await bctxM4.addInitScript(makeHardenedNativeChannelScript("2.3.2"));
    const pageM4 = await bctxM4.newPage();
    let holdNotifRegResolve = null;
    let regReachedResolve = null;
    let regReached = new Promise((r) => { regReachedResolve = r; });
    const m4Events = [];
    let m4DeleteMode = "fail-500";

    await pageM4.route("**/api/family/notifications/register", async (route) => {
      m4Events.push("register_start");
      regReachedResolve();
      await new Promise((r) => { holdNotifRegResolve = r; });
      m4Events.push("register_resolve");
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, deviceId: "and-m4-race-99", deviceToken: "tok-m4", platform: "android", deviceName: "Android · Mikan Hub" }),
      });
    });
    await pageM4.route("**/api/family/notifications/devices/and-m4-race-99", async (route) => {
      if (route.request().method() === "DELETE") {
        m4Events.push(`delete_${m4DeleteMode}`);
        if (m4DeleteMode === "fail-500") {
          return route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"delete_failed"}' });
        }
        return route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true,"deleted":true}' });
      }
      return route.continue();
    });
    let m4SignOutHits = 0;
    await pageM4.route("**/api/auth/signOut", async (route) => {
      m4SignOutHits++;
      m4Events.push("signout_called");
      await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
    });

    await pageM4.goto(`${ctx.baseUrl}/#tab=mine`, { waitUntil: "networkidle" });
    await pageM4.click('[data-action="open-settings"]');
    await pageM4.waitForSelector('[data-action="notif-toggle-device"]');

    // Part A: Compensation DELETE returns 500 -> sign-out MUST wait for /register, attempt DELETE, and REFUSE sign-out!
    await pageM4.click('[data-action="notif-toggle-device"]');
    await regReached;
    await pageM4.click('[data-action="signout"]');
    await pageM4.waitForSelector('[data-action="confirm-dialog-ok"]');
    await pageM4.click('[data-action="confirm-dialog-ok"]');
    await pageM4.waitForTimeout(150);
    assert.equal(m4SignOutHits, 0, "M4: /api/auth/signOut MUST NOT be called while in-flight /register is still pending!");
    holdNotifRegResolve();
    await pageM4.waitForSelector('#signout-revocation-error[data-revocation-status="revocation_unconfirmed"]');
    assert.equal(m4SignOutHits, 0, "M4: Sign-out MUST abort when in-flight registration compensation DELETE fails");

    // Part A2 (R2 M4): Direct retry of sign-out WITHOUT re-clicking notif-toggle-device!
    // While DELETE still fails -> MUST still attempt DELETE for retained 'and-m4-race-99' and stay blocked!
    m4Events.length = 0;
    await pageM4.click('[data-action="signout"]');
    await pageM4.waitForSelector('[data-action="confirm-dialog-ok"]');
    await pageM4.click('[data-action="confirm-dialog-ok"]');
    await pageM4.waitForSelector('#signout-revocation-error[data-revocation-status="server_revocation_failed"]');
    assert.equal(m4SignOutHits, 0, "R2 M4: Direct sign-out retry must remain blocked while server DELETE for retained deviceId still fails");
    assert.deepEqual(m4Events, ["delete_fail-500"], "R2 M4: Direct sign-out retry MUST re-attempt DELETE for retained deviceId");

    // Now server recovers (200 {ok:true, deleted:true}) -> direct retry of sign-out executes DELETE and completes sign-out!
    m4Events.length = 0;
    m4DeleteMode = "ok-200";
    const navAfterRetryM4 = waitForSignOutReload(pageM4);
    await pageM4.click('[data-action="signout"]');
    await pageM4.waitForSelector('[data-action="confirm-dialog-ok"]');
    await pageM4.click('[data-action="confirm-dialog-ok"]');
    await navAfterRetryM4;
    assert.equal(m4SignOutHits, 1, "R2 M4: Direct sign-out retry must succeed once retained deviceId DELETE is confirmed");
    assert.deepEqual(
      m4Events,
      ["delete_ok-200", "signout_called"],
      `R2 M4: Direct sign-out retry must run delete_ok-200 -> signout_called, got ${JSON.stringify(m4Events)}`
    );

    // Part B: Fresh in-flight /register where compensation DELETE succeeds immediately -> strict causal order!
    m4Events.length = 0;
    m4SignOutHits = 0;
    m4DeleteMode = "ok-200";
    regReached = new Promise((r) => { regReachedResolve = r; });
    await bctxM4.addCookies([
      { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
    ]);
    await pageM4.goto(`${ctx.baseUrl}/?tab=mine`, { waitUntil: "networkidle" });
    await pageM4.click('[data-action="open-settings"]');
    await pageM4.waitForSelector('[data-action="notif-toggle-device"]');
    await pageM4.click('[data-action="notif-toggle-device"]');
    await regReached;
    await pageM4.click('[data-action="signout"]');
    await pageM4.waitForSelector('[data-action="confirm-dialog-ok"]');
    await pageM4.click('[data-action="confirm-dialog-ok"]');
    await pageM4.waitForTimeout(150);
    assert.equal(m4SignOutHits, 0, "M4: /api/auth/signOut MUST wait for in-flight /register before proceeding");
    const navAfterM4 = waitForSignOutReload(pageM4);
    holdNotifRegResolve();
    await navAfterM4;
    assert.equal(m4SignOutHits, 1, "M4: /api/auth/signOut should run once after in-flight registration & DELETE settle");
    assert.deepEqual(
      m4Events,
      ["register_start", "register_resolve", "delete_ok-200", "signout_called"],
      `M4: Strict causal order must be register_start -> register_resolve -> delete_ok-200 -> signout_called, got ${JSON.stringify(m4Events)}`
    );
    const m4State = await pageM4.evaluate(() => ({ ...window.__NOTIF_STATE__ }));
    assert.equal(m4State.enabled, false, "M4: Stale toggleDeviceNotifications MUST NOT re-enable notifications during sign-out");
    assert.equal(m4State.registered, false, "M4: Stale toggleDeviceNotifications MUST NOT persist credentials during sign-out");
    await bctxM4.close();

    // 9E2: [R3 M4] Web Push endpoint dedup + lost HTTP 201 response + direct retry + POST-RELOAD retry against REAL server!
    const dedupSubEndpoint = `https://push.example.invalid/e2e-m4-dedup-${Date.now()}`;
    const dedupSub = {
      endpoint: dedupSubEndpoint,
      keys: { p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM", auth: "tBHItJI5svbpez7KI4CCXg" },
    };
    const realOldWebId = `wp-e2e-dedup-old-${crypto.randomUUID().slice(0, 8)}`;
    const preRegRes = await fetch(`${ctx.baseUrl}/api/family/notifications/register`, {
      method: "POST",
      headers: { Cookie: ctx.ownerCookie, "Content-Type": "application/json" },
      body: JSON.stringify({ platform: "webpush", deviceId: realOldWebId, deviceName: "Old Browser", subscription: dedupSub }),
    });
    assert.equal(preRegRes.status, 201);

    const bctxM4Web = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await mockAvatars(bctxM4Web);
    await bctxM4Web.addCookies([
      { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
    ]);
    await bctxM4Web.addInitScript(`
      window.Notification = { permission: "granted", requestPermission: async () => "granted" };
      window.PushManager = function () {};
      const fakeSub = {
        endpoint: ${JSON.stringify(dedupSubEndpoint)},
        toJSON: () => (${JSON.stringify(dedupSub)}),
        unsubscribe: async () => true,
      };
      const fakeReg = { pushManager: { getSubscription: async () => fakeSub, subscribe: async () => fakeSub } };
      Object.defineProperty(navigator, "serviceWorker", {
        configurable: true,
        value: {
          register: async () => fakeReg,
          getRegistration: async () => fakeReg,
          ready: Promise.resolve(fakeReg),
        },
      });
    `);
    const pageM4Web = await bctxM4Web.newPage();
    let m4WebFailDelete = true;
    let m4WebSignOutHits = 0;
    let capturedCandWebId = "";
    await pageM4Web.route("**/api/family/notifications/register", async (route) => {
      const body = JSON.parse(route.request().postData() || "{}");
      capturedCandWebId = body.deviceId || "";
      // Forward to REAL server so it deduplicates to realOldWebId AND persists alias capturedCandWebId -> realOldWebId,
      // THEN drop the HTTP 201 response so browser never learns realOldWebId!
      const realResp = await route.fetch();
      assert.equal(realResp.status(), 201);
      const realJson = await realResp.json();
      assert.equal(realJson.deviceId, realOldWebId, "Server must deduplicate to realOldWebId");
      return route.abort("failed");
    });
    await pageM4Web.route("**/api/family/notifications/devices/*", async (route) => {
      if (route.request().method() === "DELETE" && m4WebFailDelete) {
        return route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"temp_down"}' });
      }
      return route.continue();
    });
    await pageM4Web.route("**/api/auth/signOut", (route) => {
      m4WebSignOutHits++;
      return route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
    });

    await pageM4Web.goto(`${ctx.baseUrl}/#tab=mine`, { waitUntil: "networkidle" });
    await pageM4Web.click('[data-action="open-settings"]');
    await pageM4Web.waitForSelector('[data-action="notif-toggle-device"]');
    // Trigger registration whose response is dropped AFTER server dedup + alias persistence!
    await pageM4Web.click('[data-action="notif-toggle-device"]');
    await pageM4Web.waitForFunction(() => !document.querySelector('[data-action="notif-toggle-device"]')?.disabled);
    assert.ok(capturedCandWebId && capturedCandWebId !== realOldWebId, "Client must have generated distinct candidate deviceId");

    // 1. Direct sign-out attempt while DELETE fails 500 -> blocked!
    await pageM4Web.click('[data-action="signout"]');
    await pageM4Web.waitForSelector('[data-action="confirm-dialog-ok"]');
    await pageM4Web.click('[data-action="confirm-dialog-ok"]');
    await pageM4Web.waitForSelector('#signout-revocation-error[data-revocation-status="web_revocation_failed"]');
    assert.equal(m4WebSignOutHits, 0, "R3 M4: Direct retry must stay blocked while DELETE fails");

    // 2. PAGE RELOAD! Unconfirmed candidate ID MUST survive reload via per-account localStorage!
    await pageM4Web.reload({ waitUntil: "networkidle" });
    await pageM4Web.click('[data-action="open-settings"]');
    await pageM4Web.waitForSelector('[data-action="signout"]');
    // Still blocked while DELETE returns 500 after reload!
    await pageM4Web.click('[data-action="signout"]');
    await pageM4Web.waitForSelector('[data-action="confirm-dialog-ok"]');
    await pageM4Web.click('[data-action="confirm-dialog-ok"]');
    await pageM4Web.waitForSelector('#signout-revocation-error[data-revocation-status="web_revocation_failed"]');
    assert.equal(m4WebSignOutHits, 0, "R3 M4: Post-reload sign-out must still retain pending revocation and block while DELETE fails");

    // 3. Server DELETE recovers -> post-reload retry sends real DELETE /devices/:capturedCandWebId -> server deletes realOldWebId!
    m4WebFailDelete = false;
    const navM4Web = waitForSignOutReload(pageM4Web);
    await pageM4Web.click('[data-action="signout"]');
    await pageM4Web.waitForSelector('[data-action="confirm-dialog-ok"]');
    await pageM4Web.click('[data-action="confirm-dialog-ok"]');
    await navM4Web;
    assert.equal(m4WebSignOutHits, 1, "R3 M4: Post-reload retry must complete sign-out once server confirms real record deletion");

    // Verify realOldWebId is TRULY deleted on server!
    const cfgAfterM4Web = await (
      await fetch(`${ctx.baseUrl}/api/family/notifications/config`, { headers: { Cookie: ctx.ownerCookie } })
    ).json();
    assert.ok(
      !cfgAfterM4Web.myDevices.some((d) => d.deviceId === realOldWebId),
      "R3 M4: Deduplicated real Web Push registration MUST be completely deleted on server after lost-response + reload retry!"
    );
    await bctxM4Web.close();

    // === 9F: [R4 P0-12] Real lost-receipt replay (pending batch resolved first before advancing queue) & draft-reset alignment ===
    {
      const bctxP12Replay = await browser.newContext({
        viewport: { width: 390, height: 844 },
        userAgent: "Mozilla/5.0 (Linux; Android 14) FamilyHubAndroid/2.3.2",
      });
      await mockAvatars(bctxP12Replay);
      await bctxP12Replay.addCookies([
        { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
      ]);
      await bctxP12Replay.addInitScript(`
        (function () {
          const listeners = [];
          const batches = [
            {
              batchId: "b-replay-1",
              items: [
                { batchId: "b-replay-1", name: "r1-a.txt", mime: "text/plain", size: 4, b64: btoa("AAAA") },
                { batchId: "b-replay-1", name: "r1-b.txt", mime: "text/plain", size: 4, b64: btoa("BBBB") },
              ],
            },
            {
              batchId: "b-replay-2",
              items: [
                { batchId: "b-replay-2", name: "r2-c.txt", mime: "text/plain", size: 4, b64: btoa("CCCC") },
              ],
            },
          ];
          const recentCleared = new Map();
          window.__P12_CALLS__ = [];
          window.__P12_DROP_FIRST_RECEIPT__ = true;
          const sendReply = (reply) => {
            const raw = JSON.stringify(reply);
            queueMicrotask(() => {
              const ev = { data: raw };
              if (typeof channel.onmessage === "function") channel.onmessage(ev);
              for (const fn of listeners) fn(ev);
            });
          };
          const channel = {
            onmessage: null,
            addEventListener(t, fn) { if (t === "message") listeners.push(fn); },
            removeEventListener(t, fn) { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); },
            postMessage(raw) {
              const req = JSON.parse(raw);
              const args = req.args || {};
              window.__P12_CALLS__.push([req.method, args]);
              if (req.method === "getBridgeCapabilities") {
                return sendReply({ id: req.id, ok: true, result: JSON.stringify({ sharedFileBatchId: true, sharedFileClearReceipt: true, accountSwitchIsolation: true }) });
              }
              if (req.method === "getPendingSharedFiles") {
                const head = batches[0];
                const meta = head ? head.items.map((x) => ({ batchId: x.batchId, name: x.name, mime: x.mime, size: x.size })) : [];
                return sendReply({ id: req.id, ok: true, result: JSON.stringify(meta) });
              }
              if (req.method === "readSharedFileChunk") {
                const target = batches.find((b) => b.batchId === args.batchId) || batches[0];
                const item = target && target.items[args.index];
                return sendReply({ id: req.id, ok: true, result: item ? item.b64 : "" });
              }
              if (req.method === "clearPendingSharedFiles") {
                const bid = String(args.batchId || "").trim();
                const idx = batches.findIndex((b) => b.batchId === bid);
                if (idx >= 0) {
                  const removed = batches.splice(idx, 1)[0];
                  recentCleared.set(bid, removed.items.length);
                  if (bid === "b-replay-1" && window.__P12_DROP_FIRST_RECEIPT__) {
                    // Simulate native ACTUALLY removing b-replay-1 (and caching receipt) while reply is lost!
                    window.__P12_DROP_FIRST_RECEIPT__ = false;
                    return sendReply({ id: req.id, ok: true, result: "" });
                  }
                  return sendReply({
                    id: req.id,
                    ok: true,
                    result: JSON.stringify({ ok: true, cleared: true, batchId: bid, removedCount: removed.items.length, remainingBatches: batches.length, replayed: false }),
                  });
                }
                if (recentCleared.has(bid)) {
                  // Native bounded idempotent receipt cache replay!
                  return sendReply({
                    id: req.id,
                    ok: true,
                    result: JSON.stringify({ ok: true, cleared: true, batchId: bid, removedCount: recentCleared.get(bid), remainingBatches: batches.length, replayed: true }),
                  });
                }
                return sendReply({
                  id: req.id,
                  ok: true,
                  result: JSON.stringify({ ok: true, cleared: false, batchId: bid, removedCount: 0, remainingBatches: batches.length, replayed: false }),
                });
              }
              if (req.method === "getNotificationStatus") {
                return sendReply({ id: req.id, ok: true, result: JSON.stringify({ enabled: false, registered: false, hasPermission: true, deviceId: "" }) });
              }
              if (req.method === "getPhotoBackupStatus") {
                return sendReply({ id: req.id, ok: true, result: JSON.stringify({ enabled: false, hasPermission: false, hasApiKey: false, immichEmail: "", wifiOnly: true, chargingOnly: false, selectedBuckets: [] }) });
              }
              return sendReply({ id: req.id, ok: true, result: null });
            },
          };
          window.FamilyHubNativeChannel = channel;
        })();
      `);
      const pageP12R = await bctxP12Replay.newPage();
      await pageP12R.goto(ctx.baseUrl, { waitUntil: "networkidle" });
      // After initial load: b-replay-1 (2 files) imported into draft, clear receipt dropped -> stopped BEFORE b-replay-2!
      await pageP12R.waitForSelector('[data-action="retry-pending-share"]');
      assert.equal(await pageP12R.locator('[data-action="remove-upload-file"]').count(), 2, "R4 P0-12: Only batch 1 (2 files) should be in draft when its receipt was dropped");
      const callsBeforeRetry = await pageP12R.evaluate(() => window.__P12_CALLS__.length);

      // Click retry -> Web MUST FIRST call clearPendingSharedFiles(b-replay-1) BEFORE peeking b-replay-2!
      await pageP12R.click('[data-action="retry-pending-share"]');
      await pageP12R.waitForFunction(() => document.querySelectorAll('[data-action="remove-upload-file"]').length === 3);
      assert.equal(await pageP12R.locator('[data-action="retry-pending-share"]').count(), 0, "R4 P0-12: Retry banner must clear after replay + batch 2 completion");
      const retryCalls = await pageP12R.evaluate((n) => window.__P12_CALLS__.slice(n), callsBeforeRetry);
      assert.equal(retryCalls[0][0], "clearPendingSharedFiles", "R4 P0-12: Retry MUST resolve pending clear batchId FIRST before peeking next queue batch");
      assert.equal(retryCalls[0][1].batchId, "b-replay-1");
      assert.equal(
        retryCalls.filter((c) => c[0] === "readSharedFileChunk" && c[1].batchId === "b-replay-1").length,
        0,
        "R4 P0-12: Replayed batch 1 MUST NEVER be re-read or duplicated"
      );
      await bctxP12Replay.close();

      // Part B: Draft discarded/reset BEFORE retry when native still retains batch -> MUST re-import instead of blindly clearing!
      const bctxP12Reset = await browser.newContext({
        viewport: { width: 390, height: 844 },
        userAgent: "Mozilla/5.0 (Linux; Android 14) FamilyHubAndroid/2.3.2",
      });
      await mockAvatars(bctxP12Reset);
      await bctxP12Reset.addCookies([
        { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
      ]);
      await bctxP12Reset.addInitScript(`
        (function () {
          const listeners = [];
          const batches = [
            {
              batchId: "b-reset-1",
              items: [{ batchId: "b-reset-1", name: "keep-me.txt", mime: "text/plain", size: 7, b64: btoa("KEEP_ME") }],
            },
          ];
          window.__P12_RESET_FAIL_CLEAR__ = true;
          window.__P12_RESET_CALLS__ = [];
          const sendReply = (reply) => {
            const raw = JSON.stringify(reply);
            queueMicrotask(() => {
              const ev = { data: raw };
              if (typeof channel.onmessage === "function") channel.onmessage(ev);
              for (const fn of listeners) fn(ev);
            });
          };
          const channel = {
            onmessage: null,
            addEventListener(t, fn) { if (t === "message") listeners.push(fn); },
            removeEventListener(t, fn) { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); },
            postMessage(raw) {
              const req = JSON.parse(raw);
              const args = req.args || {};
              window.__P12_RESET_CALLS__.push([req.method, args]);
              if (req.method === "getBridgeCapabilities") {
                return sendReply({ id: req.id, ok: true, result: JSON.stringify({ sharedFileBatchId: true, sharedFileClearReceipt: true, accountSwitchIsolation: true }) });
              }
              if (req.method === "getPendingSharedFiles") {
                const head = batches[0];
                const meta = head ? head.items.map((x) => ({ batchId: x.batchId, name: x.name, mime: x.mime, size: x.size })) : [];
                return sendReply({ id: req.id, ok: true, result: JSON.stringify(meta) });
              }
              if (req.method === "readSharedFileChunk") {
                const target = batches.find((b) => b.batchId === args.batchId) || batches[0];
                const item = target && target.items[args.index];
                return sendReply({ id: req.id, ok: true, result: item ? item.b64 : "" });
              }
              if (req.method === "clearPendingSharedFiles") {
                if (window.__P12_RESET_FAIL_CLEAR__) {
                  // Clear failed BEFORE removing from native queue!
                  window.__P12_RESET_FAIL_CLEAR__ = false;
                  return sendReply({ id: req.id, ok: true, result: JSON.stringify({ ok: true, cleared: false, batchId: args.batchId, removedCount: 0, remainingBatches: batches.length }) });
                }
                const idx = batches.findIndex((b) => b.batchId === args.batchId);
                if (idx >= 0) {
                  const removed = batches.splice(idx, 1)[0];
                  return sendReply({ id: req.id, ok: true, result: JSON.stringify({ ok: true, cleared: true, batchId: args.batchId, removedCount: removed.items.length, remainingBatches: batches.length }) });
                }
                return sendReply({ id: req.id, ok: true, result: JSON.stringify({ ok: true, cleared: false, batchId: args.batchId, removedCount: 0, remainingBatches: batches.length }) });
              }
              if (req.method === "getNotificationStatus") {
                return sendReply({ id: req.id, ok: true, result: JSON.stringify({ enabled: false, registered: false, hasPermission: true, deviceId: "" }) });
              }
              if (req.method === "getPhotoBackupStatus") {
                return sendReply({ id: req.id, ok: true, result: JSON.stringify({ enabled: false, hasPermission: false, hasApiKey: false, immichEmail: "", wifiOnly: true, chargingOnly: false, selectedBuckets: [] }) });
              }
              return sendReply({ id: req.id, ok: true, result: null });
            },
          };
          window.FamilyHubNativeChannel = channel;
        })();
      `);
      const pageP12Reset = await bctxP12Reset.newPage();
      await pageP12Reset.goto(ctx.baseUrl, { waitUntil: "networkidle" });
      await pageP12Reset.waitForSelector('[data-action="retry-pending-share"]');
      assert.equal(await pageP12Reset.locator('[data-action="remove-upload-file"]').count(), 1);

      // User discards/resets the upload draft!
      await pageP12Reset.click('[data-action="close-upload"]');
      await pageP12Reset.waitForSelector('[data-action="confirm-dialog-ok"]');
      await pageP12Reset.click('[data-action="confirm-dialog-ok"]');
      await pageP12Reset.waitForFunction(() => document.querySelectorAll('[data-action="remove-upload-file"]').length === 0);

      // Now native re-notifies pending shared files (still holding b-reset-1) -> MUST re-import into a fresh draft instead of blindly clearing into empty draft!
      const callsBeforeReimport = await pageP12Reset.evaluate(() => window.__P12_RESET_CALLS__.length);
      await pageP12Reset.evaluate(() => window.__onAndroidShareReceived__());
      await pageP12Reset.waitForFunction(() => document.querySelectorAll('[data-action="remove-upload-file"]').length === 1);
      const reimportCalls = await pageP12Reset.evaluate((n) => window.__P12_RESET_CALLS__.slice(n), callsBeforeReimport);
      const readIdx = reimportCalls.findIndex((c) => c[0] === "readSharedFileChunk");
      const clearIdx = reimportCalls.findIndex((c) => c[0] === "clearPendingSharedFiles");
      assert.ok(readIdx >= 0 && clearIdx > readIdx, "R4 P0-12: After draft reset, retry MUST re-read file into draft BEFORE clearing native batch");
      await bctxP12Reset.close();

      // (c) [R5 P0-12] Cloud photos partial upload (1 ok + 1 fail) in an unconfirmed native batch MUST NOT mark the batch committed:
      //     failed file stays retryable in draft, and if draft is discarded & retried, native batch is re-imported instead of blindly cleared!
      const bctxP12Partial = await browser.newContext({
        viewport: { width: 390, height: 844 },
        userAgent: "Mozilla/5.0 (Linux; Android 14) FamilyHubAndroid/2.3.2",
      });
      await mockAvatars(bctxP12Partial);
      await bctxP12Partial.addCookies([
        { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
      ]);
      await bctxP12Partial.addInitScript(`
        (function () {
          const listeners = [];
          const batches = [
            {
              batchId: "b-partial-1",
              items: [
                { batchId: "b-partial-1", name: "ok.jpg", mime: "image/jpeg", size: 4, b64: btoa("OK11") },
                { batchId: "b-partial-1", name: "fail.jpg", mime: "image/jpeg", size: 4, b64: btoa("FAIL") },
              ],
            },
          ];
          let failClear = true;
          window.__P12_PARTIAL_ALLOW_CLEAR__ = () => { failClear = false; };
          window.__P12_PARTIAL_CALLS__ = [];
          window.__P12_PARTIAL_REMAINING__ = () => batches.length;
          const sendReply = (reply) => {
            const raw = JSON.stringify(reply);
            queueMicrotask(() => {
              const ev = { data: raw };
              if (typeof channel.onmessage === "function") channel.onmessage(ev);
              for (const fn of listeners) fn(ev);
            });
          };
          const channel = {
            onmessage: null,
            addEventListener(t, fn) { if (t === "message") listeners.push(fn); },
            removeEventListener(t, fn) { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); },
            postMessage(raw) {
              const req = JSON.parse(raw);
              const args = req.args || {};
              window.__P12_PARTIAL_CALLS__.push([req.method, args]);
              if (req.method === "getBridgeCapabilities") {
                return sendReply({ id: req.id, ok: true, result: JSON.stringify({ sharedFileBatchId: true, sharedFileClearReceipt: true, accountSwitchIsolation: true }) });
              }
              if (req.method === "getPendingSharedFiles") {
                if (!batches.length) return sendReply({ id: req.id, ok: true, result: "[]" });
                return sendReply({
                  id: req.id,
                  ok: true,
                  result: JSON.stringify(batches[0].items.map((x) => ({ batchId: x.batchId, name: x.name, mime: x.mime, size: x.size }))),
                });
              }
              if (req.method === "readSharedFileChunk") {
                const b = batches.find((x) => x.batchId === args.batchId);
                const it = b && b.items[args.index];
                return sendReply({ id: req.id, ok: true, result: it ? it.b64 : "" });
              }
              if (req.method === "clearPendingSharedFiles") {
                if (failClear) {
                  return sendReply({ id: req.id, ok: true, result: JSON.stringify({ ok: true, cleared: false, batchId: args.batchId, removedCount: 0, remainingBatches: batches.length }) });
                }
                const idx = batches.findIndex((b) => b.batchId === args.batchId);
                if (idx >= 0) {
                  const removed = batches.splice(idx, 1)[0];
                  return sendReply({ id: req.id, ok: true, result: JSON.stringify({ ok: true, cleared: true, batchId: args.batchId, removedCount: removed.items.length, remainingBatches: batches.length }) });
                }
                return sendReply({ id: req.id, ok: true, result: JSON.stringify({ ok: true, cleared: false, batchId: args.batchId, removedCount: 0, remainingBatches: batches.length }) });
              }
              if (req.method === "getNotificationStatus") {
                return sendReply({ id: req.id, ok: true, result: JSON.stringify({ enabled: false, registered: false, hasPermission: true, deviceId: "" }) });
              }
              if (req.method === "getPhotoBackupStatus") {
                return sendReply({ id: req.id, ok: true, result: JSON.stringify({ enabled: false, hasPermission: false, hasApiKey: false, immichEmail: "", wifiOnly: true, chargingOnly: false, selectedBuckets: [] }) });
              }
              return sendReply({ id: req.id, ok: true, result: null });
            },
          };
          window.FamilyHubNativeChannel = channel;
        })();
      `);
      const pageP12Partial = await bctxP12Partial.newPage();
      let failSecondFile = true;
      const photoUploadsSeen = [];
      await pageP12Partial.route("**/api/family/photos/albums", (route) =>
        route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ connected: true, albums: [] }) })
      );
      await pageP12Partial.route("**/api/family/photos/upload*", (route) => {
        const u = new URL(route.request().url());
        const fn = u.searchParams.get("filename") || "";
        photoUploadsSeen.push(fn);
        if (fn === "fail.jpg" && failSecondFile) {
          return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ message: "simulated upload error" }) });
        }
        if (fn === "ok.jpg" && !failSecondFile) {
          return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ id: "a-ok", status: "duplicate" }) });
        }
        return route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ id: `a-${fn}`, status: "created" }) });
      });

      await pageP12Partial.goto(ctx.baseUrl, { waitUntil: "networkidle" });
      await pageP12Partial.waitForSelector('[data-action="retry-pending-share"]');
      assert.equal(await pageP12Partial.locator('[data-action="remove-upload-file"]').count(), 2);

      // Switch to cloud photos and submit: ok.jpg succeeds, fail.jpg fails!
      await pageP12Partial.click('[data-action="pick-upload-target"][data-target="photos"]');
      await pageP12Partial.click('[data-action="submit-upload"]');
      await pageP12Partial.waitForFunction(() => document.querySelectorAll('[data-action="remove-upload-file"]').length === 1);
      assert.deepEqual(photoUploadsSeen, ["ok.jpg", "fail.jpg"]);
      assert.equal(await pageP12Partial.evaluate(() => window.__P12_PARTIAL_REMAINING__()), 1, "Native batch must still be preserved in queue");

      // User closes/discards the partial draft; native batch must NOT have been marked committed!
      await pageP12Partial.click('[data-action="close-upload"]');
      await pageP12Partial.waitForSelector('[data-action="confirm-dialog-ok"]');
      await pageP12Partial.click('[data-action="confirm-dialog-ok"]');
      await pageP12Partial.waitForFunction(() => document.querySelectorAll('[data-action="remove-upload-file"]').length === 0);

      // Now allow clear to succeed and trigger native share retry: MUST re-read batch into draft (NOT blindly clear via committed flag)!
      await pageP12Partial.evaluate(() => window.__P12_PARTIAL_ALLOW_CLEAR__());
      const callsBeforePartialRetry = await pageP12Partial.evaluate(() => window.__P12_PARTIAL_CALLS__.length);
      await pageP12Partial.evaluate(() => window.__onAndroidShareReceived__());
      await pageP12Partial.waitForFunction(() => document.querySelectorAll('[data-action="remove-upload-file"]').length === 2);
      const retrySlice = await pageP12Partial.evaluate((n) => window.__P12_PARTIAL_CALLS__.slice(n), callsBeforePartialRetry);
      const rIdx = retrySlice.findIndex((c) => c[0] === "readSharedFileChunk");
      const cIdx = retrySlice.findIndex((c) => c[0] === "clearPendingSharedFiles");
      assert.ok(rIdx >= 0 && cIdx > rIdx, "R5 P0-12: Partial upload failure MUST NOT mark batch committed; retry MUST re-read failed file into draft before clearing native queue");

      // Now retry uploading both files (ok.jpg=duplicate, fail.jpg=created) -> completes cleanly!
      failSecondFile = false;
      await pageP12Partial.click('[data-action="pick-upload-target"][data-target="photos"]');
      await pageP12Partial.click('[data-action="submit-upload"]');
      await pageP12Partial.waitForSelector('[data-action="open-cloud-photos"]');
      assert.deepEqual(photoUploadsSeen, ["ok.jpg", "fail.jpg", "ok.jpg", "fail.jpg"]);
      await bctxP12Partial.close();
    }

    // === 9G: [R4 M4] Web Push 2xx strict JSON/deviceId/storage validation keeps candidate revocable on sign-out ===
    {
      for (const badCase of ["empty-body", "non-json", "missing-device-id", "illegal-device-id", "storage-write-fail"]) {
        const bctxM4Bad = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        await mockAvatars(bctxM4Bad);
        await bctxM4Bad.addCookies([
          { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
        ]);
        const failSave = badCase === "storage-write-fail";
        await bctxM4Bad.addInitScript(`
          window.Notification = { permission: "granted", requestPermission: async () => "granted" };
          window.PushManager = function () {};
          const fakeSub = {
            endpoint: "https://push.example.test/m4-bad-${badCase}",
            toJSON: () => ({ endpoint: "https://push.example.test/m4-bad-${badCase}", keys: { p256dh: "BBBBBBBBBBBBBBBBBBBBBBBB", auth: "CCCCCCCCCCCCCCCC" } }),
            unsubscribe: async () => true,
          };
          const fakeReg = { pushManager: { getSubscription: async () => fakeSub, subscribe: async () => fakeSub } };
          Object.defineProperty(navigator, "serviceWorker", {
            configurable: true,
            value: { register: async () => fakeReg, getRegistration: async () => fakeReg, ready: Promise.resolve(fakeReg) },
          });
          if (${JSON.stringify(failSave)}) {
            const origSetItem = Storage.prototype.setItem;
            Storage.prototype.setItem = function (k, v) {
              if (k === "family_hub_device_id") {
                throw new DOMException("QuotaExceeded", "QuotaExceededError");
              }
              return origSetItem.call(this, k, v);
            };
          }
        `);
        const pageM4Bad = await bctxM4Bad.newPage();
        let sentCandId = "";
        const deletedIds = [];
        let signOutHits = 0;
        await pageM4Bad.route("**/api/family/notifications/register", async (route) => {
          const reqBody = JSON.parse(route.request().postData() || "{}");
          sentCandId = reqBody.deviceId || "";
          if (badCase === "empty-body") {
            return route.fulfill({ status: 201, contentType: "application/json", body: "" });
          }
          if (badCase === "non-json") {
            return route.fulfill({ status: 200, contentType: "text/plain", body: "OK_NOT_JSON" });
          }
          if (badCase === "missing-device-id") {
            return route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ ok: true }) });
          }
          if (badCase === "illegal-device-id") {
            return route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ ok: true, deviceId: "bad id!" }) });
          }
          return route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ ok: true, deviceId: "wp-storage-fail-9999" }) });
        });
        await pageM4Bad.route("**/api/family/notifications/devices/*", async (route) => {
          if (route.request().method() === "DELETE") {
            const devId = decodeURIComponent(route.request().url().split("/").pop().split("?")[0]);
            deletedIds.push(devId);
            return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, deleted: true, deviceId: devId }) });
          }
          return route.continue();
        });
        await pageM4Bad.route("**/api/auth/signOut", (route) => {
          signOutHits += 1;
          return route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
        });

        await pageM4Bad.goto(`${ctx.baseUrl}/#tab=mine`, { waitUntil: "networkidle" });
        await pageM4Bad.click('[data-action="open-settings"]');
        await pageM4Bad.waitForSelector('[data-action="notif-toggle-device"]');
        await pageM4Bad.click('[data-action="notif-toggle-device"]');
        await pageM4Bad.waitForFunction(() => !document.querySelector('[data-action="notif-toggle-device"]')?.disabled);
        assert.ok(sentCandId.startsWith("wp-"), `R4 M4 (${badCase}): Expected generated candidate deviceId`);
        assert.equal(
          await pageM4Bad.evaluate(() => window.localStorage.getItem("family_hub_device_id")),
          null,
          `R4 M4 (${badCase}): Malformed/unsaved 2xx must NOT store invalid family_hub_device_id`
        );

        // Sign-out MUST execute DELETE for retained candidate ID (and returned deviceId on storage-write-fail) BEFORE /api/auth/signOut!
        const navDone = waitForSignOutReload(pageM4Bad);
        await pageM4Bad.click('[data-action="signout"]');
        await pageM4Bad.waitForSelector('[data-action="confirm-dialog-ok"]');
        await pageM4Bad.click('[data-action="confirm-dialog-ok"]');
        await navDone;
        assert.equal(signOutHits, 1, `R4 M4 (${badCase}): Sign-out must complete after confirmed DELETE`);
        assert.ok(
          deletedIds.includes(sentCandId),
          `R4 M4 (${badCase}): Sign-out MUST execute DELETE for retained candidate ID ${sentCandId}, got ${JSON.stringify(deletedIds)}`
        );
        if (badCase === "storage-write-fail") {
          assert.ok(
            deletedIds.includes("wp-storage-fail-9999"),
            `R4 M4 (storage-write-fail): Sign-out MUST ALSO delete server-returned deviceId, got ${JSON.stringify(deletedIds)}`
          );
        }
        await bctxM4Bad.close();
      }

      for (const ledgerFailMode of ["ledger-write-throw", "ledger-write-drop"]) {
        const bctxM4Ledger = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        await mockAvatars(bctxM4Ledger);
        await bctxM4Ledger.addCookies([
          { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
        ]);
        await bctxM4Ledger.addInitScript(`
          window.Notification = { permission: "granted", requestPermission: async () => "granted" };
          window.PushManager = function () {};
          const fakeSub = {
            endpoint: "https://push.example.test/m4-${ledgerFailMode}",
            toJSON: () => ({ endpoint: "https://push.example.test/m4-${ledgerFailMode}", keys: { p256dh: "BBBBBBBBBBBBBBBBBBBBBBBB", auth: "CCCCCCCCCCCCCCCC" } }),
            unsubscribe: async () => true,
          };
          const fakeReg = { pushManager: { getSubscription: async () => fakeSub, subscribe: async () => fakeSub } };
          Object.defineProperty(navigator, "serviceWorker", {
            configurable: true,
            value: { register: async () => fakeReg, getRegistration: async () => fakeReg, ready: Promise.resolve(fakeReg) },
          });
          const origSetItem = Storage.prototype.setItem;
          Storage.prototype.setItem = function (k, v) {
            if (k === "family_hub_pending_notif_revokes_v1") {
              if (${JSON.stringify(ledgerFailMode === "ledger-write-throw")}) {
                throw new DOMException("QuotaExceeded", "QuotaExceededError");
              }
              // Silent drop: does not throw, does not persist!
              return;
            }
            return origSetItem.call(this, k, v);
          };
        `);
        const pageM4Ledger = await bctxM4Ledger.newPage();
        let registerCalls = 0;
        await pageM4Ledger.route("**/api/family/notifications/register", (route) => {
          registerCalls += 1;
          return route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ ok: true, deviceId: "wp-should-never-send" }) });
        });
        await pageM4Ledger.goto(`${ctx.baseUrl}/#tab=mine`, { waitUntil: "networkidle" });
        await pageM4Ledger.click('[data-action="open-settings"]');
        await pageM4Ledger.waitForSelector('[data-action="notif-toggle-device"]');
        await pageM4Ledger.click('[data-action="notif-toggle-device"]');
        await pageM4Ledger.waitForFunction(() => !document.querySelector('[data-action="notif-toggle-device"]')?.disabled);
        assert.equal(
          registerCalls,
          0,
          `R5 M4 (${ledgerFailMode}): Must NOT send /api/family/notifications/register when pending-revoke ledger cannot be persisted & read back`
        );
        assert.equal(await pageM4Ledger.evaluate(() => window.localStorage.getItem("family_hub_device_id")), null);
        await bctxM4Ledger.close();
      }
    }

    // === 9H: [R4 M3] loadNotificationState strict status & myDevices checks + honest legacy path without serverRevocationConfirmed=true ===
    {
      // (a) Strict native status query failure OR missing/malformed myDevices MUST NEVER clear cached native credentials!
      const bctxM3Load = await browser.newContext({
        viewport: { width: 390, height: 844 },
        userAgent: "Mozilla/5.0 (Linux; Android 14) FamilyHubAndroid/2.3.2",
      });
      await mockAvatars(bctxM3Load);
      await bctxM3Load.addCookies([
        { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
      ]);
      await bctxM3Load.addInitScript(`
        (function () {
          const listeners = [];
          window.__M3_STATUS_MODE__ = "ok";
          window.__M3_CLEAR_ATTEMPTS__ = [];
          const sendReply = (reply) => {
            const raw = JSON.stringify(reply);
            queueMicrotask(() => {
              const ev = { data: raw };
              if (typeof channel.onmessage === "function") channel.onmessage(ev);
              for (const fn of listeners) fn(ev);
            });
          };
          const channel = {
            onmessage: null,
            addEventListener(t, fn) { if (t === "message") listeners.push(fn); },
            removeEventListener(t, fn) { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); },
            postMessage(raw) {
              const req = JSON.parse(raw);
              if (req.method === "getBridgeCapabilities") {
                return sendReply({ id: req.id, ok: true, result: JSON.stringify({ sharedFileBatchId: true, sharedFileClearReceipt: true, accountSwitchIsolation: true }) });
              }
              if (req.method === "getNotificationStatus") {
                if (window.__M3_STATUS_MODE__ === "fail") {
                  return sendReply({ id: req.id, ok: false, result: null, error: "native_busy" });
                }
                return sendReply({ id: req.id, ok: true, result: JSON.stringify({ enabled: true, registered: true, hasPermission: true, deviceId: "and-owner-cached-1" }) });
              }
              if (req.method === "isolateAccountNotifications" || (req.method === "configureNotifications" && req.args && req.args.config && req.args.config.clearCredentials)) {
                window.__M3_CLEAR_ATTEMPTS__.push([req.method, req.args]);
                return sendReply({ id: req.id, ok: true, result: JSON.stringify({ enabled: false, registered: false, hasPermission: true, deviceId: "" }) });
              }
              if (req.method === "getPhotoBackupStatus") {
                return sendReply({ id: req.id, ok: true, result: JSON.stringify({ enabled: false, hasPermission: false, hasApiKey: false, immichEmail: "", wifiOnly: true, chargingOnly: false, selectedBuckets: [] }) });
              }
              return sendReply({ id: req.id, ok: true, result: null });
            },
          };
          window.FamilyHubNativeChannel = channel;
        })();
      `);
      const pageM3Load = await bctxM3Load.newPage();
      let configMode = "valid-owned";
      await pageM3Load.route("**/api/family/notifications/config", (route) => {
        if (configMode === "valid-owned") {
          return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ vapidPublicKey: "", myDevices: [{ deviceId: "and-owner-cached-1", platform: "android", deviceName: "My Phone" }] }) });
        }
        if (configMode === "missing-myDevices") {
          return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ vapidPublicKey: "" }) });
        }
        if (configMode === "invalid-myDevices") {
          return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ vapidPublicKey: "", myDevices: [{ deviceId: "" }] }) });
        }
        if (configMode === "illegal-nonempty-myDevices") {
          return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ vapidPublicKey: "", myDevices: [{ deviceId: "bad id!" }, { deviceId: "short" }] }) });
        }
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ vapidPublicKey: "", myDevices: [] }) });
      });

      await pageM3Load.goto(`${ctx.baseUrl}/#tab=mine`, { waitUntil: "networkidle" });
      assert.equal(await pageM3Load.evaluate(() => window.__M3_CLEAR_ATTEMPTS__.length), 0);

      // Missing myDevices -> reload config via tab refresh (or reload with cached status): MUST NOT clear!
      configMode = "missing-myDevices";
      await pageM3Load.reload({ waitUntil: "networkidle" });
      assert.equal(await pageM3Load.evaluate(() => window.__M3_CLEAR_ATTEMPTS__.length), 0, "R4 M3: Missing myDevices MUST NEVER be treated as [] to clear native credentials");

      configMode = "invalid-myDevices";
      await pageM3Load.reload({ waitUntil: "networkidle" });
      assert.equal(await pageM3Load.evaluate(() => window.__M3_CLEAR_ATTEMPTS__.length), 0, "R4 M3: Invalid myDevices MUST NEVER clear native credentials");

      configMode = "illegal-nonempty-myDevices";
      await pageM3Load.reload({ waitUntil: "networkidle" });
      assert.equal(await pageM3Load.evaluate(() => window.__M3_CLEAR_ATTEMPTS__.length), 0, "R5 M3: Non-empty protocol-illegal deviceId in myDevices MUST reject config and NEVER trigger native isolation");

      // (a2) Desktop Web Push with non-empty protocol-illegal deviceId in myDevices MUST NOT unsubscribe local PushSubscription or clear local deviceId!
      const bctxM3DesktopIllegal = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      await mockAvatars(bctxM3DesktopIllegal);
      await bctxM3DesktopIllegal.addCookies([
        { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
      ]);
      // 只面向顶层页面：同源缩略图 iframe 共享 localStorage，不能在子 frame 里重写 device id（见 Part C 注释）
      await bctxM3DesktopIllegal.addInitScript(`(function () {
        if (window !== window.top) return;
        window.__M3_DESKTOP_UNSUB_CALLS__ = 0;
        try {
          if (window.location && window.location.origin && window.location.origin.startsWith("http")) {
            window.localStorage.setItem("family_hub_device_id", "wp-desktop-owner-1234");
          }
        } catch (_e) {}
        window.Notification = { permission: "granted", requestPermission: async () => "granted" };
        window.PushManager = function () {};
        const fakeSub = {
          endpoint: "https://push.example.test/m3-desktop-illegal",
          toJSON: () => ({ endpoint: "https://push.example.test/m3-desktop-illegal", keys: { p256dh: "AAAA", auth: "BBBB" } }),
          unsubscribe: async () => { window.__M3_DESKTOP_UNSUB_CALLS__ += 1; return true; },
        };
        const fakeReg = { pushManager: { getSubscription: async () => fakeSub, subscribe: async () => fakeSub } };
        Object.defineProperty(navigator, "serviceWorker", {
          configurable: true,
          value: { register: async () => fakeReg, getRegistration: async () => fakeReg, ready: Promise.resolve(fakeReg) },
        });
      })();`);
      const pageM3DesktopIllegal = await bctxM3DesktopIllegal.newPage();
      await pageM3DesktopIllegal.route("**/api/family/notifications/config", (route) =>
        route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            vapidPublicKey: "",
            myDevices: [{ deviceId: "bad id!", platform: "webpush", deviceName: "Corrupted" }],
          }),
        })
      );
      await pageM3DesktopIllegal.goto(`${ctx.baseUrl}/#tab=mine`, { waitUntil: "networkidle" });
      assert.equal(
        await pageM3DesktopIllegal.evaluate(() => window.__M3_DESKTOP_UNSUB_CALLS__),
        0,
        "R5 M3: Non-empty protocol-illegal deviceId in myDevices MUST NEVER unsubscribe desktop PushSubscription"
      );
      assert.equal(
        await pageM3DesktopIllegal.evaluate(() => window.localStorage.getItem("family_hub_device_id")),
        "wp-desktop-owner-1234",
        "R5 M3: Non-empty protocol-illegal deviceId in myDevices MUST preserve local family_hub_device_id"
      );
      await bctxM3DesktopIllegal.close();

      // Valid empty myDevices BUT native getNotificationStatus fails -> MUST NOT use cached deviceId to trigger clear!
      configMode = "valid-owned";
      await pageM3Load.reload({ waitUntil: "networkidle" });
      // Now switch native status to fail & config to empty myDevices, then trigger loadNotificationState via store/mine reload
      configMode = "empty-myDevices";
      await pageM3Load.evaluate(() => { window.__M3_STATUS_MODE__ = "fail"; });
      // Trigger refresh by toggling notification details or calling window.__onNotificationStatus__ / reload with fail status
      await pageM3Load.addInitScript(`window.__M3_STATUS_MODE__ = "fail";`);
      await pageM3Load.reload({ waitUntil: "networkidle" });
      assert.equal(await pageM3Load.evaluate(() => window.__M3_CLEAR_ATTEMPTS__.length), 0, "R4 M3: Strict native status query failure MUST prevent native credential clearing");
      await bctxM3Load.close();

      // (b) Legacy pre-v2.3.2 APK (lacking isolateAccountNotifications) MUST NOT fabricate serverRevocationConfirmed=true!
      const bctxM3Legacy = await browser.newContext({
        viewport: { width: 390, height: 844 },
        userAgent: "Mozilla/5.0 (Linux; Android 14) FamilyHubAndroid/2.3.1",
      });
      await mockAvatars(bctxM3Legacy);
      await bctxM3Legacy.addCookies([
        { name: "access_token", value: ctx.familyCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
      ]);
      await bctxM3Legacy.addInitScript(makeHardenedNativeChannelScript("2.3.1"));
      await bctxM3Legacy.addInitScript(`
        window.__NOTIF_STATE__ = { enabled: true, instantMode: true, hasPermission: true, deviceId: "and-legacy-other-acct", registered: true, serviceRunning: true, lastEventId: 1, lastError: "" };
      `);
      const pageM3Legacy = await bctxM3Legacy.newPage();
      await pageM3Legacy.goto(`${ctx.baseUrl}/#tab=mine`, { waitUntil: "networkidle" });
      await pageM3Legacy.waitForFunction(() => window.__NOTIF_STATE__.deviceId === "");
      const legacyCfgCall = await pageM3Legacy.evaluate(() =>
        window.__BRIDGE_LOG__.find((x) => x[0] === "configureNotifications" && x[1] && x[1].clearCredentials)
      );
      assert.ok(legacyCfgCall, "R4 M3: Legacy pre-v2.3.2 APK should still isolate stale account device");
      assert.notEqual(
        legacyCfgCall[1].serverRevocationConfirmed,
        true,
        "R4 M3: Legacy compatibility path MUST NEVER write serverRevocationConfirmed=true without explicit server deleted===true!"
      );
      assert.equal(legacyCfgCall[1].clearReason, "account_switch_isolation");
      await bctxM3Legacy.close();
    }

    // === 9I: [R4 P0-01/P0-02] forward_closed exact (session, depth, layer, seq) identity verification ===
    {
      const bctxFwd = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      await mockAvatars(bctxFwd);
      await bctxFwd.addCookies([
        { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
      ]);
      await bctxFwd.addInitScript(`
        window.__HIST_GO_CALLS__ = [];
        const origGo = window.history.go.bind(window.history);
        window.history.go = function (delta) {
          window.__HIST_GO_CALLS__.push(delta);
          return origGo(delta);
        };
      `);
      const pageFwd = await bctxFwd.newPage();
      await pageFwd.goto(ctx.baseUrl, { waitUntil: "networkidle" });
      await pageFwd.waitForSelector('[data-action="open-upload"]');

      // 1. Open upload modal, fill draft (stack depth=1, layer="upload")
      await pageFwd.click('[data-action="open-upload"]');
      await pageFwd.waitForSelector("#up-title");
      await pageFwd.fill("#up-title", "P0-01 Forward Guard Draft");
      const uploadState = await pageFwd.evaluate(() => window.history.state);
      assert.equal(uploadState.__fhDepth, 1);
      assert.equal(uploadState.__fhLayer, "upload");
      const sessionId = uploadState.__fhSession;

      // 2. Dispatch forged/unmatched out-of-depth popstate (same session, depth=3 > stack.length=1, unknown seq=9999)
      // MUST NOT trigger forward_closed history.go(delta); MUST enter conservative recovery and open discard-draft confirm dialog!
      const goCountBeforeForged = await pageFwd.evaluate(() => window.__HIST_GO_CALLS__.length);
      await pageFwd.evaluate((sid) => {
        window.dispatchEvent(
          new PopStateEvent("popstate", {
            state: { __fhSession: sid, __fhDepth: 3, __fhLayer: "qr", __fhSeq: 9999 },
          })
        );
      }, sessionId);
      await pageFwd.waitForSelector('[data-action="confirm-dialog-cancel"]');
      const goCallsAfterForged = await pageFwd.evaluate((n) => window.__HIST_GO_CALLS__.slice(n), goCountBeforeForged);
      assert.equal(
        goCallsAfterForged.length,
        0,
        `R4 P0-01/P0-02: Unmatched out-of-depth state MUST NOT invoke forward_closed history.go, got ${JSON.stringify(goCallsAfterForged)}`
      );

      // 3. Close the confirm dialog (keeps upload draft open, records confirm's exact closed (session, depth=2, layer="confirm", seq)!)
      const confirmState = await pageFwd.evaluate(() => window.history.state);
      assert.equal(confirmState.__fhDepth, 2);
      assert.equal(confirmState.__fhLayer, "confirm");
      await pageFwd.click('[data-action="confirm-dialog-cancel"]');
      await pageFwd.waitForFunction(() => document.querySelectorAll('[data-action="confirm-dialog-cancel"]').length === 0);
      await pageFwd.waitForTimeout(300);

      // 4. Genuine browser Forward into that exact known closed confirm entry -> MUST trigger forward_closed history.go(-1)!
      const goCountBeforeKnown = await pageFwd.evaluate(() => window.__HIST_GO_CALLS__.length);
      await pageFwd.evaluate(() => {
        window.history.forward();
      });
      await pageFwd.waitForFunction((n) => window.__HIST_GO_CALLS__.length > n, goCountBeforeKnown);
      await pageFwd.waitForTimeout(150);
      const goCallsAfterKnown = await pageFwd.evaluate((n) => window.__HIST_GO_CALLS__.slice(n), goCountBeforeKnown);
      assert.deepEqual(
        goCallsAfterKnown,
        [-1],
        `R4 P0-01/P0-02: Exact known closed overlay entry must trigger forward_closed history.go(-1), got ${JSON.stringify(goCallsAfterKnown)}`
      );
      assert.equal(await pageFwd.locator('[data-action="confirm-dialog-cancel"]').count(), 0, "R4 P0-01/P0-02: Genuine forward_closed must not re-open confirm dialog");
      const landedAfterBounce = await pageFwd.evaluate(() => window.history.state);
      assert.equal(landedAfterBounce.__fhDepth, 1, "R4 P0-01/P0-02: Genuine forward_closed must bounce cleanly back to depth 1 (upload)");
      assert.equal(landedAfterBounce.__fhLayer, "upload");
      await bctxFwd.close();
    }

    console.log("  [PASS] [v2.3.2 Batch 1] Mikan Hub brand, P0-01~P0-12, M3 & M4 E2E regression tests verified");
  }

  // === Scenario 10: Pure-Web Hotfix E2E (Deep-Link Router, SW Notification Click, Cloud Photos Minimalist First-Screen & 390px APK Wrapping) ===
  {
    const urlObj = new URL(ctx.baseUrl);

    // 10A. Web deep-link straight to shared file detail + deleted/unauthorized/invalid fallback + SW postMessage + in-app inbox click
    {
      const bctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      await mockAvatars(bctx);
      await bctx.addCookies([
        { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
      ]);
      const page = await bctx.newPage();
      const errors = [];
      page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
      page.on("console", (msg) => {
        if (msg.type() === "error" && !msg.text().includes("Failed to load resource")) {
          errors.push(`console.error: ${msg.text()}`);
        }
      });

      // (1) Deep-link query /?share=sample-pack opens detail modal directly
      await page.goto(`${ctx.baseUrl}/?share=sample-pack`, { waitUntil: "networkidle" });
      await page.waitForSelector(".modal-card .detail-content");
      assert.ok((await page.textContent(".modal-card")).includes("示例宠物包"), "Deep-link /?share=sample-pack must open target share detail");
      await page.click('[data-action="close-detail"]');
      await page.waitForFunction(() => document.querySelectorAll(".modal-card .detail-content").length === 0);

      // (2) Deleted/nonexistent deep-link /?share=deleted-gone-999 -> toast + safe fallback to list view (zero stuck modal)
      await page.goto(`${ctx.baseUrl}/?share=deleted-gone-999`, { waitUntil: "networkidle" });
      await page.waitForSelector("#store-results");
      assert.equal(await page.locator(".modal-card .detail-content").count(), 0, "Deleted deep-link must NOT get stuck on error modal");
      assert.equal(await page.locator(".modal-card .gate-card").count(), 0, "Deleted deep-link must NOT leave a stuck modal gate");
      const toastDeleted = await page.textContent(".toast");
      assert.ok(toastDeleted && (toastDeleted.includes("不存在") || toastDeleted.includes("已删除")), `Expected deleted fallback toast, got: ${toastDeleted}`);

      // (2b) Share-page terminal fallback: while its post-fallback list loads are still awaited, the user commits #tab=mine.
      // If the loads settle BEFORE that hashchange is dispatched, the closing re-persist of the (unchanged) Store state must
      // not overwrite the pending Mine fragment. The init script defers the app's hashchange (capture listener registered
      // before the app's) and replays it after the loads settle, pinning that exact ordering.
      {
        const bctxFb = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        await mockAvatars(bctxFb);
        await bctxFb.addCookies([
          { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
        ]);
        await bctxFb.addInitScript(() => {
          window.__e2eDeferHashchange = false;
          window.__e2eDeferredHashchange = null;
          window.addEventListener(
            "hashchange",
            (e) => {
              if (!window.__e2eDeferHashchange || e.__e2eReplay) return;
              e.stopImmediatePropagation();
              window.__e2eDeferredHashchange = { oldURL: e.oldURL, newURL: e.newURL };
            },
            true
          );
        });
        const pageFb = await bctxFb.newPage();
        let releaseFbStore = null;
        let markFbStoreHeld = null;
        const fbStoreHeld = new Promise((r) => { markFbStoreHeld = r; });
        const fbStoreGate = new Promise((r) => { releaseFbStore = registerRouteGate(r); });
        let fbHoldArmed = false;
        await pageFb.route("**/api/family/store*", async (route) => {
          if (fbHoldArmed) {
            fbHoldArmed = false;
            markFbStoreHeld();
            await fbStoreGate;
          }
          await route.continue().catch(() => {});
        });
        try {
          fbHoldArmed = true;
          await pageFb.goto(`${ctx.baseUrl}/s/deleted-gone-999`);
          await awaitWithTimeout(fbStoreHeld, "2b fbStoreHeld");
          await pageFb.evaluate(() => {
            window.__e2eDeferHashchange = true;
            window.location.hash = "#tab=mine";
          });
          await pageFb.waitForFunction(() => Boolean(window.__e2eDeferredHashchange));
          releaseFbStore();
          await pageFb.waitForFunction(() => (document.querySelector(".toast")?.textContent || "").includes("已返回列表"));
          await pageFb.evaluate(() => {
            const d = window.__e2eDeferredHashchange;
            window.__e2eDeferHashchange = false;
            const ev = new HashChangeEvent("hashchange", { oldURL: d.oldURL, newURL: d.newURL });
            ev.__e2eReplay = true;
            window.dispatchEvent(ev);
          });
          await pageFb.waitForSelector('.nav-tab.active[data-tab="mine"]');
          await pageFb.waitForTimeout(300);
          const fbState = await pageFb.evaluate(() => ({
            active: Array.from(document.querySelectorAll(".nav-tab.active")).map((el) => el.getAttribute("data-tab")),
            tab: new URLSearchParams(String(window.location.hash || "").replace(/^#/, "")).get("tab"),
          }));
          assert.deepEqual(fbState.active, ["mine"], `Share fallback settling before a pending #tab=mine hashchange must keep Mine, active: ${JSON.stringify(fbState.active)}`);
          assert.equal(fbState.tab, "mine", "Share fallback closing re-persist must not overwrite the pending #tab=mine fragment");
        } finally {
          releaseFbStore();
          await bctxFb.close();
        }
      }

      // (3) Malicious target /?target=https://evil.com -> rejected with toast, stays on list view
      await page.goto(`${ctx.baseUrl}/?target=${encodeURIComponent("https://evil.com/phish")}`, { waitUntil: "networkidle" });
      await page.waitForSelector("#store-results");
      const toastBad = await page.textContent(".toast");
      assert.ok(toastBad && toastBad.includes("无效的跳转链接"), `Expected invalid link toast, got: ${toastBad}`);

      // (4) In-app notification inbox item click -> routes through unified deep-link router to share detail
      const sendRes = await fetch(`${ctx.baseUrl}/api/family/notifications/send`, {
        method: "POST",
        headers: { Cookie: ctx.ownerCookie, "Content-Type": "application/json" },
        body: JSON.stringify({ itemType: "share", itemId: "sample-pack" }),
      });
      assert.equal(sendRes.status, 200);
      await page.click('.nav-tab[data-tab="mine"]');
      await page.waitForSelector('[data-action="open-settings"]');
      await page.click('[data-action="open-settings"]');
      await page.waitForSelector('.notif-inbox-item[data-target="/s/sample-pack"]');
      await page.click('.notif-inbox-item[data-target="/s/sample-pack"]');
      await page.waitForSelector(".modal-card .detail-content");
      assert.ok((await page.textContent(".modal-card")).includes("示例宠物包"), "Clicking in-app notification item must route directly to share detail");
      await page.click('[data-action="close-detail"]');

      // (4B) M2: Query-form module target /?tab=photos&sub=explore&q=cat -> opens Explore AND runs search for "cat" (not timeline!)
      await page.goto(`${ctx.baseUrl}/?tab=photos&sub=explore&q=cat`, { waitUntil: "networkidle" });
      await page.waitForSelector('.photos-subnav-btn.active[data-sub="explore"]');
      await page.waitForSelector(".photo-album-detail-title");
      const queryExploreTitle = await page.textContent(".photo-album-detail-title");
      assert.ok(queryExploreTitle && queryExploreTitle.includes("cat"), `Query-form Explore startup must execute search for cat, got: ${queryExploreTitle}`);

      // (5) B2 + M8: Real Service Worker notificationclick -> real page handoff (live Chromium SW worker thread, NOT synthetic MessageEvent!)
      await page.goto(`${ctx.baseUrl}/#tab=store`, { waitUntil: "networkidle" });
      await page.waitForFunction(async () => {
        if (!("serviceWorker" in navigator)) return false;
        const reg = await navigator.serviceWorker.ready;
        return Boolean(reg && reg.active);
      });
      // Reload once if not yet controlled so controller & live SW handshake are active
      const hasCtrl = await page.evaluate(() => Boolean(navigator.serviceWorker && navigator.serviceWorker.controller));
      if (!hasCtrl) {
        await page.reload({ waitUntil: "networkidle" });
        await page.waitForFunction(() => Boolean(navigator.serviceWorker && navigator.serviceWorker.controller));
      }
      const swWorkers = bctx.serviceWorkers();
      const swWorker = swWorkers.length > 0 ? swWorkers[0] : await bctx.waitForEvent("serviceworker");

      // (5a) Ready Hub client: live SW notificationclick -> MessageChannel ACK -> SPA routes to Explore & Share detail
      const dispatchSwClick = async (worker, targetPath) => {
        return worker.evaluate(async (t) => {
          // Synthetic Event("notificationclick") does not carry Chromium's OS-notification user-activation
          // token for WindowClient.focus(), so allow focus() to resolve to the real WindowClient while
          // exercising the REAL matchAll(), REAL MessageChannel postMessage/ACK, and REAL client.navigate()!
          const origFocus = typeof WindowClient === "function" ? WindowClient.prototype.focus : null;
          if (origFocus) {
            WindowClient.prototype.focus = async function () { return this; };
          }
          try {
            const ev = new Event("notificationclick");
            let waitPromise = Promise.resolve();
            ev.notification = { close() {}, data: { target: t, url: t } };
            ev.waitUntil = (pr) => { waitPromise = Promise.resolve(pr); };
            self.dispatchEvent(ev);
            await waitPromise;
            return true;
          } finally {
            if (origFocus) {
              WindowClient.prototype.focus = origFocus;
            }
          }
        }, targetPath);
      };
      await dispatchSwClick(swWorker, "/#tab=photos&sub=explore");
      await page.waitForSelector('.photos-subnav-btn.active[data-sub="explore"]');

      // (5a-2) Live hashchange navigation through unified router: switching Explore search fragment while already on Explore AND invalid module fragment notice!
      {
        const searchQueriesSeen = [];
        await page.route("**/api/family/photos/search", async (route) => {
          let body = {};
          try { body = JSON.parse(route.request().postData() || "{}"); } catch {}
          if (body.query) searchQueriesSeen.push(body.query);
          await route.continue();
        });
        // Register BEFORE triggering: the "AI 搜图「…」" title renders before the request is sent, so the title alone
        // does not prove the search request was dispatched.
        const waitForSearchQuery = (q) =>
          page.waitForRequest((req) => {
            if (req.method() !== "POST" || !req.url().endsWith("/api/family/photos/search")) return false;
            try { return JSON.parse(req.postData() || "{}").query === q; } catch { return false; }
          });
        const readNavHash = () =>
          page.evaluate(() => {
            const p = new URLSearchParams(String(window.location.hash || "").replace(/^#/, ""));
            return { tab: p.get("tab"), sub: p.get("sub"), q: p.get("q") };
          });
        // __e2eAfterHashchange() resolves after the NEXT hashchange is dispatched (registered after boot, so after the app router);
        // __e2eRerenderUnchangedNav() runs a real render() pass without changing nav state (enters photo select mode).
        await page.evaluate(() => {
          window.__e2eAfterHashchange = () =>
            new Promise((resolve) => window.addEventListener("hashchange", () => setTimeout(resolve, 0), { once: true }));
          window.__e2eRerenderUnchangedNav = () => {
            document.querySelector('[data-action="photo-toggle-select"]').click();
          };
        });

        const seaReq = waitForSearchQuery("海边");
        await page.evaluate(() => { window.location.hash = "#tab=photos&sub=explore&q=海边"; });
        await seaReq;
        await page.waitForFunction(() => document.body.textContent.includes("AI 搜图「海边」"));
        // Change Explore search fragment to ANOTHER query while ALREADY on Explore!
        const catReq = waitForSearchQuery("小猫");
        await page.evaluate(() => { window.location.hash = "#tab=photos&sub=explore&q=小猫"; });
        await catReq;
        await page.waitForFunction(() => document.body.textContent.includes("AI 搜图「小猫」"));
        assert.ok(searchQueriesSeen.includes("海边") && searchQueriesSeen.includes("小猫"), `Live Explore hashchange must dispatch both queries, saw: ${JSON.stringify(searchQueriesSeen)}`);
        assert.deepEqual(await readNavHash(), { tab: "photos", sub: "explore", q: "小猫" }, "Live Explore hashchange must leave the address bar on the new query");

        // Deterministic replay of the async-render race: a render() of the UNCHANGED nav state (an in-flight Explore search,
        // subject feed or list load completing; replayed here by a same-task re-render) that lands between the fragment
        // navigation commit and the queued hashchange runs persistNavState(); it must NOT rewrite the URL back to the old
        // nav hash, or the router would route the stale hash instead of the new target.
        await page.waitForSelector('[data-action="photo-toggle-select"]');
        const sunsetReq = waitForSearchQuery("日落");
        await page.evaluate(() => {
          const afterHashchange = window.__e2eAfterHashchange();
          window.location.hash = "#tab=photos&sub=explore&q=日落";
          window.__e2eRerenderUnchangedNav();
          return afterHashchange;
        });
        await sunsetReq;
        await page.waitForFunction(() => document.body.textContent.includes("AI 搜图「日落」"));
        assert.ok(searchQueriesSeen.includes("日落"), `Explore hashchange racing an unchanged-nav re-render must still dispatch the new query, saw: ${JSON.stringify(searchQueriesSeen)}`);
        assert.deepEqual(await readNavHash(), { tab: "photos", sub: "explore", q: "日落" }, "Unchanged-nav re-render must not rewrite a pending fragment navigation back to the old query");

        // Invalid module fragment MUST trigger unified router's invalid-link notice and fall back to store!
        await page.evaluate(() => { window.location.hash = "#tab=invalid_module_xyz"; });
        await page.waitForSelector("#store-results");
        const badHashToast = await page.textContent(".toast");
        assert.ok(badHashToast && badHashToast.includes("无效的跳转链接"), `Invalid live hash fragment must show router notice, got: ${badHashToast}`);
        assert.equal((await readNavHash()).tab, "store", "Invalid live hash fragment must fall back to #tab=store in the address bar");

        // Same race on the invalid-module fallback (the flaky CI symptom): the Explore re-render lands before hashchange runs;
        // the router MUST still reject the target and fall back to store.
        const seaReq2 = waitForSearchQuery("海边");
        await page.evaluate(() => { window.location.hash = "#tab=photos&sub=explore&q=海边"; });
        await seaReq2;
        await page.waitForFunction(() => document.body.textContent.includes("AI 搜图「海边」"));
        await page.evaluate(() => document.querySelector(".toast")?.remove());
        await page.waitForSelector('[data-action="photo-toggle-select"]');
        await page.evaluate(() => {
          const afterHashchange = window.__e2eAfterHashchange();
          window.location.hash = "#tab=invalid_module_xyz";
          window.__e2eRerenderUnchangedNav();
          return afterHashchange;
        });
        await page.waitForSelector("#store-results");
        const racedBadHashToast = await page.textContent(".toast");
        assert.ok(racedBadHashToast && racedBadHashToast.includes("无效的跳转链接"), `Invalid hash racing an unchanged-nav re-render must still show router notice, got: ${racedBadHashToast}`);
        assert.equal((await readNavHash()).tab, "store", "Invalid hash racing an unchanged-nav re-render must end on #tab=store");

        // A NEWER explicit navigation issued after the fragment commit but before its hashchange runs MUST win:
        // the stale hashchange (#tab=photos) must never drag the page or the address bar back.
        const assertStaysOnMine = async (label) => {
          await page.waitForSelector('.nav-tab.active[data-tab="mine"]');
          await page.waitForTimeout(300);
          const st = await page.evaluate(() => ({
            active: Array.from(document.querySelectorAll(".nav-tab.active")).map((el) => el.getAttribute("data-tab")),
            photosUi: Boolean(document.querySelector(".photos-subnav-btn")),
          }));
          assert.deepEqual(st.active, ["mine"], `[${label}] stale hashchange must not switch away from the newer Mine navigation, active tabs: ${JSON.stringify(st.active)}`);
          assert.equal(st.photosUi, false, `[${label}] stale #tab=photos hashchange must not render Photos`);
          assert.equal((await readNavHash()).tab, "mine", `[${label}] address bar must stay on #tab=mine`);
        };
        await page.evaluate(() => {
          const afterHashchange = window.__e2eAfterHashchange();
          window.location.hash = "#tab=photos";
          document.querySelector('.nav-tab[data-tab="mine"]').click();
          return afterHashchange;
        });
        await assertStaysOnMine("explicit Mine tab click");

        await page.click('.nav-tab[data-tab="store"]');
        await page.waitForSelector("#store-results");
        await page.evaluate(() => {
          const afterHashchange = window.__e2eAfterHashchange();
          window.location.hash = "#tab=photos";
          window.__onNotificationDeepLink__("/#tab=mine");
          return afterHashchange;
        });
        await assertStaysOnMine("notification deep link /#tab=mine");
        // Re-selecting the CURRENT target is still an explicit navigation: clicking Mine while already on Mine (scrollY 0)
        // right after a #tab=photos fragment commit must keep Mine, not be skipped as a passive re-render.
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.evaluate(() => {
          const afterHashchange = window.__e2eAfterHashchange();
          window.location.hash = "#tab=photos";
          document.querySelector('.nav-tab[data-tab="mine"]').click();
          return afterHashchange;
        });
        await assertStaysOnMine("re-click current Mine tab");

        const openExploreSearch = async (q) => {
          const req = waitForSearchQuery(q);
          await page.evaluate((query) => { window.location.hash = `#tab=photos&sub=explore&q=${query}`; }, q);
          await req;
          await page.waitForFunction((query) => document.body.textContent.includes(`AI 搜图「${query}」`), q);
          await page.waitForSelector('#photo-ai-search-input');
          await page.waitForSelector('[data-action="photo-toggle-select"]');
        };

        // Re-submitting the SAME committed Explore query (Enter) right after an invalid-hash commit must keep that search.
        await openExploreSearch("小猫");
        const catResubmitReq = waitForSearchQuery("小猫");
        await page.evaluate(() => document.querySelector(".toast")?.remove());
        await page.evaluate(() => {
          const afterHashchange = window.__e2eAfterHashchange();
          window.location.hash = "#tab=invalid_module_xyz";
          const input = document.getElementById("photo-ai-search-input");
          input.value = "小猫";
          input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
          return afterHashchange;
        });
        await catResubmitReq;
        await page.waitForTimeout(300);
        assert.deepEqual(await readNavHash(), { tab: "photos", sub: "explore", q: "小猫" }, "Re-submitting the same Explore query must win over the stale invalid-hash hashchange");
        assert.equal(await page.locator("#store-results").count(), 0, "Re-submitted Explore search must not be dragged back to the store fallback");
        assert.ok((await page.textContent("body")).includes("AI 搜图「小猫」"), "Re-submitted Explore search results must stay rendered");

        // An UNSUBMITTED search-box draft is not navigation state: a passive re-render racing a #tab=mine fragment commit
        // must neither write the draft into the URL nor override the pending Mine navigation.
        await openExploreSearch("海边");
        await page.evaluate(() => {
          const input = document.getElementById("photo-ai-search-input");
          input.value = "日落";
          input.dispatchEvent(new Event("input", { bubbles: true }));
        });
        await page.evaluate(() => {
          const afterHashchange = window.__e2eAfterHashchange();
          window.location.hash = "#tab=mine";
          window.__e2eRerenderUnchangedNav();
          return afterHashchange;
        });
        await assertStaysOnMine("unsubmitted search draft + passive re-render");
        await page.unroute("**/api/family/photos/search");
      }

      await dispatchSwClick(swWorker, "/s/sample-pack");
      await page.waitForSelector(".modal-card .detail-content");
      assert.ok((await page.textContent(".modal-card")).includes("示例宠物包"), "Real SW notificationclick must hand off to live page and open share detail");
      await page.click('[data-action="close-detail"]');

      // (5a-3) Reused canonical share tab (/s/A -> SW click /s/B): updates location & BOOT.shareId so BOTH reload and 500-retry target B!
      {
        const bctxShare = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        await mockAvatars(bctxShare);
        await bctxShare.addCookies([
          { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
        ]);
        const pageShare = await bctxShare.newPage();
        await pageShare.goto(`${ctx.baseUrl}/s/family-hub-android`, { waitUntil: "networkidle" });
        await pageShare.waitForSelector(".detail-card .detail-content");
        await pageShare.waitForFunction(async () => Boolean((await navigator.serviceWorker.ready)?.active));
        assert.ok(pageShare.url().endsWith("/s/family-hub-android"));
        const swShare = bctxShare.serviceWorkers()[0] || await bctxShare.waitForEvent("serviceworker");

        // SW click targeting share B while tab displays share A
        await dispatchSwClick(swShare, "/s/sample-pack");
        await pageShare.waitForFunction(() => window.location.pathname === "/s/sample-pack" && document.querySelector(".detail-card")?.textContent?.includes("示例宠物包"));
        assert.ok(pageShare.url().endsWith("/s/sample-pack"), `Reused share tab URL must update to /s/sample-pack, got: ${pageShare.url()}`);

        // Reload MUST stay on share B (NOT return to A!)
        await pageShare.reload({ waitUntil: "networkidle" });
        await pageShare.waitForSelector(".detail-card .detail-content");
        assert.ok(pageShare.url().endsWith("/s/sample-pack"), "Reloading reused share tab must stay on /s/sample-pack");
        assert.ok((await pageShare.textContent(".detail-card")).includes("示例宠物包"), "Reloaded share tab must render share B");

        // SW click targeting share C (/s/family-hub-android) when first fetch fails 500 -> Retry button MUST retry C (NOT B)!
        let failShareCOnce = true;
        const retriedShareUrls = [];
        await pageShare.route("**/api/family/shares/*", async (route) => {
          retriedShareUrls.push(new URL(route.request().url()).pathname);
          if (failShareCOnce && route.request().url().endsWith("/api/family/shares/family-hub-android")) {
            failShareCOnce = false;
            await route.fulfill({
              status: 500,
              contentType: "application/json",
              body: JSON.stringify({ error: "temporary_error", message: "服务暂时不可用" }),
            });
            return;
          }
          await route.continue();
        });
        await dispatchSwClick(swShare, "/s/family-hub-android");
        await pageShare.waitForSelector('[data-action="retry-single-share"]');
        assert.ok(pageShare.url().endsWith("/s/family-hub-android"), "Failed share-to-share navigation must still update URL to /s/family-hub-android");
        retriedShareUrls.length = 0;
        await pageShare.click('[data-action="retry-single-share"]');
        await pageShare.waitForSelector(".detail-card .detail-content");
        assert.deepEqual(retriedShareUrls, ["/api/family/shares/family-hub-android"], "Retry button must retry the new target share, not the old share");
        assert.ok((await pageShare.textContent(".detail-card")).includes("Family Hub 安卓 App"));
        await bctxShare.close();
      }

      // (5a-4) Real browser bootstrap() rapid-search race: delayed boot request + explicit wrapped Explore target MUST NOT clobber user's manual search!
      {
        const bctxRace = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        await mockAvatars(bctxRace);
        await bctxRace.addCookies([
          { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
        ]);
        const pageRace = await bctxRace.newPage();
        // Pre-seed Explore nav state so Explore UI renders before boot completes
        // 只面向顶层页面：同源缩略图 iframe 与父页共享 sessionStorage（见 Part C 注释）
        await pageRace.addInitScript(() => {
          if (window !== window.top) return;
          try {
            window.sessionStorage.setItem("family_hub_nav_state_v1", JSON.stringify({ tab: "photos", sub: "explore" }));
            window.sessionStorage.setItem("family_hub_active_tab", "photos");
          } catch {}
        });
        let releaseDelayedBoot = null;
        let resolveBootDelayedReached = null;
        const bootDelayedReached = new Promise((resolve) => {
          resolveBootDelayedReached = resolve;
        });
        await pageRace.route("**/api/family/notifications/config", async (route) => {
          if (resolveBootDelayedReached) {
            resolveBootDelayedReached();
            resolveBootDelayedReached = null;
            await new Promise((r) => { releaseDelayedBoot = r; });
          }
          await route.continue();
        });
        const raceQueries = [];
        await pageRace.route("**/api/family/photos/search", async (route) => {
          let body = {};
          try { body = JSON.parse(route.request().postData() || "{}"); } catch {}
          if (body.query) raceQueries.push(body.query);
          await route.continue();
        });

        const explicitExploreTarget = encodeURIComponent("/#tab=photos&sub=explore&q=delayed-boot-target");
        const navPromise = pageRace.goto(`${ctx.baseUrl}/?target=${explicitExploreTarget}`, { waitUntil: "domcontentloaded" });
        await bootDelayedReached;
        await pageRace.waitForSelector("#photo-ai-search-input");
        // User manually submits a search BEFORE the delayed boot request finishes!
        await pageRace.fill("#photo-ai-search-input", "手动搜猫");
        await pageRace.click('[data-action="photo-search-submit"]');
        await pageRace.waitForFunction(() => document.body.textContent.includes("AI 搜图「手动搜猫」"));
        // Now release the delayed boot request so bootstrap() finishes!
        releaseDelayedBoot();
        await navPromise;
        await pageRace.waitForTimeout(250);
        const finalText = await pageRace.textContent("#app");
        assert.ok(finalText && finalText.includes("AI 搜图「手动搜猫」"), "Manual search submitted during delayed boot must NOT be replaced by explicit startup target");
        assert.ok(!raceQueries.includes("delayed-boot-target"), `Explicit delayed startup Explore target must be skipped after manual search, queries seen: ${JSON.stringify(raceQueries)}`);
        await bctxRace.close();
      }

      // (5b) Old pre-hotfix Hub client (no router listener / never ACKs) -> live SW falls back to client.navigate(targetUrl)
      {
        const bctxOld = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        await mockAvatars(bctxOld);
        await bctxOld.addCookies([
          { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
        ]);
        const pageOld = await bctxOld.newPage();
        // First load real app to install/activate real family-sw.js
        await pageOld.goto(`${ctx.baseUrl}/#tab=store`, { waitUntil: "networkidle" });
        await pageOld.waitForFunction(async () => Boolean((await navigator.serviceWorker.ready)?.active));
        // Now serve a pre-hotfix shell on "/" that has NO FAMILY_HUB_NAVIGATE listener and never ACKs
        let servePreHotfix = true;
        await pageOld.route(`${ctx.baseUrl}/`, async (route) => {
          if (servePreHotfix) {
            servePreHotfix = false;
            await route.fulfill({
              status: 200,
              contentType: "text/html; charset=utf-8",
              body: "<!doctype html><html><body><div id='pre-hotfix-shell'>Old Hub Tab</div></body></html>",
            });
          } else {
            await route.continue();
          }
        });
        await pageOld.goto(`${ctx.baseUrl}/`, { waitUntil: "load" });
        await pageOld.waitForSelector("#pre-hotfix-shell");
        const swOld = bctxOld.serviceWorkers()[0] || await bctxOld.waitForEvent("serviceworker");

        // First prove live SW fallback when navigate() returns null (unusable client) -> continues to openWindow instead of abandoning!
        const nullNavFallbackUrls = await swOld.evaluate(async (t) => {
          const calls = [];
          const origFocus = typeof WindowClient !== "undefined" ? WindowClient.prototype.focus : null;
          const origNav = typeof WindowClient !== "undefined" ? WindowClient.prototype.navigate : null;
          const origOpen = self.clients.openWindow;
          if (origFocus) WindowClient.prototype.focus = async function () { return this; };
          if (origNav) WindowClient.prototype.navigate = async function () { return null; };
          self.clients.openWindow = async (u) => { calls.push(u); return null; };
          try {
            const ev = new Event("notificationclick");
            let waitPromise = Promise.resolve();
            ev.notification = { close() {}, data: { target: t, url: t } };
            ev.waitUntil = (pr) => { waitPromise = Promise.resolve(pr); };
            self.dispatchEvent(ev);
            await waitPromise;
          } finally {
            if (origFocus) WindowClient.prototype.focus = origFocus;
            if (origNav) WindowClient.prototype.navigate = origNav;
            self.clients.openWindow = origOpen;
          }
          return calls;
        }, "/s/sample-pack");
        assert.deepEqual(nullNavFallbackUrls, [`${ctx.baseUrl}/s/sample-pack`], "When WindowClient.navigate() returns null, live SW must continue fallback to openWindow");

        // Now real navigate() succeeds and loads /s/sample-pack into the old pre-hotfix tab!
        await dispatchSwClick(swOld, "/s/sample-pack");
        await pageOld.waitForSelector(".detail-card .detail-content");
        assert.ok(pageOld.url().endsWith("/s/sample-pack"), `Old pre-hotfix client must be navigated to /s/sample-pack, got: ${pageOld.url()}`);
        assert.ok((await pageOld.textContent(".detail-card")).includes("示例宠物包"));

        // (5c) Pingvin-only client: live SW MUST NOT reuse /admin client and must invoke openWindow(canonicalUrl)
        await pageOld.route(`${ctx.baseUrl}/admin`, (route) =>
          route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><html><body><div id='pingvin-admin'>Pingvin Admin</div></body></html>" })
        );
        await pageOld.goto(`${ctx.baseUrl}/admin`, { waitUntil: "load" });
        await pageOld.waitForSelector("#pingvin-admin");
        const openedBySw = await swOld.evaluate(async (t) => {
          const calls = [];
          const origOpen = self.clients.openWindow;
          self.clients.openWindow = async (u) => { calls.push(u); return null; };
          try {
            const ev = new Event("notificationclick");
            let waitPromise = Promise.resolve();
            ev.notification = { close() {}, data: { target: t, url: t } };
            ev.waitUntil = (pr) => { waitPromise = Promise.resolve(pr); };
            self.dispatchEvent(ev);
            await waitPromise;
          } finally {
            self.clients.openWindow = origOpen;
          }
          return calls;
        }, "/s/sample-pack");
        assert.deepEqual(openedBySw, [`${ctx.baseUrl}/s/sample-pack`], "Live SW with only Pingvin /admin client must call clients.openWindow with canonical target");
        assert.ok(pageOld.url().endsWith("/admin"), "Pingvin /admin tab must NOT be hijacked by notificationclick");

        // (5d) True ZERO-WINDOW test: close ALL pages in bctxOld (clients.matchAll() === 0), dispatch notificationclick on the live SW, and open/load the delivered URL in a real Chromium window!
        await pageOld.close();
        assert.equal(bctxOld.pages().length, 0, "Context must have 0 open windows for true no-window SW test");
        const noWinResult = await swOld.evaluate(async (t) => {
          const beforeClients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
          const calls = [];
          const origOpen = self.clients.openWindow;
          self.clients.openWindow = async (u) => {
            calls.push(u);
            return null;
          };
          try {
            const ev = new Event("notificationclick");
            let waitPromise = Promise.resolve();
            ev.notification = { close() {}, data: { target: t, url: t } };
            ev.waitUntil = (pr) => { waitPromise = Promise.resolve(pr); };
            self.dispatchEvent(ev);
            await waitPromise;
          } finally {
            self.clients.openWindow = origOpen;
          }
          return { windowCount: beforeClients.length, calls };
        }, "/s/sample-pack");
        assert.equal(noWinResult.windowCount, 0, "Live SW must observe literally 0 WindowClients in true no-window state");
        assert.deepEqual(noWinResult.calls, [`${ctx.baseUrl}/s/sample-pack`], "Zero-window SW notificationclick must request canonical /s/sample-pack");
        // Verify Chromium actually opens and loads the delivered URL cleanly with zero prior tabs
        const openedPage = await bctxOld.newPage();
        await openedPage.goto(noWinResult.calls[0], { waitUntil: "networkidle" });
        await openedPage.waitForSelector(".detail-card .detail-content");
        assert.ok(openedPage.url().endsWith("/s/sample-pack"));
        assert.ok((await openedPage.textContent(".detail-card")).includes("示例宠物包"), "Opened window from zero-window SW target must render share content");
        await bctxOld.close();
      }

      assert.deepEqual(errors, [], `JS errors in 10A: ${errors.join("; ")}`);
      await bctx.close();
    }

    // 10B. M1 + M7: Unauthorized & deleted canonical /s/:id with NO existing window -> toast + return to list; unbound Photos onboarding leads to ⚙ + bind/unbind works
    {
      const bctxFam = await browser.newContext({ viewport: { width: 390, height: 844 } });
      await mockAvatars(bctxFam);
      await bctxFam.addCookies([
        { name: "access_token", value: ctx.familyCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
      ]);

      // (1) M1: Direct canonical /s/owner-private-doc with NO existing Hub window -> toast + returns to list view (NOT stuck on error card!)
      const pageDirectPriv = await bctxFam.newPage();
      await pageDirectPriv.goto(`${ctx.baseUrl}/s/owner-private-doc`, { waitUntil: "networkidle" });
      await pageDirectPriv.waitForSelector("#store-results");
      assert.equal(await pageDirectPriv.locator('.gate-card[data-state="share-error"]').count(), 0, "Canonical /s/:id private error must NOT stay on error card");
      const toastDirectPriv = await pageDirectPriv.textContent(".toast");
      assert.ok(toastDirectPriv && toastDirectPriv.includes("无权访问"), `Expected canonical /s/:id unauthorized toast, got: ${toastDirectPriv}`);
      await pageDirectPriv.close();

      // (2) M1: Direct canonical /s/deleted-share-missing with NO existing Hub window -> toast + returns to list view
      const pageDirectDel = await bctxFam.newPage();
      await pageDirectDel.goto(`${ctx.baseUrl}/s/deleted-share-missing`, { waitUntil: "networkidle" });
      await pageDirectDel.waitForSelector("#store-results");
      assert.equal(await pageDirectDel.locator('.gate-card[data-state="share-error"]').count(), 0, "Canonical /s/:id deleted error must NOT stay on error card");
      const toastDirectDel = await pageDirectDel.textContent(".toast");
      assert.ok(toastDirectDel && (toastDirectDel.includes("不存在") || toastDirectDel.includes("已删除")), `Expected canonical /s/:id deleted toast, got: ${toastDirectDel}`);
      await pageDirectDel.close();

      // (3) Hash share fallback + M7 unbound Photos onboarding -> leads to ⚙ gear with bind/unbind actions (NO open-cloud-photos button outside gear!)
      const pageFam = await bctxFam.newPage();
      await pageFam.goto(`${ctx.baseUrl}/#share=owner-private-doc`, { waitUntil: "networkidle" });
      await pageFam.waitForSelector("#store-results");
      assert.equal(await pageFam.locator(".modal-card").count(), 0, "Unauthorized deep-link must fall back cleanly without stuck modal");
      const toastUnauth = await pageFam.textContent(".toast");
      assert.ok(toastUnauth && toastUnauth.includes("无权访问"), `Expected unauthorized fallback toast, got: ${toastUnauth}`);

      await pageFam.click('[data-action="nav-photos"]');
      await pageFam.waitForSelector(".photos-topbar");
      await pageFam.waitForSelector(".photo-state-msg");
      const unboundMsg = await pageFam.textContent(".photo-state-msg");
      assert.ok(unboundMsg && unboundMsg.includes("暂未绑定云相册"), `Unbound account must keep clean onboarding state, got: ${unboundMsg}`);
      assert.equal(
        await pageFam.locator('.photo-gallery [data-action="open-cloud-photos"]').count(),
        0,
        "Unbound Photos first screen must NOT expose open-cloud-photos outside the ⚙ gear"
      );
      await pageFam.click('.photo-gallery [data-action="open-photos-settings"]');
      await pageFam.waitForSelector('[data-modal-id="photos-settings"]');
      const modalText = await pageFam.textContent('[data-modal-id="photos-settings"]');
      assert.ok(modalText && modalText.includes("未绑定"), "Unbound Photos ⚙ menu must show 未绑定 status");
      await pageFam.waitForSelector('#photos-bind-key-input');

      // Bind account directly from ⚙ gear modal -> becomes 已绑定 with 解除绑定 action -> unbind back to 未绑定!
      await pageFam.fill('#photos-bind-key-input', ctx.mockImmich.bindableKey);
      await pageFam.click('[data-action="photos-bind-submit"]');
      await pageFam.waitForSelector('[data-modal-id="photos-settings"] [data-action="photos-unbind"]');
      const boundModalText = await pageFam.textContent('[data-modal-id="photos-settings"]');
      assert.ok(boundModalText && boundModalText.includes("已绑定") && boundModalText.includes("family-photos@example.com"), `Expected bound gear status, got: ${boundModalText}`);

      await pageFam.click('[data-action="photos-unbind"]');
      await pageFam.waitForSelector('#fh-dialog-ok');
      await pageFam.click('#fh-dialog-ok');
      await pageFam.waitForSelector('#photos-bind-key-input');
      const unboundAgainText = await pageFam.textContent('[data-modal-id="photos-settings"]');
      assert.ok(unboundAgainText && unboundAgainText.includes("未绑定"), "Unbind in Photos ⚙ gear must return account to 未绑定 state");
      await bctxFam.close();
    }

    // 10C. Flow-bound login resume: real local OAuth fixture callback (/api/family/auth/start -> /api/oauth/auth -> /api/oauth/callback -> Set-Cookie + 302 /), post-login cleanup, unauthorized resume fallback, and TWO-TAB cross-account isolation!
    {
      let nextOAuthCookie = ctx.ownerCookie;
      const recordedRedirectLocations = [];
      const oauthGateway = http.createServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname.startsWith("/api/oauth/auth/")) {
          const provider = u.pathname.slice("/api/oauth/auth/".length) || "microsoft";
          const loc = `/api/oauth/callback/${encodeURIComponent(provider)}?code=local-fixture-code`;
          recordedRedirectLocations.push(loc);
          res.writeHead(302, { Location: loc });
          res.end();
          return;
        }
        if (u.pathname.startsWith("/api/oauth/callback/")) {
          recordedRedirectLocations.push("/");
          res.writeHead(302, {
            Location: "/",
            "Set-Cookie": `${nextOAuthCookie}; Path=/; SameSite=Lax`,
          });
          res.end();
          return;
        }
        // Transparent reverse-proxy to family-hub (just like Caddy in production)
        const target = new URL(req.url, ctx.baseUrl);
        const proxyReq = http.request(
          {
            hostname: target.hostname,
            port: target.port,
            path: target.pathname + target.search,
            method: req.method,
            headers: { ...req.headers, host: target.host },
          },
          (proxyRes) => {
            if (proxyRes.statusCode >= 300 && proxyRes.statusCode < 400 && proxyRes.headers.location) {
              recordedRedirectLocations.push(String(proxyRes.headers.location));
            }
            res.writeHead(proxyRes.statusCode || 500, proxyRes.headers);
            proxyRes.pipe(res);
          }
        );
        proxyReq.on("error", () => {
          if (!res.headersSent) res.writeHead(502);
          res.end("proxy error");
        });
        req.pipe(proxyReq);
      });
      await new Promise((resolve) => oauthGateway.listen(0, "127.0.0.1", resolve));
      const oauthBaseUrl = `http://127.0.0.1:${oauthGateway.address().port}`;

      try {
        // (1) Single-tab real OAuth click login -> NO origin cookie before login -> flow-bound resume opens /s/sample-pack AND cleans sessionStorage + flow cookie!
        const bctxOAuth = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        await mockAvatars(bctxOAuth);
        const pageOAuth = await bctxOAuth.newPage();
        nextOAuthCookie = ctx.ownerCookie;
        await pageOAuth.goto(`${oauthBaseUrl}/?share=sample-pack`, { waitUntil: "networkidle" });
        await pageOAuth.waitForSelector(".gate-card .oauth-btn");
        const stashedObj = await pageOAuth.evaluate(() => JSON.parse(window.sessionStorage.getItem("family_hub_pending_deeplink_v1") || "null"));
        assert.equal(stashedObj && stashedObj.target, "/s/sample-pack", "Unauthenticated deep-link must stash canonical target in tab sessionStorage");
        assert.equal(stashedObj && stashedObj.started, false, "Pending deep-link must start with started=false before login click");
        assert.ok(stashedObj && typeof stashedObj.attemptId === "string" && stashedObj.attemptId.length >= 16, "Pending deep-link must include opaque flow attemptId");
        const cookiesBeforeLogin = await bctxOAuth.cookies(oauthBaseUrl);
        assert.ok(
          !cookiesBeforeLogin.some((c) => c.name === "family_return_to" || c.name === "family_return_attempt" || c.name === "family_auth_flow"),
          "Unauthenticated page load MUST NOT write pending target to any origin-wide cookie"
        );

        // Click the real OAuth login button -> /api/family/auth/start?provider=...&flow=... -> /api/oauth/auth -> /api/oauth/callback -> / -> resumes /s/sample-pack in the initiating tab!
        await pageOAuth.click('.gate-card .oauth-btn');
        await pageOAuth.waitForSelector(".modal-card .detail-content");
        assert.ok((await pageOAuth.textContent(".modal-card")).includes("示例宠物包"), "Initiating tab must resume /s/sample-pack after flow-bound OAuth login");
        const stashedAfterOAuth = await pageOAuth.evaluate(() => window.sessionStorage.getItem("family_hub_pending_deeplink_v1"));
        assert.equal(stashedAfterOAuth, null, "sessionStorage pending target must be cleared after OAuth callback resume");
        const cookiesAfterOAuth = await bctxOAuth.cookies(oauthBaseUrl);
        assert.ok(
          !cookiesAfterOAuth.some((c) => c.name === "family_return_to" || c.name === "family_return_attempt" || c.name === "family_auth_flow"),
          "All return/flow cookies must be cleared after OAuth resume"
        );

        // Navigating to / must stay on list view without replaying the cleared target
        await pageOAuth.goto(`${oauthBaseUrl}/`, { waitUntil: "networkidle" });
        await pageOAuth.waitForSelector("#store-results");
        assert.equal(await pageOAuth.locator(".modal-card .detail-content").count(), 0, "Cleared target must not replay on subsequent load");
        await bctxOAuth.close();

        // (2) Real OAuth login resuming unauthorized /s/owner-private-doc as familyUser -> toast + return to list!
        const bctxUnauthOAuth = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        await mockAvatars(bctxUnauthOAuth);
        const pageUnauthOAuth = await bctxUnauthOAuth.newPage();
        nextOAuthCookie = ctx.familyCookie;
        await pageUnauthOAuth.goto(`${oauthBaseUrl}/s/owner-private-doc`, { waitUntil: "networkidle" });
        await pageUnauthOAuth.waitForSelector(".gate-card .oauth-btn");
        await pageUnauthOAuth.click(".gate-card .oauth-btn");
        await pageUnauthOAuth.waitForSelector("#store-results");
        assert.equal(await pageUnauthOAuth.locator('.gate-card[data-state="share-error"]').count(), 0, "Post-login unauthorized /s/:id must return to list instead of error card");
        assert.equal(await pageUnauthOAuth.locator(".modal-card .detail-content").count(), 0, "Post-login unauthorized share must not remain open");
        const toastPostOAuth = await pageUnauthOAuth.textContent(".toast");
        assert.ok(toastPostOAuth && toastPostOAuth.includes("无权访问"), `Expected unauthorized toast after OAuth resume, got: ${toastPostOAuth}`);
        await bctxUnauthOAuth.close();

        // (3) Two-tab cross-account isolation regression test:
        // Tab A opens sensitive pending target (Cloud Photos search query + share) while logged out.
        // Unrelated Tab B opens / and signs in as familyUser -> Tab B MUST RECEIVE NO TARGET in redirects, URL, or UI!
        // Tab A then reloads / under familyUser's session -> Tab A MUST NOT replay its stale target either!
        const bctxTwoTab = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        await mockAvatars(bctxTwoTab);
        const tabA = await bctxTwoTab.newPage();
        await tabA.goto(`${oauthBaseUrl}/?tab=photos&sub=explore&q=secret-owner-query`, { waitUntil: "networkidle" });
        await tabA.waitForSelector(".gate-card .oauth-btn");
        const tabAStashed = await tabA.evaluate(() => JSON.parse(window.sessionStorage.getItem("family_hub_pending_deeplink_v1") || "null"));
        assert.ok(tabAStashed && tabAStashed.target.includes("secret-owner-query"));
        const cookiesAfterTabA = await bctxTwoTab.cookies(oauthBaseUrl);
        assert.ok(
          !cookiesAfterTabA.some((c) => c.name === "family_return_to" || c.name === "family_return_attempt" || c.name === "family_auth_flow"),
          "Tab A must NOT expose pending target via origin-wide cookie"
        );

        // Tab B (unrelated tab) opens / and signs in as familyUser via real OAuth callback
        recordedRedirectLocations.length = 0;
        const tabB = await bctxTwoTab.newPage();
        nextOAuthCookie = ctx.familyCookie;
        await tabB.goto(`${oauthBaseUrl}/`, { waitUntil: "networkidle" });
        await tabB.waitForSelector(".gate-card .oauth-btn");
        await tabB.click(".gate-card .oauth-btn");
        await tabB.waitForSelector("#store-results");
        // Assert ZERO disclosure of Tab A's pending target to Tab B!
        assert.ok(
          !recordedRedirectLocations.some((loc) => loc.includes("secret-owner-query") || loc.includes("sample-pack")),
          `Unrelated Tab B login redirects MUST NOT contain Tab A's target, got: ${JSON.stringify(recordedRedirectLocations)}`
        );
        assert.ok(!tabB.url().includes("secret-owner-query"), `Tab B URL must not receive Tab A's target, got: ${tabB.url()}`);
        assert.equal(await tabB.locator(".modal-card .detail-content").count(), 0, "Unrelated Tab B must receive NO target modal");
        assert.equal(await tabB.locator("#store-results").count(), 1, "Unrelated Tab B must land cleanly on store list");

        // Now Tab A navigates to / under familyUser's session -> Tab A never initiated login & has no matching authFlowId, so it MUST NOT replay!
        await tabA.goto(`${oauthBaseUrl}/`, { waitUntil: "networkidle" });
        await tabA.waitForSelector("#store-results");
        assert.ok(!tabA.url().includes("secret-owner-query"), "Tab A must not replay stale pending target under Tab B's session");
        assert.equal(await tabA.locator(".modal-card .detail-content").count(), 0, "Tab A MUST NOT replay stale pending deep-link after unrelated Tab B sign-in");
        const tabAStashedAfter = await tabA.evaluate(() => window.sessionStorage.getItem("family_hub_pending_deeplink_v1"));
        assert.equal(tabAStashedAfter, null, "Tab A must clear stale sessionStorage pending target");
        await bctxTwoTab.close();
      } finally {
        await new Promise((resolve) => oauthGateway.close(resolve));
      }
    }

    // 10D. Cloud Photos desktop-visible vs Android WebView-hidden uploader gating + 390px mobile APK detail long sha256 wrapping (0 overflow)
    {
      const injectedToken = "verylongunbrokentokenwithoutspaces1234567890";
      const longShaDesc = `Mikan Hub v2.3.4 正式版安装包 sha256=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef_${injectedToken}`;

      const bctxMob = await browser.newContext({
        viewport: { width: 390, height: 844 },
        userAgent: "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Mobile Safari/537.36 FamilyHubAndroid/2.3.4",
      });
      await mockAvatars(bctxMob);
      await bctxMob.addCookies([
        { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
      ]);
      const pageMob = await bctxMob.newPage();

      // (1) Android WebView (even without backup bridge): desktop-uploader.zip MUST be hidden inside Photos ⚙ settings
      await pageMob.goto(`${ctx.baseUrl}/#tab=photos`, { waitUntil: "networkidle" });
      await pageMob.waitForSelector(".photos-topbar");
      await pageMob.click('[data-action="open-photos-settings"]');
      await pageMob.waitForSelector('[data-modal-id="photos-settings"]');
      assert.equal(
        await pageMob.locator('[data-modal-id="photos-settings"] a[href="/api/family/photos/desktop-uploader.zip"]').count(),
        0,
        "Android WebView must NEVER show desktop-uploader.zip in Cloud Photos ⚙ settings"
      );

      // (2) m1: 390px mobile APK detail page with ultra-long unbroken sha256=... string -> assert exact injected token before checking layout
      let apkRouteIntercepted = false;
      await pageMob.route("**/api/family/shares/family-hub-android", async (route) => {
        const orig = await route.fetch();
        const body = await orig.json();
        if (body && body.item) {
          body.item.description = longShaDesc;
          apkRouteIntercepted = true;
        }
        await route.fulfill({
          status: orig.status(),
          headers: orig.headers(),
          body: JSON.stringify(body),
        });
      });
      await pageMob.goto(`${ctx.baseUrl}/s/family-hub-android`, { waitUntil: "networkidle" });
      await pageMob.waitForSelector(".detail-desc");
      assert.equal(apkRouteIntercepted, true, "APK detail route must be intercepted with injected long sha256 description");
      const wrapCheck = await pageMob.evaluate(() => {
        const desc = document.querySelector(".detail-desc");
        const card = document.querySelector(".detail-card");
        const rDesc = desc ? desc.getBoundingClientRect() : null;
        const rCard = card ? card.getBoundingClientRect() : null;
        return {
          text: desc ? desc.textContent : "",
          docOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
          descOverflow: desc ? desc.scrollWidth > desc.clientWidth + 1 : true,
          descRight: rDesc ? rDesc.right : 9999,
          cardRight: rCard ? rCard.right : 0,
          descHeight: rDesc ? rDesc.height : 0,
        };
      });
      assert.ok(wrapCheck.text.includes(injectedToken), `Detail page must render exact injected token (${injectedToken}), got: ${wrapCheck.text}`);
      assert.equal(wrapCheck.docOverflow, false, "390px mobile APK detail page must have ZERO horizontal overflow");
      assert.equal(wrapCheck.descOverflow, false, "Long sha256 description must wrap cleanly inside container");
      assert.ok(wrapCheck.descRight <= wrapCheck.cardRight + 1 && wrapCheck.descRight <= 390, `Long sha256 description must not clip right edge: descRight=${wrapCheck.descRight}, cardRight=${wrapCheck.cardRight}`);
      assert.ok(wrapCheck.descHeight > 36, `Long sha256 description must wrap across multiple lines, got height=${wrapCheck.descHeight}`);
      await bctxMob.close();
    }

    // 10E. [Phase 1 Core 1] SW notificationclick while /api/family/me is pending:
    //      app.js replies FAMILY_HUB_NAVIGATE_QUEUED (extending SW timeout), queues the target until auth state settles,
    //      then routes in-app (or stashes if unauthenticated) and sends final FAMILY_HUB_NAVIGATE_ACK without reload/duplicate window!
    {
      // (a) Authenticated delayed /me + blocked unrelated boot tasks (/store, /mine, /photos/config, /notifications/state):
      //     app.js MUST hand off queued SW click & ACK immediately once /me settles, WITHOUT waiting for unrelated boot tasks!
      const bctxPend = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      await mockAvatars(bctxPend);
      await bctxPend.addCookies([
        { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
      ]);
      const pagePend = await bctxPend.newPage();
      await pagePend.goto(`${ctx.baseUrl}/#tab=store`, { waitUntil: "networkidle" });
      await pagePend.waitForFunction(async () => Boolean((await navigator.serviceWorker.ready)?.active));
      const swPend = bctxPend.serviceWorkers()[0] || await bctxPend.waitForEvent("serviceworker");

      let meInterceptedResolve;
      const meIntercepted = new Promise((r) => { meInterceptedResolve = r; });
      let releaseMe;
      const meGate = new Promise((r) => { releaseMe = r; });
      let holdMeOnce = true;
      await pagePend.route("**/api/family/me", async (route) => {
        if (holdMeOnce) {
          holdMeOnce = false;
          meInterceptedResolve();
          await meGate;
        }
        await route.continue();
      });

      let releaseSlowBootTasks;
      const slowBootGate = new Promise((r) => { releaseSlowBootTasks = r; });
      let holdSlowBoot = true;
      for (const pattern of ["**/api/family/store", "**/api/family/mine", "**/api/family/photos/config", "**/api/family/notifications/state"]) {
        await pagePend.route(pattern, async (route) => {
          if (holdSlowBoot) {
            await slowBootGate;
          }
          await route.continue();
        });
      }

      const gotoProm = pagePend.reload({ waitUntil: "domcontentloaded" });
      await meIntercepted;
      // Dispatch real SW notificationclick while /api/family/me is STILL pending!
      const swClickProm = swPend.evaluate(async (target) => {
        const calls = { navigated: [], opened: [] };
        const origFocus = typeof WindowClient !== "undefined" ? WindowClient.prototype.focus : null;
        const origNav = typeof WindowClient !== "undefined" ? WindowClient.prototype.navigate : null;
        const origOpen = self.clients.openWindow;
        if (origFocus) WindowClient.prototype.focus = async function () { return this; };
        if (origNav) WindowClient.prototype.navigate = async function (u) { calls.navigated.push(u); return this; };
        self.clients.openWindow = async (u) => { calls.opened.push(u); return null; };
        try {
          const ev = new Event("notificationclick");
          ev.notification = { close: () => {}, data: { target, url: target } };
          let waitP = null;
          ev.waitUntil = (p) => { waitP = p; };
          self.dispatchEvent(ev);
          await waitP;
          return calls;
        } finally {
          if (origFocus) WindowClient.prototype.focus = origFocus;
          if (origNav) WindowClient.prototype.navigate = origNav;
          self.clients.openWindow = origOpen;
        }
      }, "/s/sample-pack");

      // Hold /me for 550ms (> 350ms initial SW_NAV_ACK_TIMEOUT_MS) to prove QUEUED extended timeout,
      // then release ONLY /me while /store, /mine, /photos/config, /notifications/state remain BLOCKED!
      await pagePend.waitForTimeout(550);
      releaseMe();
      const [swCalls] = await Promise.all([swClickProm, gotoProm]);
      assert.deepEqual(swCalls.navigated, [], "Queued SW notificationclick during pending /me must NOT fall back to client.navigate()");
      assert.deepEqual(swCalls.opened, [], "Queued SW notificationclick during pending /me must NOT open duplicate window");
      // Target share modal MUST render BEFORE unrelated boot tasks complete!
      await pagePend.waitForSelector(".modal-card .detail-content");
      const detailText = await pagePend.textContent(".modal-card");
      assert.ok(detailText && detailText.includes("示例") && detailText.includes("pet.json"), `Queued SW notification must navigate to /s/sample-pack immediately after /me resolves without waiting for list tasks, got: ${detailText}`);
      // Release unrelated boot tasks cleanly
      holdSlowBoot = false;
      releaseSlowBootTasks();
      await bctxPend.close();

      // (a2) Authenticated delayed /me + blocked list tasks with Hub tab target (/#tab=photos&sub=albums)
      const bctxPendTab = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      await mockAvatars(bctxPendTab);
      await bctxPendTab.addCookies([
        { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
      ]);
      const pagePendTab = await bctxPendTab.newPage();
      await pagePendTab.goto(`${ctx.baseUrl}/#tab=store`, { waitUntil: "networkidle" });
      await pagePendTab.waitForFunction(async () => Boolean((await navigator.serviceWorker.ready)?.active));
      const swPendTab = bctxPendTab.serviceWorkers()[0] || await bctxPendTab.waitForEvent("serviceworker");

      let meTabResolve;
      const meTabHit = new Promise((r) => { meTabResolve = r; });
      let releaseMeTab;
      const meTabGate = new Promise((r) => { releaseMeTab = r; });
      let holdMeTabOnce = true;
      await pagePendTab.route("**/api/family/me", async (route) => {
        if (holdMeTabOnce) {
          holdMeTabOnce = false;
          meTabResolve();
          await meTabGate;
        }
        await route.continue();
      });
      let releaseTabLists;
      const tabListsGate = new Promise((r) => { releaseTabLists = r; });
      let holdTabLists = true;
      for (const pattern of ["**/api/family/store", "**/api/family/mine"]) {
        await pagePendTab.route(pattern, async (route) => {
          if (holdTabLists) await tabListsGate;
          await route.continue();
        });
      }

      const gotoTabProm = pagePendTab.reload({ waitUntil: "domcontentloaded" });
      await meTabHit;
      const swTabClickProm = swPendTab.evaluate(async (target) => {
        const calls = { navigated: [], opened: [] };
        const origFocus = typeof WindowClient !== "undefined" ? WindowClient.prototype.focus : null;
        const origNav = typeof WindowClient !== "undefined" ? WindowClient.prototype.navigate : null;
        const origOpen = self.clients.openWindow;
        if (origFocus) WindowClient.prototype.focus = async function () { return this; };
        if (origNav) WindowClient.prototype.navigate = async function (u) { calls.navigated.push(u); return this; };
        self.clients.openWindow = async (u) => { calls.opened.push(u); return null; };
        try {
          const ev = new Event("notificationclick");
          ev.notification = { close: () => {}, data: { target, url: target } };
          let waitP = null;
          ev.waitUntil = (p) => { waitP = p; };
          self.dispatchEvent(ev);
          await waitP;
          return calls;
        } finally {
          if (origFocus) WindowClient.prototype.focus = origFocus;
          if (origNav) WindowClient.prototype.navigate = origNav;
          self.clients.openWindow = origOpen;
        }
      }, "/#tab=photos&sub=albums");

      await pagePendTab.waitForTimeout(550);
      releaseMeTab();
      const [swTabCalls] = await Promise.all([swTabClickProm, gotoTabProm]);
      assert.deepEqual(swTabCalls.navigated, [], "Hub-tab queued SW click must ACK immediately after /me without waiting for /store & /mine");
      assert.deepEqual(swTabCalls.opened, []);
      await pagePendTab.waitForFunction(() => window.location.hash.includes("tab=photos") && window.location.hash.includes("sub=albums"));
      holdTabLists = false;
      releaseTabLists();
      await bctxPendTab.close();

      // (b) Unauthenticated delayed /me -> queues target, stashes for post-login resume, and ACKs cleanly
      const bctxUnauthPend = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      await mockAvatars(bctxUnauthPend);
      const pageUnauthPend = await bctxUnauthPend.newPage();
      await pageUnauthPend.goto(`${ctx.baseUrl}/`, { waitUntil: "networkidle" });
      await pageUnauthPend.waitForFunction(async () => Boolean((await navigator.serviceWorker.ready)?.active));
      const swUnauthPend = bctxUnauthPend.serviceWorkers()[0] || await bctxUnauthPend.waitForEvent("serviceworker");

      let unauthMeResolve;
      const unauthMeHit = new Promise((r) => { unauthMeResolve = r; });
      let releaseUnauthMe;
      const unauthMeGate = new Promise((r) => { releaseUnauthMe = r; });
      let holdUnauthOnce = true;
      await pageUnauthPend.route("**/api/family/me", async (route) => {
        if (holdUnauthOnce) {
          holdUnauthOnce = false;
          unauthMeResolve();
          await unauthMeGate;
        }
        await route.continue();
      });

      const unauthGotoProm = pageUnauthPend.reload({ waitUntil: "domcontentloaded" });
      await unauthMeHit;
      const swUnauthProm = swUnauthPend.evaluate(async (target) => {
        const calls = { navigated: [], opened: [] };
        const origFocus = typeof WindowClient !== "undefined" ? WindowClient.prototype.focus : null;
        const origNav = typeof WindowClient !== "undefined" ? WindowClient.prototype.navigate : null;
        const origOpen = self.clients.openWindow;
        if (origFocus) WindowClient.prototype.focus = async function () { return this; };
        if (origNav) WindowClient.prototype.navigate = async function (u) { calls.navigated.push(u); return this; };
        self.clients.openWindow = async (u) => { calls.opened.push(u); return null; };
        try {
          const ev = new Event("notificationclick");
          ev.notification = { close: () => {}, data: { target, url: target } };
          let waitP = null;
          ev.waitUntil = (p) => { waitP = p; };
          self.dispatchEvent(ev);
          await waitP;
          return calls;
        } finally {
          if (origFocus) WindowClient.prototype.focus = origFocus;
          if (origNav) WindowClient.prototype.navigate = origNav;
          self.clients.openWindow = origOpen;
        }
      }, "/s/sample-pack");

      await pageUnauthPend.waitForTimeout(550);
      releaseUnauthMe();
      const [swUnauthCalls] = await Promise.all([swUnauthProm, unauthGotoProm]);
      assert.deepEqual(swUnauthCalls.navigated, [], "Unauthenticated queued SW click must ACK cleanly without client.navigate()");
      assert.deepEqual(swUnauthCalls.opened, [], "Unauthenticated queued SW click must ACK cleanly without openWindow()");
      await pageUnauthPend.waitForSelector(".gate-card");
      const stashedPend = await pageUnauthPend.evaluate(() => JSON.parse(window.sessionStorage.getItem("family_hub_pending_deeplink_v1") || "null"));
      assert.ok(stashedPend && stashedPend.target === "/s/sample-pack", `Unauthenticated queued SW click must stash /s/sample-pack for post-login resume, got: ${JSON.stringify(stashedPend)}`);
      await bctxUnauthPend.close();
    }

    // 10F. [Phase 1 Core 2] Immich unbind & rebind must clear ALL binding-scoped photo state (album detail/explore/people/search),
    //      invalidate all in-flight requests, and return cleanly to timeline / unbound onboarding state!
    {
      const bctxBind = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      await mockAvatars(bctxBind);
      await bctxBind.addCookies([
        { name: "access_token", value: ctx.familyCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
      ]);
      const pageBind = await bctxBind.newPage();

      // Pre-bind familyUser via real API so we start from a bound session
      const preBindRes = await fetch(`${ctx.baseUrl}/api/family/photos/binding`, {
        method: "PUT",
        headers: { Cookie: ctx.familyCookie, "Content-Type": "application/json" },
        body: JSON.stringify({ apiKey: ctx.mockImmich.bindableKey }),
      });
      assert.equal(preBindRes.status, 200);

      const oldAlbumId = "11111111-1111-4111-8111-1111111111aa";
      const newAlbumId = "22222222-2222-4222-8222-2222222222bb";
      const oldAssetId = "11111111-1111-4111-8111-111111111101";
      let bindingPhase = "old";
      let exploreFetchCountAfterRebind = 0;
      let recsRefreshCountAfterRebind = 0;
      let holdNextSearch = false;
      let releaseHeldSearch = null;
      let heldSearchHitResolve = null;
      let heldSearchHit = null;
      let holdNextAlbumDetail = false;
      let releaseHeldAlbum = null;
      let heldAlbumHitResolve = null;
      let heldAlbumHit = null;
      let holdNextSmartRuleSave = false;
      let releaseHeldSmartRuleSave = null;
      let heldSmartRuleSaveHitResolve = null;
      let heldSmartRuleSaveHit = null;
      let holdNextPersonHide = false;
      let releaseHeldPersonHide = null;
      let heldPersonHideHitResolve = null;
      let heldPersonHideHit = null;
      let failNextPhotosConfig503 = false;

      await pageBind.route("**/api/family/photos/config", async (route) => {
        if (failNextPhotosConfig503) {
          failNextPhotosConfig503 = false;
          await route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({ error: "immich_unavailable", message: "模拟配置刷新 503" }),
          });
          return;
        }
        await route.continue();
      });

      await pageBind.route("**/api/family/photos/people/bulk-hide", async (route) => {
        if (holdNextPersonHide) {
          holdNextPersonHide = false;
          if (heldPersonHideHitResolve) heldPersonHideHitResolve();
          await new Promise((r) => { releaseHeldPersonHide = r; });
        }
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ok: true }),
        });
      });

      await pageBind.route("**/api/family/photos/albums*", async (route) => {
        const u = new URL(route.request().url());
        if (u.pathname !== "/api/family/photos/albums" || route.request().method() !== "GET") return route.continue();
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            albums: bindingPhase === "old"
              ? [{ id: oldAlbumId, albumName: "旧账号三亚相册", assetCount: 1, shared: false, isOwned: true, isOwner: true, thumbUrl: `/api/family/photos/assets/${oldAssetId}/thumb` }]
              : [{ id: newAlbumId, albumName: "新账号东京相册", assetCount: 1, shared: false, isOwned: true, isOwner: true, thumbUrl: `/api/family/photos/assets/${oldAssetId}/thumb` }],
          }),
        });
      });

      await pageBind.route(`**/api/family/photos/albums/${oldAlbumId}`, async (route) => {
        if (holdNextAlbumDetail) {
          holdNextAlbumDetail = false;
          if (heldAlbumHitResolve) heldAlbumHitResolve();
          await new Promise((r) => { releaseHeldAlbum = r; });
        }
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            id: oldAlbumId,
            albumName: "旧账号三亚相册",
            assetCount: 1,
            isOwned: true,
            isOwner: true,
            items: [{ id: oldAssetId, type: "IMAGE", fileCreatedAt: "2025-12-01T10:00:00Z", thumbUrl: `/api/family/photos/assets/${oldAssetId}/thumb` }],
          }),
        });
      });

      await pageBind.route(`**/api/family/photos/albums/${newAlbumId}`, async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            id: newAlbumId,
            albumName: "新账号东京相册",
            assetCount: 1,
            isOwned: true,
            isOwner: true,
            items: [{ id: oldAssetId, type: "IMAGE", fileCreatedAt: "2025-12-02T10:00:00Z", thumbUrl: `/api/family/photos/assets/${oldAssetId}/thumb` }],
          }),
        });
      });

      await pageBind.route("**/api/family/photos/albums/*/smart-rule", async (route) => {
        const reqUrl = route.request().url();
        const method = route.request().method();
        if (method === "GET") {
          const isOld = reqUrl.includes(oldAlbumId);
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              rule: {
                albumId: isOld ? oldAlbumId : newAlbumId,
                matchMode: "auto",
                keywords: isOld ? "旧规则初始词" : "新账号东京规则",
                autoAdd: false,
              },
            }),
          });
          return;
        }
        if (method === "PUT") {
          let body = {};
          try { body = JSON.parse(route.request().postData() || "{}"); } catch {}
          if (holdNextSmartRuleSave) {
            holdNextSmartRuleSave = false;
            if (heldSmartRuleSaveHitResolve) heldSmartRuleSaveHitResolve();
            await new Promise((r) => { releaseHeldSmartRuleSave = r; });
          }
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              ok: true,
              rule: {
                albumId: reqUrl.includes(oldAlbumId) ? oldAlbumId : newAlbumId,
                matchMode: body.matchMode || "keywords",
                keywords: body.keywords || "",
                autoAdd: Boolean(body.autoAdd),
              },
            }),
          });
          return;
        }
        await route.continue();
      });

      await pageBind.route("**/api/family/photos/recommendations*", async (route) => {
        if (bindingPhase === "rebound-write-test") recsRefreshCountAfterRebind += 1;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            addToExisting: [],
            createNew: [],
            autoAdded: [],
            rules: bindingPhase === "old" ? {} : { [newAlbumId]: { albumId: newAlbumId, matchMode: "auto", keywords: "新账号东京规则", autoAdd: false } },
          }),
        });
      });

      await pageBind.route("**/api/family/photos/people*", async (route) => {
        const u = new URL(route.request().url());
        if (u.pathname !== "/api/family/photos/people" || route.request().method() !== "GET") return route.continue();
        if (bindingPhase === "rebound") exploreFetchCountAfterRebind += 1;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            people: bindingPhase === "old"
              ? [{ id: "person-old-1", name: "旧账号人物示例", thumbUrl: `/api/family/photos/assets/${oldAssetId}/thumb`, isHidden: false }]
              : [{ id: "person-new-1", name: "新账号人物咖喱", thumbUrl: `/api/family/photos/assets/${oldAssetId}/thumb`, isHidden: false }],
          }),
        });
      });

      await pageBind.route("**/api/family/photos/explore*", async (route) => {
        const u = new URL(route.request().url());
        if (u.pathname !== "/api/family/photos/explore" || route.request().method() !== "GET") return route.continue();
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            places: bindingPhase === "old" ? [{ city: "旧账号城市三亚", country: "中国", count: 3, thumbUrl: `/api/family/photos/assets/${oldAssetId}/thumb` }] : [],
            memories: [],
          }),
        });
      });

      await pageBind.route("**/api/family/photos/search", async (route) => {
        let body = {};
        try { body = JSON.parse(route.request().postData() || "{}"); } catch {}
        if (holdNextSearch) {
          holdNextSearch = false;
          if (heldSearchHitResolve) heldSearchHitResolve();
          await new Promise((r) => { releaseHeldSearch = r; });
        }
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            total: 1,
            items: [{ id: oldAssetId, type: "IMAGE", fileCreatedAt: "2025-12-01T10:00:00Z", thumbUrl: `/api/family/photos/assets/${oldAssetId}/thumb`, originalFileName: `old-search-${body.query || "x"}.jpg` }],
          }),
        });
      });

      // Load photos, populate explore/people + album detail, then start an in-flight album detail request right before unbinding
      await pageBind.goto(`${ctx.baseUrl}/#tab=photos&sub=explore`, { waitUntil: "networkidle" });
      await pageBind.waitForFunction(() => document.body.textContent.includes("旧账号人物示例"));

      // Switch to albums and open old album detail
      await pageBind.click('[data-action="photo-subtab"][data-sub="albums"]');
      await pageBind.waitForFunction(() => document.body.textContent.includes("旧账号三亚相册"));
      await pageBind.click(`[data-action="photo-open-album"][data-album-id="${oldAlbumId}"]`);
      await pageBind.waitForFunction((id) => window.location.hash.includes(id), oldAlbumId);

      // Trigger a delayed in-flight album detail fetch right before unbinding
      holdNextAlbumDetail = true;
      heldAlbumHit = new Promise((r) => { heldAlbumHitResolve = r; });
      await pageBind.click('[data-action="photo-album-back"]');
      await pageBind.click(`[data-action="photo-open-album"][data-album-id="${oldAlbumId}"]`);
      await heldAlbumHit;

      // Now unbind from Photos ⚙ settings while album detail request is still in flight!
      await pageBind.click('[data-action="open-photos-settings"]');
      await pageBind.waitForSelector('[data-modal-id="photos-settings"] [data-action="photos-unbind"]');
      await pageBind.click('[data-action="photos-unbind"]');
      await pageBind.waitForSelector("#fh-dialog-ok");
      await pageBind.click("#fh-dialog-ok");
      await pageBind.waitForSelector("#photos-bind-key-input");
      await pageBind.click('[data-modal-id="photos-settings"] [data-action="close-photos-settings"]');

      // Assert returned to timeline unbound onboarding state and URL hash cleared
      await pageBind.waitForSelector(".photo-state-msg");
      const unboundStateText = await pageBind.textContent(".photo-state-msg");
      assert.ok(unboundStateText && unboundStateText.includes("暂未绑定云相册"), `Unbind must return to timeline unbound onboarding state, got: ${unboundStateText}`);
      const hashAfterUnbind = await pageBind.evaluate(() => window.location.hash);
      assert.ok(!hashAfterUnbind.includes(oldAlbumId) && !hashAfterUnbind.includes("sub=albums"), `Unbind must clear album detail from URL hash, got: ${hashAfterUnbind}`);
      const domAfterUnbind = await pageBind.textContent("#app");
      assert.ok(!domAfterUnbind.includes("旧账号三亚相册") && !domAfterUnbind.includes("旧账号人物示例"), "Unbind must clear all old album/people state from DOM");

      // Release the old in-flight album detail request -> MUST be ignored (no stale album detail resurrected!)
      if (releaseHeldAlbum) releaseHeldAlbum();
      await pageBind.waitForTimeout(250);
      const domAfterLateAlbum = await pageBind.textContent("#app");
      assert.ok(domAfterLateAlbum.includes("暂未绑定云相册") && !domAfterLateAlbum.includes("旧账号三亚相册"), "Late in-flight album response after unbind must be completely discarded");

      // Part B: Bind -> open explore + start in-flight AI search -> REBIND -> assert state cleared, in-flight search discarded, fresh explore fetched!
      await pageBind.click('[data-action="open-photos-settings"]');
      await pageBind.fill("#photos-bind-key-input", ctx.mockImmich.bindableKey);
      await pageBind.click('[data-action="photos-bind-submit"]');
      await pageBind.waitForSelector('[data-modal-id="photos-settings"] [data-action="photos-unbind"]');
      await pageBind.click('[data-modal-id="photos-settings"] [data-action="close-photos-settings"]');

      await pageBind.click('[data-action="photo-subtab"][data-sub="explore"]');
      await pageBind.waitForFunction(() => document.body.textContent.includes("旧账号人物示例"));

      holdNextSearch = true;
      heldSearchHit = new Promise((r) => { heldSearchHitResolve = r; });
      await pageBind.fill("#photo-ai-search-input", "换绑前旧搜索");
      await pageBind.click('[data-action="photo-search-submit"]');
      await heldSearchHit;

      // Rebind while search is in flight!
      bindingPhase = "rebound";
      await pageBind.click('[data-action="open-photos-settings"]');
      await pageBind.click('[data-action="photos-toggle-bind-form"]');
      await pageBind.fill("#photos-bind-key-input", ctx.mockImmich.bindableKey);
      await pageBind.click('[data-action="photos-bind-submit"]');
      await pageBind.waitForFunction(() => !document.querySelector("#photos-bind-key-input"));
      await pageBind.click('[data-modal-id="photos-settings"] [data-action="close-photos-settings"]');

      // Must be back on timeline with cleared hash
      const hashAfterRebind = await pageBind.evaluate(() => window.location.hash);
      assert.ok(!hashAfterRebind.includes("sub=explore") && !hashAfterRebind.includes("q="), `Rebind must reset back to timeline hash, got: ${hashAfterRebind}`);
      const activeSubTabAfterRebind = await pageBind.getAttribute('.photos-subnav-btn.active', 'data-sub');
      assert.equal(activeSubTabAfterRebind, "timeline", "Rebind must return to timeline sub-tab");

      // Release held old search -> MUST be discarded!
      if (releaseHeldSearch) releaseHeldSearch();
      await pageBind.waitForTimeout(250);
      const domAfterLateSearch = await pageBind.textContent("#app");
      assert.ok(!domAfterLateSearch.includes("换绑前旧搜索"), "Late in-flight search response from previous binding must be discarded after rebind");

      // Switching to explore after rebind MUST fetch fresh people for the new binding (not cached 旧账号人物示例)!
      await pageBind.click('[data-action="photo-subtab"][data-sub="explore"]');
      await pageBind.waitForFunction(() => document.body.textContent.includes("新账号人物咖喱"));
      assert.ok(exploreFetchCountAfterRebind >= 1, "Explore must reload fresh data after rebind instead of reusing old binding cache");
      const reboundExploreText = await pageBind.textContent("#app");
      assert.ok(!reboundExploreText.includes("旧账号人物示例"), "Old binding people must not leak into rebound explore view");

      // Part C: [Phase 2 Core 2] Stale async write (saveAlbumSmartRule) released AFTER rebind MUST be discarded:
      //         it must NOT write old rule back or close a newly opened smart-rule modal in the new binding!
      bindingPhase = "old";
      await pageBind.click('[data-action="open-photos-settings"]');
      await pageBind.click('[data-action="photos-toggle-bind-form"]');
      await pageBind.fill("#photos-bind-key-input", ctx.mockImmich.bindableKey);
      await pageBind.click('[data-action="photos-bind-submit"]');
      await pageBind.waitForFunction(() => !document.querySelector("#photos-bind-key-input"));
      await pageBind.click('[data-modal-id="photos-settings"] [data-action="close-photos-settings"]');

      await pageBind.click('[data-action="photo-subtab"][data-sub="albums"]');
      await pageBind.waitForFunction(() => document.body.textContent.includes("旧账号三亚相册"));
      await pageBind.click(`[data-action="photo-open-album"][data-album-id="${oldAlbumId}"]`);
      await clickMenuItem(pageBind, `.photo-album-detail-head [data-action="photo-open-smart-rule"][data-album-id="${oldAlbumId}"]`);
      await pageBind.waitForSelector("#edit-rule-keywords");
      await pageBind.fill("#edit-rule-keywords", "旧绑定敏感规则词");

      holdNextSmartRuleSave = true;
      heldSmartRuleSaveHit = new Promise((r) => { heldSmartRuleSaveHitResolve = r; });
      await pageBind.click('[data-action="photo-save-smart-rule"]');
      await heldSmartRuleSaveHit;

      // Rebind to new account while old saveAlbumSmartRule PUT is STILL in flight!
      bindingPhase = "rebound-write-test";
      await pageBind.click('[data-action="close-photo-smart-rule"]');
      await pageBind.click('[data-action="open-photos-settings"]');
      await pageBind.click('[data-action="photos-toggle-bind-form"]');
      await pageBind.fill("#photos-bind-key-input", ctx.mockImmich.bindableKey);
      await pageBind.click('[data-action="photos-bind-submit"]');
      await pageBind.waitForFunction(() => !document.querySelector("#photos-bind-key-input"));
      await pageBind.click('[data-modal-id="photos-settings"] [data-action="close-photos-settings"]');

      // In the NEW binding, open the new album's smart rule modal
      await pageBind.click('[data-action="photo-subtab"][data-sub="albums"]');
      await pageBind.waitForFunction(() => document.body.textContent.includes("新账号东京相册"));
      await pageBind.click(`[data-action="photo-open-album"][data-album-id="${newAlbumId}"]`);
      await clickMenuItem(pageBind, `.photo-album-detail-head [data-action="photo-open-smart-rule"][data-album-id="${newAlbumId}"]`);
      await pageBind.waitForSelector("#edit-rule-keywords");
      const newRuleValBefore = await pageBind.inputValue("#edit-rule-keywords");
      assert.equal(newRuleValBefore, "新账号东京规则");
      recsRefreshCountAfterRebind = 0;

      // NOW release the stale old binding's PUT smart-rule response!
      if (releaseHeldSmartRuleSave) releaseHeldSmartRuleSave();
      await pageBind.waitForTimeout(300);

      // The NEW binding's smart rule modal MUST stay open with its own value, and NO stale recs refresh or old rule leak!
      assert.ok(await pageBind.isVisible("#edit-rule-keywords"), "Stale saveAlbumSmartRule response after rebind must NOT close the new binding's open modal");
      assert.equal(await pageBind.inputValue("#edit-rule-keywords"), "新账号东京规则", "Stale saveAlbumSmartRule response must NOT overwrite new modal input");
      assert.equal(recsRefreshCountAfterRebind, 0, "Stale saveAlbumSmartRule response after rebind must NOT trigger loadPhotoRecommendations(true)");
      const domAfterLateRuleSave = await pageBind.textContent("#app");
      assert.ok(!domAfterLateRuleSave.includes("旧绑定敏感规则词") && !domAfterLateRuleSave.includes("智能归类规则已保存"), "Stale saveAlbumSmartRule response must NOT leak old rule text or toast into new binding");
      await pageBind.click('[data-action="close-photo-smart-rule"]');

      // Part D: [Phase 2 Recheck Core 2] Stale single-person hide ("移除") response after rebind MUST NOT clear new binding's active person search!
      bindingPhase = "old";
      await pageBind.click('[data-action="open-photos-settings"]');
      await pageBind.click('[data-action="photos-toggle-bind-form"]');
      await pageBind.fill("#photos-bind-key-input", ctx.mockImmich.bindableKey);
      await pageBind.click('[data-action="photos-bind-submit"]');
      await pageBind.waitForFunction(() => !document.querySelector("#photos-bind-key-input"));
      await pageBind.click('[data-modal-id="photos-settings"] [data-action="close-photos-settings"]');

      await pageBind.click('[data-action="photo-subtab"][data-sub="explore"]');
      await pageBind.waitForSelector('[data-action="photo-open-person"][data-person-id="person-old-1"]');
      await pageBind.click('[data-action="photo-open-person"][data-person-id="person-old-1"]');
      await pageBind.waitForSelector('[data-action="photo-person-hide-one"][data-person-id="person-old-1"]', { state: "attached" });

      holdNextPersonHide = true;
      heldPersonHideHit = new Promise((r) => { heldPersonHideHitResolve = r; });
      await clickMenuItem(pageBind, '[data-action="photo-person-hide-one"][data-person-id="person-old-1"]');
      await heldPersonHideHit;

      // Rebind to new account while old single-person hide request is STILL in flight!
      bindingPhase = "rebound-hide-test";
      await pageBind.click('[data-action="open-photos-settings"]');
      await pageBind.click('[data-action="photos-toggle-bind-form"]');
      await pageBind.fill("#photos-bind-key-input", ctx.mockImmich.bindableKey);
      await pageBind.click('[data-action="photos-bind-submit"]');
      await pageBind.waitForFunction(() => !document.querySelector("#photos-bind-key-input"));
      await pageBind.click('[data-modal-id="photos-settings"] [data-action="close-photos-settings"]');

      // In NEW binding, open Explore and enter person search for 新账号人物咖喱
      await pageBind.click('[data-action="photo-subtab"][data-sub="explore"]');
      await pageBind.waitForSelector('[data-action="photo-open-person"][data-person-id="person-new-1"]');
      await pageBind.click('[data-action="photo-open-person"][data-person-id="person-new-1"]');
      await pageBind.waitForSelector('[data-action="photo-person-hide-one"][data-person-id="person-new-1"]', { state: "attached" });

      // Release stale old binding's bulk-hide response -> MUST NOT clear new binding's active person search!
      if (releaseHeldPersonHide) releaseHeldPersonHide();
      await pageBind.waitForTimeout(300);
      assert.equal(
        await pageBind.locator('[data-action="photo-person-hide-one"][data-person-id="person-new-1"]').count(),
        1,
        "Stale photo-person-hide-one response after rebind must NOT clear new binding's active person search view"
      );
      const domAfterLatePersonHide = await pageBind.textContent("#app");
      assert.ok(domAfterLatePersonHide.includes("新账号人物咖喱"), "New binding's person search header must remain visible after stale hide resolves");

      // Part E: [Phase 2 Recheck Core 2] Unbind succeeded + /api/family/photos/config returns 503 MUST immediately clear
      //         old photosConfig (email / 已绑定 badge / apiKey) instead of leaving stale bound state in settings modal!
      await pageBind.click('[data-action="open-photos-settings"]');
      await pageBind.waitForSelector('[data-modal-id="photos-settings"] [data-action="photos-unbind"]');
      const boundModalTextBefore = await pageBind.textContent('[data-modal-id="photos-settings"]');
      assert.ok(boundModalTextBefore && boundModalTextBefore.includes("已绑定"), "Settings modal must show 已绑定 before unbind");
      const boundSubBefore = (await pageBind.textContent('[data-modal-id="photos-settings"] .photos-settings-account-sub') || "").trim();
      assert.ok(boundSubBefore && !boundSubBefore.includes("暂未绑定"), `Expected bound account email/sub before unbind, got: ${boundSubBefore}`);

      failNextPhotosConfig503 = true;
      await pageBind.click('[data-action="photos-unbind"]');
      await pageBind.waitForSelector("#fh-dialog-ok");
      await pageBind.click("#fh-dialog-ok");
      await pageBind.waitForSelector('[data-modal-id="photos-settings"] #photos-bind-key-input');
      await pageBind.waitForTimeout(200);
      const modalTextAfter503 = await pageBind.textContent('[data-modal-id="photos-settings"]');
      assert.ok(modalTextAfter503 && modalTextAfter503.includes("未绑定"), `Unbind with 503 config refresh must still show 未绑定, got: ${modalTextAfter503}`);
      assert.ok(!modalTextAfter503.includes("已绑定"), "Unbind with 503 config refresh must NOT keep stale 已绑定 badge");
      assert.ok(!modalTextAfter503.includes(boundSubBefore), `Unbind with 503 config refresh must NOT keep stale old email (${boundSubBefore})`);

      // Clean up familyUser binding
      await fetch(`${ctx.baseUrl}/api/family/photos/binding`, { method: "DELETE", headers: { Cookie: ctx.familyCookie } });
      await bctxBind.close();
    }

    // 10G. Unified global header upload button stays consistent across ALL 3 tabs (Store, Photos, Mine) with zero duplicates or floating FABs.
    {
      const bctxDeskUp = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      await mockAvatars(bctxDeskUp);
      await bctxDeskUp.addCookies([
        { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
      ]);
      const pageDeskUp = await bctxDeskUp.newPage();
      await pageDeskUp.goto(`${ctx.baseUrl}/#tab=store`, { waitUntil: "networkidle" });
      await pageDeskUp.waitForSelector("#store-results");
      assert.equal(await pageDeskUp.locator('header [data-action="open-upload"]').count(), 1, "Desktop Store tab must show global header upload button");
      assert.equal(await pageDeskUp.locator('header [data-action="open-upload"]').isVisible(), true, "Desktop Store global upload button must be visible");

      await pageDeskUp.click('.nav-tab[data-tab="photos"]');
      await pageDeskUp.waitForSelector(".photos-topbar");
      assert.equal(await pageDeskUp.locator('header [data-action="open-upload"]').count(), 1, "Desktop Photos tab must keep consistent global header upload button");
      assert.equal(await pageDeskUp.locator('header [data-action="open-upload"]').isVisible(), true, "Desktop Photos global header upload button must be visible");
      assert.equal(await pageDeskUp.locator(".mobile-upload-fab").count(), 0, "Desktop Photos tab must NOT render mobile upload FAB");
      assert.equal(await pageDeskUp.locator('.photos-topbar [data-action="open-upload"]').count(), 0, "Desktop Photos sub-toolbar must NOT duplicate upload button");
      assert.equal(await pageDeskUp.locator('[data-action="open-upload"]').count(), 1, "Desktop Photos tab must have zero duplicate upload buttons");

      await pageDeskUp.click('.nav-tab[data-tab="mine"]');
      await pageDeskUp.waitForSelector('[data-action="mine-filter"]');
      assert.equal(await pageDeskUp.locator('header [data-action="open-upload"]').count(), 1, "Desktop Mine tab must keep global header upload button");
      await bctxDeskUp.close();
    }

    // 10H. [P1-2] Smart Recommendations minimalist empty state + error state + manual refresh button (Mobile 390px, zero overflow)
    {
      const bctxRecEmpty = await browser.newContext({ viewport: { width: 390, height: 844 } });
      await mockAvatars(bctxRecEmpty);
      await bctxRecEmpty.addCookies([
        { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
      ]);
      const pageRec = await bctxRecEmpty.newPage();

      let recMode = "empty";
      const recRequestUrls = [];
      let dupRequestCount = 0;

      await pageRec.route("**/api/family/photos/recommendations*", async (route) => {
        recRequestUrls.push(route.request().url());
        if (recMode === "error") {
          await route.fulfill({
            status: 502,
            contentType: "application/json",
            body: JSON.stringify({ statusCode: 502, error: "immich_rec_failed", message: "生成整理建议失败" }),
          });
          return;
        }
        if (recMode === "populated") {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              ready: true,
              addToExisting: [],
              createNew: [
                {
                  clusterKey: "2025-10-02..2025-10-03",
                  title: "Kyoto · 2025-10-02 ~ 10-03",
                  startDate: "2025-10-02",
                  endDate: "2025-10-03",
                  count: 24,
                  previews: [{ id: "11111111-1111-4111-8111-111111111101", thumbUrl: "/api/family/photos/assets/11111111-1111-4111-8111-111111111101/thumb" }],
                  items: [{ id: "11111111-1111-4111-8111-111111111101", thumbUrl: "/api/family/photos/assets/11111111-1111-4111-8111-111111111101/thumb" }],
                },
              ],
              autoAdded: [],
              rules: {},
            }),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ready: true, addToExisting: [], createNew: [], autoAdded: [], rules: {} }),
        });
      });

      await pageRec.route("**/api/family/photos/duplicates*", async (route) => {
        dupRequestCount += 1;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ groups: [], totalGroups: 0, totalSavingsBytes: 0 }),
        });
      });

      // (1) Loaded & all-empty -> minimalist single-line empty bar + manual refresh button, zero overflow
      await pageRec.goto(`${ctx.baseUrl}/#tab=photos&sub=explore`, { waitUntil: "networkidle" });
      await pageRec.waitForSelector(".photo-rec-section.photo-rec-empty");
      const emptyText = (await pageRec.textContent(".photo-rec-section.photo-rec-empty")) || "";
      assert.ok(emptyText.includes("智能整理建议 · 暂无待整理"), `Expected minimalist empty copy, got: ${emptyText}`);
      const refreshBtn = pageRec.locator('.photo-rec-section.photo-rec-empty [data-action="photo-recs-refresh"]');
      assert.equal(await refreshBtn.count(), 1, "Empty recommendations state must render manual refresh button");
      assert.equal(await refreshBtn.isVisible(), true, "Manual refresh button must be visible");
      const overflowEmpty = await pageRec.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(overflowEmpty <= 0, `Mobile 390px empty recommendations row must not overflow (got +${overflowEmpty}px)`);
      // 宠物/人物整理已并入「智能整理建议」推荐流：首屏不再有独立的「智能补充与纠错」区块或入口按钮
      assert.equal(await pageRec.locator(".subject-entry-section").count(), 0, "Explore must not render a standalone subject review section");
      assert.equal(await pageRec.locator('[data-action="subject-open"]').count(), 0, "Explore must not render standalone subject review entry buttons");
      assert.ok(!((await pageRec.textContent("main")) || "").includes("智能补充与纠错"), "Explore must not show the legacy 智能补充与纠错 heading");

      // (2) Click manual refresh -> triggers ?refresh=1 & duplicates reload -> transitions to populated card
      const beforeReqCount = recRequestUrls.length;
      const beforeDupCount = dupRequestCount;
      recMode = "populated";
      await refreshBtn.click();
      await pageRec.waitForSelector('.photo-rec-card[data-rec-cluster="2025-10-02..2025-10-03"]');
      assert.ok(recRequestUrls.length > beforeReqCount, "Clicking refresh must trigger recommendations fetch");
      assert.ok(
        recRequestUrls.slice(beforeReqCount).some((u) => u.includes("refresh=1")),
        `Manual refresh must request ?refresh=1, got: ${JSON.stringify(recRequestUrls.slice(beforeReqCount))}`
      );
      assert.ok(dupRequestCount > beforeDupCount, "Clicking refresh must also refresh duplicates");
      assert.equal(await pageRec.locator(".photo-rec-section.photo-rec-empty").count(), 0, "Populated recommendations must replace empty state");

      // (3) Error state on fresh empty load -> minimalist failure bar + working retry button
      recMode = "error";
      await pageRec.goto("about:blank");
      await pageRec.goto(`${ctx.baseUrl}/#tab=photos&sub=explore`, { waitUntil: "networkidle" });
      await pageRec.waitForSelector(".photo-rec-section.photo-rec-empty");
      const errText = (await pageRec.textContent(".photo-rec-section.photo-rec-empty")) || "";
      assert.ok(errText.includes("智能整理建议 · 加载失败"), `Expected minimalist error copy, got: ${errText}`);
      const retryBtn = pageRec.locator('.photo-rec-section.photo-rec-empty [data-action="photo-recs-refresh"]');
      recMode = "empty";
      await retryBtn.click();
      await pageRec.waitForFunction(() => {
        const el = document.querySelector(".photo-rec-section.photo-rec-empty");
        return Boolean(el && el.textContent && el.textContent.includes("智能整理建议 · 暂无待整理"));
      });

      await bctxRecEmpty.close();
      console.log("  [PASS] [P1-2] Smart Recommendations minimalist empty/error state & manual refresh verified on 390px mobile");
    }

    // 10I. [R2 / Minor 2 & Major 5] Non-empty refresh failure hint, slow-duplicates two-path re-entrancy guard, ready:false, and >300-photo cluster parity + 207 partial failure (Mobile 390px)
    {
      const bctxRecR2 = await browser.newContext({ viewport: { width: 390, height: 844 } });
      await mockAvatars(bctxRecR2);
      await bctxRecR2.addCookies([
        { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
      ]);
      const pageR2 = await bctxRecR2.newPage();

      const mkId = (n) => `55555555-5555-4555-8555-${String(n).padStart(12, "0")}`;
      const ids360 = Array.from({ length: 360 }, (_, i) => mkId(i + 1));
      const items300 = ids360.slice(0, 300).map((id) => ({
        id,
        thumbUrl: `/api/family/photos/assets/${id}/thumb`,
      }));

      let r2RecMode = "populated360";
      let holdDuplicates = false;
      let releaseDuplicates = null;
      let recFetchCount = 0;
      const recRequestUrls = [];
      let dupFetchCount = 0;
      let albumCreateMode = "partial207";
      const submittedAlbumBodies = [];
      const retryAssetAddCalls = [];
      const created207AlbumId = mkId(9999);

      await pageR2.route("**/api/family/photos/recommendations*", async (route) => {
        recFetchCount += 1;
        recRequestUrls.push(route.request().url());
        if (r2RecMode === "not-ready") {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ ready: false, addToExisting: [], createNew: [], autoAdded: [], rules: {} }),
          });
          return;
        }
        if (r2RecMode === "empty") {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ ready: true, addToExisting: [], createNew: [], autoAdded: [], rules: {} }),
          });
          return;
        }
        if (r2RecMode === "error") {
          await route.fulfill({
            status: 502,
            contentType: "application/json",
            body: JSON.stringify({ statusCode: 502, error: "immich_album_index_incomplete", message: "相册索引不完整，请稍后重试" }),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            ready: true,
            addToExisting: [],
            createNew: [
              {
                clusterKey: "2026-08-10..2026-08-12",
                title: "Kyoto · 2026-08-10 ~ 08-12",
                startDate: "2026-08-10",
                endDate: "2026-08-12",
                count: 360,
                assetIds: ids360,
                previews: items300.slice(0, 4),
                items: items300,
              },
            ],
            autoAdded: [],
            rules: {},
          }),
        });
      });

      await pageR2.route("**/api/family/photos/duplicates*", async (route) => {
        dupFetchCount += 1;
        if (holdDuplicates) {
          await new Promise((resolve) => {
            releaseDuplicates = resolve;
          });
        }
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ groups: [], totalGroups: 0, totalSavingsBytes: 0 }),
        });
      });

      await pageR2.route("**/api/family/photos/albums", async (route) => {
        if (route.request().method() === "POST") {
          const body = route.request().postDataJSON();
          submittedAlbumBodies.push(body);
          if (albumCreateMode === "partial207") {
            await route.fulfill({
              status: 207,
              contentType: "application/json",
              body: JSON.stringify({
                id: created207AlbumId,
                albumId: created207AlbumId,
                albumName: body.albumName,
                ok: false,
                partial: true,
                added: 300,
                duplicates: 0,
                failedCount: 60,
                failedIds: ids360.slice(300),
                total: 360,
                message: "相册已创建并加入 300 张，另有 60 张加入失败",
              }),
            });
            return;
          }
          await route.fulfill({
            status: 201,
            contentType: "application/json",
            body: JSON.stringify({
              id: mkId(9998),
              albumId: mkId(9998),
              albumName: body.albumName,
              ok: true,
              partial: false,
              added: 360,
              duplicates: 0,
              failedCount: 0,
              total: 360,
            }),
          });
          return;
        }
        await route.continue();
      });

      await pageR2.route(`**/api/family/photos/albums/${created207AlbumId}/assets`, async (route) => {
        if (route.request().method() === "POST") {
          const body = route.request().postDataJSON();
          retryAssetAddCalls.push(body);
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              ok: true,
              partial: false,
              added: Array.isArray(body.ids) ? body.ids.length : 0,
              duplicates: 0,
              failedCount: 0,
              total: Array.isArray(body.ids) ? body.ids.length : 0,
            }),
          });
          return;
        }
        await route.continue();
      });

      // (1) Populated 360-photo card -> non-empty refresh failure keeps card + shows minimalist single-line hint, zero overflow
      await pageR2.goto(`${ctx.baseUrl}/#tab=photos&sub=explore`, { waitUntil: "networkidle" });
      await pageR2.waitForSelector('.photo-rec-card[data-rec-cluster="2026-08-10..2026-08-12"]');
      const cardBadgeText = (await pageR2.textContent('.photo-rec-card[data-rec-cluster="2026-08-10..2026-08-12"] .badge')) || "";
      assert.ok(cardBadgeText.includes("360 张未整理"), `Expected 360 count parity on card badge, got: ${cardBadgeText}`);

      r2RecMode = "error";
      await pageR2.click('.photo-rec-section [data-action="photo-recs-refresh"]');
      await pageR2.waitForSelector(".photo-rec-refresh-error");
      const errHint = (await pageR2.textContent(".photo-rec-refresh-error")) || "";
      assert.ok(errHint.includes("刷新失败"), `Expected minimalist non-empty refresh failure hint, got: ${errHint}`);
      assert.equal(
        await pageR2.locator('.photo-rec-card[data-rec-cluster="2026-08-10..2026-08-12"]').count(),
        1,
        "Non-empty refresh failure must preserve existing recommendation cards"
      );
      const overflowErrHint = await pageR2.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(overflowErrHint <= 0, `Mobile 390px non-empty refresh failure hint must not overflow (got +${overflowErrHint}px)`);

      // (2) Slow duplicates loading -> error-state retry passes relative retryAgeMs (R4 Item 6.3) and refresh button stays disabled/spinning
      r2RecMode = "populated360";
      holdDuplicates = true;
      await pageR2.click('.photo-rec-section [data-action="photo-recs-refresh"]');
      // Wait for recommendations to finish (error hint disappears) while duplicates remain pending!
      await pageR2.waitForFunction(() => !document.querySelector(".photo-rec-refresh-error"));
      const lastRetryUrl = recRequestUrls[recRequestUrls.length - 1] || "";
      assert.ok(
        lastRetryUrl.includes("retryAgeMs="),
        `Error-state refresh retry on loaded recommendations must pass relative retryAgeMs to reuse freshly completed cache, got: ${lastRetryUrl}`
      );
      const nonEmptyRefreshBtn = pageR2.locator('.photo-rec-section [data-action="photo-recs-refresh"]');
      assert.equal(await nonEmptyRefreshBtn.isDisabled(), true, "Non-empty refresh button must stay disabled while duplicates are still loading");
      assert.equal(
        await nonEmptyRefreshBtn.evaluate((el) => el.classList.contains("is-spinning")),
        true,
        "Non-empty refresh button must keep spinning while duplicates are still loading"
      );
      const recCountWhileDupSlow = recFetchCount;
      const dupCountWhileDupSlow = dupFetchCount;
      await pageR2.evaluate(() => {
        const btn = document.querySelector('.photo-rec-section [data-action="photo-recs-refresh"]');
        if (btn) btn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      await pageR2.waitForTimeout(80);
      assert.equal(recFetchCount, recCountWhileDupSlow, "Re-entrant click during slow duplicates must NOT trigger new recommendations fetch");
      assert.equal(dupFetchCount, dupCountWhileDupSlow, "Re-entrant click during slow duplicates must NOT trigger new duplicates fetch");

      // Release slow duplicates -> button becomes enabled again
      holdDuplicates = false;
      if (releaseDuplicates) releaseDuplicates();
      await pageR2.waitForFunction(() => {
        const btn = document.querySelector('.photo-rec-section [data-action="photo-recs-refresh"]');
        return Boolean(btn && !btn.disabled);
      });

      // (3) Major 5 & R3 Major 7: >300-photo cluster confirm count === 360, submitted assetIds.length === 360,
      //     207 partial failure keeps card with pendingAlbumId + 60 pendingFailedIds EVEN when server recompute returns createNew: [],
      //     and clicking retry sends ONLY the 60 failedIds to POST /albums/:albumId/assets (never repeating POST /albums)!
      await pageR2.click('.photo-rec-card[data-rec-cluster="2026-08-10..2026-08-12"] [data-action="photo-rec-create-new"]');
      await pageR2.waitForSelector("#fh-dialog-backdrop");
      const dialogMsg = (await pageR2.textContent(".fh-dialog-msg")) || "";
      assert.ok(dialogMsg.includes("360 张照片"), `Confirm dialog must promise exact 360 photos, got: ${dialogMsg}`);
      albumCreateMode = "partial207";
      await pageR2.click("#fh-dialog-ok");
      await pageR2.waitForSelector('.photo-rec-card[data-rec-cluster="2026-08-10..2026-08-12"] .photo-rec-partial-hint');
      assert.equal(submittedAlbumBodies.length, 1);
      assert.equal(submittedAlbumBodies[0].assetIds.length, 360, "Frontend must submit ALL 360 assetIds (not truncated 300)");
      const partialHintText = (await pageR2.textContent('.photo-rec-card[data-rec-cluster="2026-08-10..2026-08-12"] .photo-rec-partial-hint')) || "";
      assert.ok(partialHintText.includes("300") && partialHintText.includes("60"), `Expected concise 207 hint with 300/60 counts, got: ${partialHintText}`);
      const retryBtnText = (await pageR2.textContent('.photo-rec-card[data-rec-cluster="2026-08-10..2026-08-12"] [data-action="photo-rec-create-new"]')) || "";
      assert.ok(retryBtnText.includes("重试补加 (60)"), `Expected retry button label for 60 remaining photos, got: ${retryBtnText}`);

      // Even if server recompute now returns createNew: [] (because 300/360 were already albumed -> <65% unalbumed!),
      // clicking refresh MUST still preserve the pending 60-photo recovery card!
      r2RecMode = "empty";
      await pageR2.click('.photo-rec-section [data-action="photo-recs-refresh"]');
      await pageR2.waitForFunction(() => {
        const btn = document.querySelector('.photo-rec-section [data-action="photo-recs-refresh"]');
        return Boolean(btn && !btn.disabled);
      });
      assert.equal(
        await pageR2.locator('.photo-rec-card[data-rec-cluster="2026-08-10..2026-08-12"]').count(),
        1,
        "Pending 207 recovery card must survive even when server recompute returns empty createNew"
      );

      // Click retry -> directly calls POST /albums/${created207AlbumId}/assets with ONLY the 60 failedIds, NEVER calls POST /albums again!
      await pageR2.click('.photo-rec-card[data-rec-cluster="2026-08-10..2026-08-12"] [data-action="photo-rec-create-new"]');
      await pageR2.waitForFunction(() => document.querySelectorAll('.photo-rec-card[data-rec-cluster="2026-08-10..2026-08-12"]').length === 0);
      assert.equal(submittedAlbumBodies.length, 1, "207 retry MUST NOT create a duplicate album via POST /albums");
      assert.equal(retryAssetAddCalls.length, 1, "207 retry must call POST /albums/:albumId/assets once");
      assert.deepEqual(retryAssetAddCalls[0].ids, ids360.slice(300), "207 retry must submit ONLY the 60 failedIds");

      // (3b) R3 Major 8: initial-load error retry (loaded === false) omits refresh=1 so freshly completed cache is reused
      r2RecMode = "error";
      await pageR2.goto("about:blank");
      recRequestUrls.length = 0;
      await pageR2.goto(`${ctx.baseUrl}/#tab=photos&sub=explore`, { waitUntil: "networkidle" });
      await pageR2.waitForSelector(".photo-rec-empty");
      r2RecMode = "populated360";
      await pageR2.click('.photo-rec-empty [data-action="photo-recs-refresh"]');
      await pageR2.waitForSelector('.photo-rec-card[data-rec-cluster="2026-08-10..2026-08-12"]');
      const initialRetryUrl = recRequestUrls[recRequestUrls.length - 1] || "";
      assert.ok(
        !initialRetryUrl.includes("refresh=1"),
        `Initial-load error retry must omit refresh=1 to reuse freshly completed cache, got: ${initialRetryUrl}`
      );

      // (3c) R3 Major 7: Ordinary photo picker receiving HTTP 207 keeps ONLY failedIds selected & shows minimalist notice
      let picker207AlbumId = "";
      let pickerFailedId = "";
      await pageR2.route("**/api/family/photos/albums/*/assets", async (route) => {
        if (route.request().method() === "POST" && !route.request().url().includes(created207AlbumId)) {
          const body = route.request().postDataJSON();
          const reqIds = Array.isArray(body.ids) ? body.ids : [];
          if (reqIds.length >= 2) {
            pickerFailedId = reqIds[reqIds.length - 1];
            await route.fulfill({
              status: 207,
              contentType: "application/json",
              body: JSON.stringify({
                ok: false,
                partial: true,
                added: reqIds.length - 1,
                duplicates: 0,
                failedCount: 1,
                failedIds: [pickerFailedId],
                total: reqIds.length,
                message: `已加入 ${reqIds.length - 1} 张，另有 1 张加入失败`,
              }),
            });
            return;
          }
        }
        await route.continue();
      });

      await pageR2.goto(`${ctx.baseUrl}/#tab=photos&sub=timeline`, { waitUntil: "networkidle" });
      await pageR2.waitForSelector(".photo-tile");
      await pageR2.click('[data-action="photo-toggle-select"]');
      const tileCount = await pageR2.locator(".photo-tile").count();
      assert.ok(tileCount >= 2, `Expected >=2 timeline tiles for picker 207 test, got ${tileCount}`);
      await pageR2.locator(".photo-tile").nth(0).click();
      await pageR2.locator(".photo-tile").nth(1).click();
      await pageR2.click('[data-action="photo-batch-album"]');
      await pageR2.waitForSelector('[data-action="photo-picker-choose"]');
      picker207AlbumId = (await pageR2.locator('[data-action="photo-picker-choose"]').first().getAttribute("data-album-id")) || "";
      assert.ok(picker207AlbumId, "Picker must list an editable album");
      await pageR2.locator('[data-action="photo-picker-choose"]').first().click();
      await pageR2.waitForSelector(".photo-picker-partial-notice");
      const pickerNotice = (await pageR2.textContent(".photo-picker-partial-notice")) || "";
      assert.ok(pickerNotice.includes("1 张失败"), `Expected concise 207 picker notice, got: ${pickerNotice}`);
      const pickerModalTitle = (await pageR2.textContent(".modal-title")) || "";
      assert.ok(pickerModalTitle.includes("(1 项)"), `Picker modal must shrink to ONLY the 1 failedId, got: ${pickerModalTitle}`);
      // Close picker modal -> timeline selection bar must STILL hold ONLY the 1 failedId (not cleared!)
      await pageR2.click('[data-action="close-photo-album-picker"]');
      await pageR2.waitForFunction(() => !document.querySelector(".photo-picker-partial-notice"));
      const selectedCountAfterClose = await pageR2.locator(".photo-tile.is-selected").count();
      assert.equal(selectedCountAfterClose, 1, "Ordinary picker 207 must keep ONLY the 1 failedId selected after closing modal");

      // (4) ready: false -> section stays completely hidden (neither empty bar nor error bar)
      r2RecMode = "not-ready";
      await pageR2.goto("about:blank");
      await pageR2.goto(`${ctx.baseUrl}/#tab=photos&sub=explore`, { waitUntil: "networkidle" });
      await pageR2.waitForTimeout(150);
      assert.equal(await pageR2.locator(".photo-rec-section").count(), 0, "ready:false must hide smart recommendations section completely");

      await bctxRecR2.close();
      console.log("  [PASS] [R2+R3 / Minor 2, Major 5, Major 7 & Major 8] Refresh error hint, slow-dup guard, 207 rec/picker recovery, post-timeout retry cache reuse & ready:false verified on 390px mobile");
    }

    // 10J. [R4 / Items 4, 5 & 6.3] Independent pendingRetryByKey (refresh returns BEFORE 207 for same-group & empty list),
    //      clientRequestId timeout-abort retry idempotency, and ±10min clock-skew-immune retryAgeMs (Mobile 390px)
    {
      const bctxR4 = await browser.newContext({ viewport: { width: 390, height: 844 } });
      await mockAvatars(bctxR4);
      await bctxR4.addCookies([
        { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
      ]);
      const pageR4 = await bctxR4.newPage();

      const mkId = (seq) => `99999999-4444-4444-8444-${String(seq).padStart(12, "0")}`;
      const ids360A = Array.from({ length: 360 }, (_, i) => mkId(1000 + i + 1));
      const ids360B = Array.from({ length: 360 }, (_, i) => mkId(2000 + i + 1));
      const ids5C = Array.from({ length: 5 }, (_, i) => mkId(3000 + i + 1));
      const albumIdA = mkId(9101);
      const albumIdB = mkId(9102);

      const mkClusterPayload = (clusterKey, title, ids) => ({
        ready: true,
        addToExisting: [],
        createNew: [
          {
            clusterKey,
            title,
            startDate: clusterKey.split("..")[0],
            endDate: clusterKey.split("..")[1],
            count: ids.length,
            assetIds: ids,
            previews: ids.slice(0, 4).map((id) => ({ id, thumbUrl: `/api/family/photos/assets/${id}/thumb` })),
            items: ids.slice(0, 20).map((id) => ({ id, thumbUrl: `/api/family/photos/assets/${id}/thumb` })),
          },
        ],
        autoAdded: [],
        rules: {},
      });

      let r4RecMode = "clusterA"; // "clusterA" | "clusterB" | "empty" | "clusterC" | "error"
      const recUrls = [];
      let recFetchResolve = null;

      let holdCreateResolve = null;
      let createInFlightResolve = null;
      let createHandlerMode = "hold207A"; // "hold207A" | "hold207B" | "timeoutOnceRealBackend"
      const createPostCalls = [];
      const retryAddCalls = [];
      let abortedFirstC = false;
      let realBackendCreateCount = 0;

      await pageR4.route("**/api/family/photos/recommendations*", async (route) => {
        recUrls.push(route.request().url());
        if (r4RecMode === "error") {
          await route.fulfill({ status: 502, contentType: "application/json", body: JSON.stringify({ message: "temp error" }) });
        } else if (r4RecMode === "clusterA") {
          await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(mkClusterPayload("2026-09-01..2026-09-03", "镰仓 · 2026-09-01 ~ 09-03", ids360A)) });
        } else if (r4RecMode === "clusterB") {
          await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(mkClusterPayload("2026-09-10..2026-09-12", "札幌 · 2026-09-10 ~ 09-12", ids360B)) });
        } else if (r4RecMode === "clusterC") {
          await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(mkClusterPayload("2026-09-20..2026-09-22", "冲绳 · 2026-09-20 ~ 09-22", ids5C)) });
        } else {
          await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ready: true, addToExisting: [], createNew: [], autoAdded: [], rules: {} }) });
        }
        if (recFetchResolve) {
          const fn = recFetchResolve;
          recFetchResolve = null;
          fn();
        }
      });

      await pageR4.route("**/api/family/photos/duplicates*", async (route) => {
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ groups: [], totalGroups: 0, totalSavingsBytes: 0 }) });
      });

      await pageR4.route("**/api/family/photos/albums", async (route) => {
        if (route.request().method() !== "POST") {
          await route.continue();
          return;
        }
        const postBody = JSON.parse(route.request().postData() || "{}");
        createPostCalls.push(postBody);
        if (createHandlerMode === "hold207A" || createHandlerMode === "hold207B") {
          const isA = createHandlerMode === "hold207A";
          const albId = isA ? albumIdA : albumIdB;
          const ids = isA ? ids360A : ids360B;
          if (createInFlightResolve) {
            const fn = createInFlightResolve;
            createInFlightResolve = null;
            fn();
          }
          await new Promise((resolve) => { holdCreateResolve = resolve; });
          await route.fulfill({
            status: 207,
            contentType: "application/json",
            body: JSON.stringify({
              id: albId,
              albumId: albId,
              albumName: postBody.albumName,
              ok: false,
              partial: true,
              added: 300,
              duplicates: 0,
              failedCount: 60,
              failedIds: ids.slice(300),
              total: 360,
              message: "相册已创建并加入 300 张，另有 60 张加入失败",
            }),
          });
          return;
        }
        if (createHandlerMode === "timeoutOnceRealBackend") {
          if (!abortedFirstC) {
            abortedFirstC = true;
            // Forward to real backend so server completes album creation + caches clientRequestId,
            // while browser request aborts as if client timed out mid-flight!
            const realRes = await fetch(`${ctx.baseUrl}/api/family/photos/albums`, {
              method: "POST",
              headers: { Cookie: ctx.ownerCookie, "Content-Type": "application/json" },
              body: JSON.stringify(postBody),
            });
            assert.equal(realRes.status, 201, "Real backend must complete album creation behind the aborted client request");
            realBackendCreateCount++;
            await route.abort("timedout");
            return;
          }
          // Second attempt from browser goes straight to real backend with SAME clientRequestId!
          await route.continue();
          return;
        }
        await route.continue();
      });

      await pageR4.route("**/api/family/photos/albums/*/assets", async (route) => {
        if (route.request().method() === "POST") {
          const postBody = JSON.parse(route.request().postData() || "{}");
          retryAddCalls.push({ url: route.request().url(), ids: postBody.ids || [] });
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ ok: true, partial: false, added: (postBody.ids || []).length, duplicates: 0, failedCount: 0, total: (postBody.ids || []).length }),
          });
          return;
        }
        await route.continue();
      });

      // (1a) Item 4 Scenario A: Refresh returns SAME group (fresh object ref) BEFORE 207 arrives -> pendingRetryByKey still retains retry UI!
      await pageR4.goto(`${ctx.baseUrl}/#tab=photos&sub=explore`, { waitUntil: "networkidle" });
      await pageR4.waitForSelector('.photo-rec-card[data-rec-cluster="2026-09-01..2026-09-03"]');
      const createInFlightA = new Promise((r) => { createInFlightResolve = r; });
      await pageR4.click('.photo-rec-card[data-rec-cluster="2026-09-01..2026-09-03"] [data-action="photo-rec-create-new"]');
      await pageR4.waitForSelector("#fh-dialog-ok");
      await pageR4.click("#fh-dialog-ok");
      await createInFlightA;

      // Trigger manual refresh while 207 is still in flight; refresh returns FIRST with brand-new clusterA object
      const refreshDoneA = new Promise((r) => { recFetchResolve = r; });
      await pageR4.click('.photo-rec-section [data-action="photo-recs-refresh"]');
      await refreshDoneA;
      await pageR4.waitForFunction(() => {
        const btn = document.querySelector('.photo-rec-section [data-action="photo-recs-refresh"]');
        return Boolean(btn && !btn.disabled);
      });

      // Now release 207 AFTER refresh already replaced state.photoRecs.createNew!
      holdCreateResolve();
      await pageR4.waitForSelector('.photo-rec-card[data-rec-cluster="2026-09-01..2026-09-03"] .photo-rec-partial-hint');
      const retryTextA = (await pageR4.textContent('.photo-rec-card[data-rec-cluster="2026-09-01..2026-09-03"] [data-action="photo-rec-create-new"]')) || "";
      assert.ok(retryTextA.includes("重试补加 (60)"), `Expected pending retry button after pre-207 same-group refresh, got: ${retryTextA}`);

      // Click retry -> MUST call ONLY POST /albums/${albumIdA}/assets with 60 failedIds, NEVER call POST /albums again!
      r4RecMode = "empty";
      const createsBeforeRetryA = createPostCalls.length;
      await pageR4.click('.photo-rec-card[data-rec-cluster="2026-09-01..2026-09-03"] [data-action="photo-rec-create-new"]');
      await pageR4.waitForFunction(() => document.querySelectorAll('.photo-rec-card[data-rec-cluster="2026-09-01..2026-09-03"]').length === 0);
      assert.equal(createPostCalls.length, createsBeforeRetryA, "Scenario A retry must NOT duplicate POST /albums");
      assert.equal(retryAddCalls.length, 1);
      assert.ok(retryAddCalls[0].url.includes(albumIdA));
      assert.deepEqual(retryAddCalls[0].ids, ids360A.slice(300));

      // (1b) Item 4 Scenario B: Refresh returns EMPTY createNew: [] BEFORE 207 arrives -> pendingRetryByKey still restores pending retry card!
      r4RecMode = "clusterB";
      createHandlerMode = "hold207B";
      await pageR4.waitForFunction(() => {
        const btn = document.querySelector('.photo-rec-section [data-action="photo-recs-refresh"]');
        return Boolean(btn && !btn.disabled);
      });
      await pageR4.click('.photo-rec-section [data-action="photo-recs-refresh"]');
      await pageR4.waitForSelector('.photo-rec-card[data-rec-cluster="2026-09-10..2026-09-12"]');

      const createInFlightB = new Promise((r) => { createInFlightResolve = r; });
      await pageR4.click('.photo-rec-card[data-rec-cluster="2026-09-10..2026-09-12"] [data-action="photo-rec-create-new"]');
      await pageR4.waitForSelector("#fh-dialog-ok");
      await pageR4.click("#fh-dialog-ok");
      await createInFlightB;

      // Refresh returns EMPTY list BEFORE 207 arrives!
      r4RecMode = "empty";
      const refreshDoneB = new Promise((r) => { recFetchResolve = r; });
      await pageR4.click('.photo-rec-section [data-action="photo-recs-refresh"]');
      await refreshDoneB;
      await pageR4.waitForFunction(() => document.querySelectorAll('.photo-rec-card[data-rec-cluster="2026-09-10..2026-09-12"]').length === 0);

      // Now 207 arrives AFTER list was already emptied -> card MUST reappear with pending retry state!
      holdCreateResolve();
      await pageR4.waitForSelector('.photo-rec-card[data-rec-cluster="2026-09-10..2026-09-12"] .photo-rec-partial-hint');
      const retryTextB = (await pageR4.textContent('.photo-rec-card[data-rec-cluster="2026-09-10..2026-09-12"] [data-action="photo-rec-create-new"]')) || "";
      assert.ok(retryTextB.includes("重试补加 (60)"), `Expected restored pending retry button after pre-207 empty refresh, got: ${retryTextB}`);

      const createsBeforeRetryB = createPostCalls.length;
      // A successful Retry B also fires an UN-awaited loadPhotoRecommendations(true) (GET ?refresh=1) while the card is
      // removed synchronously. Wait for THAT in-flight response before switching the shared r4RecMode mock below, or a
      // late request (CI load) is served as "clusterC" and replaces the empty state that (2) starts from.
      const retryBRecsRefresh = pageR4.waitForResponse((res) => {
        const u = new URL(res.url());
        return res.request().method() === "GET" && u.pathname === "/api/family/photos/recommendations" && u.searchParams.get("refresh") === "1";
      });
      await pageR4.click('.photo-rec-card[data-rec-cluster="2026-09-10..2026-09-12"] [data-action="photo-rec-create-new"]');
      await pageR4.waitForFunction(() => document.querySelectorAll('.photo-rec-card[data-rec-cluster="2026-09-10..2026-09-12"]').length === 0);
      await (await retryBRecsRefresh).finished();
      assert.equal(createPostCalls.length, createsBeforeRetryB, "Scenario B retry must NOT duplicate POST /albums");
      assert.equal(retryAddCalls.length, 2);
      assert.ok(retryAddCalls[1].url.includes(albumIdB));
      assert.deepEqual(retryAddCalls[1].ids, ids360B.slice(300));

      // (2) Item 5 E2E: One-click create times out on client while backend completes -> retry sends SAME clientRequestId -> zero duplicate album created!
      r4RecMode = "clusterC";
      createHandlerMode = "timeoutOnceRealBackend";
      createPostCalls.length = 0;
      const albumsBeforeC = await (await fetch(`${ctx.baseUrl}/api/family/photos/albums`, { headers: { Cookie: ctx.ownerCookie } })).json();
      const countBeforeC = (albumsBeforeC.albums || []).length;

      await pageR4.waitForFunction(() => {
        const btn = document.querySelector('.photo-rec-empty [data-action="photo-recs-refresh"]');
        return Boolean(btn && !btn.disabled);
      });
      await pageR4.click('.photo-rec-empty [data-action="photo-recs-refresh"]');
      await pageR4.waitForSelector('.photo-rec-card[data-rec-cluster="2026-09-20..2026-09-22"]');

      // First click: client aborts with timeout while real backend finishes creating album
      await pageR4.click('.photo-rec-card[data-rec-cluster="2026-09-20..2026-09-22"] [data-action="photo-rec-create-new"]');
      await pageR4.waitForSelector("#fh-dialog-ok");
      await pageR4.click("#fh-dialog-ok");
      await pageR4.waitForFunction(() => {
        const btn = document.querySelector('.photo-rec-card[data-rec-cluster="2026-09-20..2026-09-22"] [data-action="photo-rec-create-new"]');
        return Boolean(btn && !btn.disabled);
      });
      assert.equal(createPostCalls.length, 1);
      assert.equal(realBackendCreateCount, 1);
      const firstClientReqId = createPostCalls[0].clientRequestId;
      assert.ok(typeof firstClientReqId === "string" && firstClientReqId.length >= 8, `Must send valid clientRequestId, got: ${firstClientReqId}`);

      // Second click: user retries -> sends EXACT SAME clientRequestId -> backend replays 201 without creating a duplicate album!
      await pageR4.click('.photo-rec-card[data-rec-cluster="2026-09-20..2026-09-22"] [data-action="photo-rec-create-new"]');
      await pageR4.waitForSelector("#fh-dialog-ok");
      await pageR4.click("#fh-dialog-ok");
      await pageR4.waitForFunction(() => document.querySelectorAll('.photo-rec-card[data-rec-cluster="2026-09-20..2026-09-22"]').length === 0);
      assert.equal(createPostCalls.length, 2);
      assert.equal(createPostCalls[1].clientRequestId, firstClientReqId, "Retry after create timeout must reuse the exact same clientRequestId");

      const albumsAfterC = await (await fetch(`${ctx.baseUrl}/api/family/photos/albums`, { headers: { Cookie: ctx.ownerCookie } })).json();
      assert.equal(
        (albumsAfterC.albums || []).length,
        countBeforeC + 1,
        "Idempotent retry with same clientRequestId MUST create exactly 1 album on upstream (never 2)"
      );

      // (3) Item 6.3 E2E: Client clock skewed +10 min fast & -10 min slow still emits small relative retryAgeMs!
      r4RecMode = "clusterA";
      await pageR4.click('.photo-rec-empty [data-action="photo-recs-refresh"]');
      await pageR4.waitForSelector('.photo-rec-card[data-rec-cluster="2026-09-01..2026-09-03"]');

      for (const offsetMs of [10 * 60 * 1000, -10 * 60 * 1000]) {
        await pageR4.evaluate((off) => {
          if (!window.__origDateNow) window.__origDateNow = Date.now.bind(Date);
          Date.now = () => window.__origDateNow() + off;
        }, offsetMs);
        r4RecMode = "error";
        await pageR4.click('.photo-rec-section [data-action="photo-recs-refresh"]');
        await pageR4.waitForSelector(".photo-rec-refresh-error");

        r4RecMode = "clusterA";
        // Read the URL of THIS retry request (registered before the click): the error bar clears before the request
        // reaches the route handler, so recUrls[recUrls.length - 1] could still be the previous failed request under load.
        const skewRetryReq = pageR4.waitForRequest((req) => new URL(req.url()).pathname === "/api/family/photos/recommendations");
        await pageR4.click('.photo-rec-section [data-action="photo-recs-refresh"]');
        await pageR4.waitForFunction(() => !document.querySelector(".photo-rec-refresh-error"));
        const urlStr = (await skewRetryReq).url();
        const mAge = /[?&]retryAgeMs=(\d+)/.exec(urlStr);
        assert.ok(mAge, `Expected retryAgeMs query param under clock skew ${offsetMs}ms, got: ${urlStr}`);
        const ageVal = Number(mAge[1]);
        assert.ok(ageVal >= 0 && ageVal < 15000, `retryAgeMs must be small relative elapsed ms under ±10min clock skew, got: ${ageVal}`);
      }
      await pageR4.evaluate(() => {
        if (window.__origDateNow) Date.now = window.__origDateNow;
      });

      await bctxR4.close();
      console.log("  [PASS] [R4 / Items 4, 5 & 6.3] Independent pendingRetryByKey (pre-207 refresh same-group & empty), clientRequestId timeout idempotency & ±10min clock-skew-immune retryAgeMs verified on 390px mobile");
    }

    console.log("  [PASS] [Hotfix] Web deep-link router, auth stash/resume, SW postMessage, Cloud Photos minimalist first screen & 390px APK sha256 wrapping verified");
  }

  // === Scenario 11: [Cache Phase 1] Frontend SWR instant tab switch + out-of-order fencing + post-write invalidation + SW per-user LRU & zero cross-account leakage ===
  {
    const urlObj = new URL(ctx.baseUrl);
    const ownerId = ctx.owner.id;
    const restrictedId = ctx.restrictedUser.id;
    const ownerBucket = `fh-thumbs-v1-u-${ownerId}`;
    const restrictedBucket = `fh-thumbs-v1-u-${restrictedId}`;

    // 11A. Tab-switching SWR instant 0ms render + silent background refresh + out-of-order response fencing
    {
      const bctxSwr = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      await mockAvatars(bctxSwr);
      await bctxSwr.addCookies([
        { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
      ]);
      const pageSwr = await bctxSwr.newPage();
      const swrErrors = [];
      pageSwr.on("pageerror", (e) => swrErrors.push(e.message));

      await pageSwr.goto(`${ctx.baseUrl}/#tab=store`, { waitUntil: "networkidle" });
      await pageSwr.waitForSelector("#store-results .store-card");

      // Confirm SWR cache has user-namespaced keys for store & mine
      const statsInit = await pageSwr.evaluate(() => window.__FAMILY_HUB_CACHE_STATS__());
      assert.ok(statsInit.keys.includes(`${ownerId}::store`), `Expected ${ownerId}::store in SWR cache, got: ${JSON.stringify(statsInit.keys)}`);
      assert.ok(statsInit.keys.includes(`${ownerId}::mine`), `Expected ${ownerId}::mine in SWR cache, got: ${JSON.stringify(statsInit.keys)}`);

      // R2-M03: Classic 0ms SWR instant tab switching — Store & Mine MUST NOT block on /api/family/cache-rev!
      let cacheRevCallsOnTabSwitch = 0;
      await pageSwr.route("**/api/family/cache-rev", async (route) => {
        cacheRevCallsOnTabSwitch += 1;
        await route.continue();
      });

      // Intercept /api/family/store: hold call #1 (stale slow response), resolve call #2 immediately (fresh response)
      let storeInterceptCount = 0;
      let releaseSlowStore = null;
      let markSlowStoreStarted = null;
      const slowStoreStarted = new Promise((resolve) => { markSlowStoreStarted = resolve; });
      const slowStoreGate = new Promise((resolve) => { releaseSlowStore = registerRouteGate(resolve); });
      await pageSwr.route("**/api/family/store*", async (route) => {
        storeInterceptCount += 1;
        if (storeInterceptCount === 1 && markSlowStoreStarted) markSlowStoreStarted();
        const resp = await route.fetch();
        const body = await resp.json();
        if (storeInterceptCount === 1) {
          await slowStoreGate;
          const staleItems = body.items.map((it, idx) => (idx === 0 ? { ...it, name: "STALE-OUT-OF-ORDER-CARD" } : it));
          await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: staleItems, total: staleItems.length, rev: body.rev || "" }) });
          return;
        }
        const freshItems = body.items.map((it, idx) => (idx === 0 ? { ...it, name: "FRESH-REVALIDATED-CARD" } : it));
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: freshItems, total: freshItems.length, rev: body.rev || "" }) });
      });

      // Also hold /api/family/mine to prove Mine ALSO renders cached cards in 0ms without blocking!
      let releaseSlowMine = null;
      const slowMineGate = new Promise((resolve) => { releaseSlowMine = registerRouteGate(resolve); });
      let holdFirstMine = true;
      await pageSwr.route("**/api/family/mine*", async (route) => {
        if (holdFirstMine) {
          holdFirstMine = false;
          await slowMineGate;
        }
        await route.continue();
      });

      // Switch Store -> Mine while /mine is held -> cached Mine cards MUST paint immediately at 0ms!
      await pageSwr.click('.nav-tab[data-tab="mine"]');
      await pageSwr.waitForSelector('[data-action="mine-filter"]');
      const instantMineText = (await pageSwr.textContent("main")) || "";
      assert.ok(instantMineText.includes("示例"), "R2-M03: Mine SWR cache hit MUST paint cached cards immediately at 0ms while /mine is held!");
      if (releaseSlowMine) releaseSlowMine();

      // Switch Mine -> Store while /store call #1 is STILL held -> cached Store cards MUST paint immediately at 0ms (zero /cache-rev RTT wait!)
      await pageSwr.click('.nav-tab[data-tab="store"]');
      await awaitWithTimeout(slowStoreStarted, "11A slowStoreStarted");
      const instantCardCount = await pageSwr.locator("#store-results .store-card").count();
      assert.ok(instantCardCount >= 1, "R2-M03: Store SWR cache hit MUST render Store cards immediately at 0ms while /store is held!");
      assert.equal(cacheRevCallsOnTabSwitch, 0, "R2-M03: Store/Mine tab switching MUST NOT block on /api/family/cache-rev!");
      assert.equal(storeInterceptCount, 1, "Background revalidation #1 should be in-flight");

      // Switch Mine -> Store a second time: triggers newer call #2 which resolves immediately with FRESH-REVALIDATED-CARD
      await pageSwr.click('.nav-tab[data-tab="mine"]');
      await pageSwr.waitForSelector('[data-action="mine-filter"]');
      await pageSwr.click('.nav-tab[data-tab="store"]');
      await pageSwr.waitForFunction(() => (document.querySelector("#store-results")?.textContent || "").includes("FRESH-REVALIDATED-CARD"));

      // Now release slow out-of-order call #1 -> MUST be discarded by generation guard and NEVER overwrite FRESH-REVALIDATED-CARD!
      if (releaseSlowStore) releaseSlowStore();
      await pageSwr.waitForTimeout(250);
      const storeTextAfterSlow = await pageSwr.textContent("#store-results");
      assert.ok(storeTextAfterSlow.includes("FRESH-REVALIDATED-CARD"), "Fresh revalidated card must remain after slow out-of-order response settles");
      assert.ok(!storeTextAfterSlow.includes("STALE-OUT-OF-ORDER-CARD"), "Stale out-of-order response MUST NOT overwrite newer view!");

      await pageSwr.unroute("**/api/family/cache-rev");
      await pageSwr.unroute("**/api/family/store*");
      await pageSwr.unroute("**/api/family/mine*");

      // 11B. Tightening permission (family -> private) immediately invalidates SWR cache so switching to Store NEVER echoes stale card
      await pageSwr.click('.nav-tab[data-tab="mine"]');
      await pageSwr.waitForSelector('[data-action="mine-filter"]');
      // Confirm sample-pack is currently family-visible and visible on Store after fresh sync
      await pageSwr.click('.nav-tab[data-tab="store"]');
      await pageSwr.waitForFunction(() => (document.querySelector("#store-results")?.textContent || "").includes("示例"));
      // Go to Mine, tighten sample-pack from family -> private via its card action button
      await pageSwr.click('.nav-tab[data-tab="mine"]');
      await pageSwr.waitForSelector('[data-action="set-vis"][data-id="sample-pack"][data-vis="private"]');
      await pageSwr.locator('[data-action="set-vis"][data-id="sample-pack"][data-vis="private"]').first().click();
      await pageSwr.waitForTimeout(250);
      // Immediately switch to Store tab -> sample-pack MUST NOT appear even from SWR cache!
      await pageSwr.click('.nav-tab[data-tab="store"]');
      await pageSwr.waitForSelector("#store-results");
      const storeTextAfterPrivate = await pageSwr.textContent("#store-results");
      assert.ok(!storeTextAfterPrivate.includes("示例"), "Switching to Store after tightening visibility to private MUST NOT echo stale card!");

      // Restore sample-pack back to family so shared fixture stays clean
      await fetch(`${ctx.baseUrl}/api/family/shares/sample-pack/settings`, {
        method: "PUT",
        headers: { Cookie: ctx.ownerCookie, "Content-Type": "application/json" },
        body: JSON.stringify({ visibility: "family" }),
      });

      assert.deepEqual(swrErrors, [], `Unexpected JS errors in 11A/11B: ${swrErrors.join("; ")}`);
      await bctxSwr.close();
    }

    // 11B-2. [R2-M03 Classic SWR] Another member's warm Store tab renders cached frame in 0ms and silently corrects revoked/deleted cards on background SWR revalidation!
    {
      const bctxMember = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      await mockAvatars(bctxMember);
      await bctxMember.addCookies([
        { name: "access_token", value: ctx.familyCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
      ]);
      const pageMember = await bctxMember.newPage();
      const memberErrors = [];
      pageMember.on("pageerror", (e) => memberErrors.push(e.message));

      // Warm member's Store tab (both sample-pack and sanya-guide are present and cached in member's SWR Map)
      await pageMember.goto(`${ctx.baseUrl}/#tab=store`, { waitUntil: "networkidle" });
      await pageMember.waitForFunction(() => {
        const txt = document.querySelector("#store-results")?.textContent || "";
        return txt.includes("示例") && txt.includes("三亚");
      });
      await pageMember.click('.nav-tab[data-tab="mine"]');
      await pageMember.waitForSelector('[data-action="mine-filter"]');

      // Hold member's next /api/family/store fetch to observe classic 0ms SWR first frame + silent background revalidation
      let markMemberStoreStarted = null;
      let releaseMemberStore = null;
      const memberStoreStarted = new Promise((r) => { markMemberStoreStarted = r; });
      const memberStoreGate = new Promise((r) => { releaseMemberStore = registerRouteGate(r); });
      await pageMember.route("**/api/family/store*", async (route) => {
        if (markMemberStoreStarted) markMemberStoreStarted();
        await memberStoreGate;
        await route.continue();
      });

      // Owner tightens sample-pack -> private AND deletes artifact sanya-guide in another session
      const rVis = await fetch(`${ctx.baseUrl}/api/family/shares/sample-pack/settings`, {
        method: "PUT",
        headers: { Cookie: ctx.ownerCookie, "Content-Type": "application/json" },
        body: JSON.stringify({ visibility: "private" }),
      });
      assert.equal(rVis.status, 200);
      const rDel = await fetch(`${ctx.baseUrl}/api/family/artifacts/sanya-guide`, {
        method: "DELETE",
        headers: { Cookie: ctx.ownerCookie },
      });
      assert.equal(rDel.status, 200);

      // Member clicks Store tab -> 0ms SWR paints warm frame immediately without blocking, then silent background /store revalidation removes both revoked & deleted cards!
      await pageMember.click('.nav-tab[data-tab="store"]');
      await awaitWithTimeout(memberStoreStarted, "11B-2 memberStoreStarted");
      const firstFrameCount = await pageMember.locator("#store-results .store-card").count();
      assert.ok(firstFrameCount >= 1, "R2-M03: Classic 0ms SWR renders cached Store first frame immediately while background revalidation is in flight");

      // Release /api/family/store and confirm silent background SWR refresh removes BOTH revoked & deleted cards cleanly!
      releaseMemberStore();
      await pageMember.waitForFunction(() => {
        const txt = document.querySelector("#store-results")?.textContent || "";
        return !txt.includes("示例") && !txt.includes("三亚");
      }, { timeout: 6000 });
      await pageMember.unroute("**/api/family/store*");
      const finalMemberStore = (await pageMember.textContent("#store-results")) || "";
      assert.ok(!finalMemberStore.includes("示例"), "Final member Store must omit revoked card after silent SWR refresh");
      assert.ok(!finalMemberStore.includes("三亚"), "Final member Store must omit deleted card after silent SWR refresh");

      // Restore sample-pack back to family
      await fetch(`${ctx.baseUrl}/api/family/shares/sample-pack/settings`, {
        method: "PUT",
        headers: { Cookie: ctx.ownerCookie, "Content-Type": "application/json" },
        body: JSON.stringify({ visibility: "family" }),
      });
      assert.deepEqual(memberErrors, [], `Unexpected JS errors in 11B-2: ${memberErrors.join("; ")}`);
      await bctxMember.close();
    }

    // 11C. [B-01 + B-02 + M-02 + M-10] True access-based SW LRU (NOT FIFO), revocable shared-album SW eviction & verified-status exclusions
    {
      const bctxCache = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      await mockAvatars(bctxCache);
      await bctxCache.addCookies([
        { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
      ]);
      const pageCache = await bctxCache.newPage();
      const cacheErrors = [];
      pageCache.on("pageerror", (e) => cacheErrors.push(e.message));

      await pageCache.goto(`${ctx.baseUrl}/#tab=photos`, { waitUntil: "networkidle" });
      await pageCache.waitForSelector(".photo-tile img");
      await pageCache.waitForFunction(() => Boolean(navigator.serviceWorker && navigator.serviceWorker.controller), { timeout: 10000 });
      await pageCache.waitForTimeout(200);

      const swCfgOk = await pageCache.evaluate(async (uid) => {
        const sendSw = (msg) =>
          new Promise((resolve) => {
            const mc = new MessageChannel();
            mc.port1.onmessage = (ev) => resolve(ev.data);
            setTimeout(() => resolve({ ok: false, timeout: true }), 3000);
            navigator.serviceWorker.controller.postMessage(msg, [mc.port2]);
          });
        const syncRes = await sendSw({ type: "FAMILY_HUB_AUTH_SYNC", userId: uid });
        const cfgRes = await sendSw({ type: "FAMILY_HUB_THUMB_CACHE_CONFIG", maxEntries: 2, maxBytes: 40 * 1024 * 1024 });
        return { syncRes, cfgRes };
      }, ownerId);
      assert.equal(swCfgOk.syncRes.ok, true, "SW FAMILY_HUB_AUTH_SYNC must verify session and ack ok:true");
      assert.equal(swCfgOk.cfgRes.ok, true, "SW FAMILY_HUB_THUMB_CACHE_CONFIG must ack ok:true");

      // Pick 3 distinct owner photo thumbnails and clear bucket first for deterministic access-based LRU test
      const thumbUrls = await pageCache.evaluate(() =>
        Array.from(document.querySelectorAll(".photo-tile img"))
          .map((img) => img.getAttribute("src"))
          .filter((s) => s && s.includes("/thumbnail"))
          .slice(0, 3)
      );
      assert.ok(thumbUrls.length >= 3, `Expected >=3 photo thumbnails to test SW LRU eviction, got ${thumbUrls.length}`);
      await pageCache.evaluate(async (bucket) => { await caches.delete(bucket); }, ownerBucket);

      // Access-based LRU test (distinguishes LRU from FIFO!):
      // 1) Fetch thumb[0], then thumb[1] -> order is [0, 1]
      for (const u of [thumbUrls[0], thumbUrls[1]]) {
        const st = await pageCache.evaluate(async (url) => (await fetch(url, { credentials: "include" })).status, u);
        assert.equal(st, 200, `Thumbnail fetch ${u} must return 200`);
      }
      await pageCache.waitForTimeout(250);
      // 2) Touch thumb[0] again (SW cache hit + LRU touch!) -> order becomes [1, 0]
      const touchSt = await pageCache.evaluate(async (url) => (await fetch(url, { credentials: "include" })).status, thumbUrls[0]);
      assert.equal(touchSt, 200);
      await pageCache.waitForTimeout(250);
      // 3) Fetch thumb[2] -> cap=2 MUST evict thumb[1] (least recently used), keeping thumb[0] and thumb[2]!
      const st2 = await pageCache.evaluate(async (url) => (await fetch(url, { credentials: "include" })).status, thumbUrls[2]);
      assert.equal(st2, 200);
      await pageCache.waitForTimeout(300);

      const lruState = await pageCache.evaluate(async (bucket) => {
        const keys = await caches.keys();
        const c = await caches.open(bucket);
        const entries = (await c.keys()).map((r) => new URL(r.url).pathname);
        return { keys, entries };
      }, ownerBucket);
      assert.ok(lruState.keys.includes(ownerBucket), `SW must store owner thumbnails in dedicated bucket ${ownerBucket}`);
      assert.equal(lruState.entries.length, 2, `SW thumbnail LRU cap=2 must retain 2 entries, got: ${JSON.stringify(lruState.entries)}`);
      assert.ok(lruState.entries.includes(new URL(thumbUrls[0], ctx.baseUrl).pathname), "Touched thumb[0] MUST remain cached (proving access-based LRU, not FIFO!)");
      assert.ok(!lruState.entries.includes(new URL(thumbUrls[1], ctx.baseUrl).pathname), "Untouched older thumb[1] MUST be evicted by LRU");
      assert.ok(lruState.entries.includes(new URL(thumbUrls[2], ctx.baseUrl).pathname), "Newest thumb[2] MUST remain cached");

      // M-07: Concurrent multi-tab SW LRU coverage — 2 live tabs fetch thumbnails simultaneously against cap=2 without corruption!
      const pageCache2 = await bctxCache.newPage();
      pageCache2.on("pageerror", (e) => cacheErrors.push(`tab2:${e.message}`));
      await pageCache2.goto(`${ctx.baseUrl}/#tab=photos`, { waitUntil: "networkidle" });
      await pageCache2.waitForFunction(() => Boolean(navigator.serviceWorker && navigator.serviceWorker.controller), { timeout: 10000 });
      const moreThumbs = await pageCache.evaluate(() =>
        Array.from(document.querySelectorAll(".photo-tile img"))
          .map((img) => img.getAttribute("src"))
          .filter((s) => s && s.includes("/thumbnail"))
          .slice(0, 6)
      );
      await Promise.all([
        pageCache.evaluate(async (urls) => Promise.all(urls.map((u) => fetch(u, { credentials: "include" }).then((r) => r.status))), moreThumbs.slice(0, 3)),
        pageCache2.evaluate(async (urls) => Promise.all(urls.map((u) => fetch(u, { credentials: "include" }).then((r) => r.status))), moreThumbs.slice(3, 6)),
      ]);
      await pageCache.waitForTimeout(350);
      const multiTabLruState = await pageCache.evaluate(async (bucket) => {
        const c = await caches.open(bucket);
        const ks = await c.keys();
        const meta = [];
        for (const k of ks) {
          const r = await c.match(k);
          meta.push({
            owner: r ? r.headers.get("x-fh-thumb-owner") : "",
            mediaRev: r ? r.headers.get("x-fh-thumb-media-rev") : "",
          });
        }
        return { count: ks.length, meta };
      }, ownerBucket);
      assert.ok(multiTabLruState.count <= 2 && multiTabLruState.count >= 1, `Concurrent multi-tab SW LRU cap=2 must stay <=2 without corruption, got ${multiTabLruState.count}`);
      for (const m of multiTabLruState.meta) {
        assert.equal(m.owner, ownerId, "Multi-tab SW LRU entry must preserve verified owner");
        assert.ok(m.mediaRev, "Multi-tab SW LRU entry must preserve x-fh-thumb-media-rev");
      }
      await pageCache2.close();

      // R2-M06: Strict exclusion checks with positive control + full cacheable headers on 206 & no-store + GET /api/auth/* + POST on actual thumbnail path!
      const ownerMeInfo = await (await fetch(`${ctx.baseUrl}/api/family/me`, { headers: { Cookie: ctx.ownerCookie } })).json();
      const ownerMediaRev = String(ownerMeInfo.mediaRev || "");
      assert.ok(ownerMediaRev, "Expected live mediaRev for SW positive control & negative fixture parity");
      const firstAssetId = thumbUrls[0].match(/\/assets\/([0-9a-f-]+)\/thumbnail/i)[1];
      const posCtrlThumbPath = "/api/family/photos/assets/99999999-9999-4999-8999-999999999900/thumbnail";
      const non200ThumbPath = "/api/family/photos/assets/99999999-9999-4999-8999-999999999901/thumbnail";
      const noStoreThumbPath = "/api/family/photos/assets/99999999-9999-4999-8999-999999999902/thumbnail";
      const postThumbPath = "/api/family/photos/assets/99999999-9999-4999-8999-999999999904/thumbnail";
      const apkStreamPath = "/api/shares/family-hub-android/files/orange-hub.apk";

      // Raise LRU cap for this check so positive control entry is guaranteed not to be evicted by cap=2
      await pageCache.evaluate(async () => {
        await new Promise((resolve) => {
          const mc = new MessageChannel();
          mc.port1.onmessage = (ev) => resolve(ev.data);
          setTimeout(() => resolve({ ok: false }), 2000);
          navigator.serviceWorker.controller.postMessage(
            { type: "FAMILY_HUB_THUMB_CACHE_CONFIG", maxEntries: 50, maxBytes: 40 * 1024 * 1024 },
            [mc.port2]
          );
        });
      });

      // Register real notification device so /api/family/notifications/stream returns genuine 200 text/event-stream
      const sseDevReg = await (await fetch(`${ctx.baseUrl}/api/family/notifications/register`, {
        method: "POST",
        headers: { Cookie: ctx.ownerCookie, "Content-Type": "application/json" },
        body: JSON.stringify({ platform: "android", deviceId: "and-e2e-sw-sse-1", deviceName: "E2E SW SSE" }),
      })).json();
      assert.equal(sseDevReg.ok, true, "Failed to register real SSE device for SW exclusion test");

      const opaqueServer = http.createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "image/png", Connection: "close" });
        res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      });
      let opaqueListening = false;
      const registeredRoutes = [];
      const registerRoute = async (pattern, handler) => {
        await bctxCache.route(pattern, handler);
        registeredRoutes.push(pattern);
      };
      const fullCacheableThumbHeaders = {
        "Content-Type": "image/png",
        "Cache-Control": "private, max-age=86400",
        "X-FH-Thumb-Owner": ownerId,
        "X-FH-Thumb-Media-Rev": ownerMediaRev,
      };

      let exclStatuses;
      let exclPrimaryErr = null;
      try {
        const opaquePort = await new Promise((resolve, reject) => {
          opaqueServer.once("error", reject);
          opaqueServer.listen(0, "127.0.0.1", () => {
            opaqueServer.off("error", reject);
            opaqueListening = true;
            resolve(opaqueServer.address().port);
          });
        });
        // R2-M06: Positive control MUST be cached, proving 206, no-store, and POST-thumb are rejected SOLELY for their negative attribute!
        await registerRoute(`**${posCtrlThumbPath}`, (route) =>
          route.fulfill({ status: 200, headers: fullCacheableThumbHeaders, body: Buffer.from([0x89, 0x50, 0x4e, 0x47]) })
        );
        // R2-M06: GET /api/auth/token with cacheable headers so SW /api/auth/* GET route exclusion itself is proven!
        await registerRoute("**/api/auth/token", (route) =>
          route.fulfill({ status: 200, headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=3600", "X-FH-Thumb-Owner": ownerId, "X-FH-Thumb-Media-Rev": ownerMediaRev }, body: Buffer.from([0x89, 0x50, 0x4e, 0x47]) })
        );
        await registerRoute(`**${apkStreamPath}`, (route) =>
          route.fulfill({ status: 200, headers: { "Content-Type": "application/vnd.android.package-archive", "Cache-Control": "public, max-age=3600" }, body: Buffer.from("PK\x03\x04mockapk") })
        );
        await registerRoute(`**${non200ThumbPath}`, (route) =>
          route.fulfill({ status: 206, headers: fullCacheableThumbHeaders, body: Buffer.from([0x89, 0x50, 0x4e, 0x47]) })
        );
        await registerRoute(`**${noStoreThumbPath}`, (route) =>
          route.fulfill({
            status: 200,
            headers: Object.assign({}, fullCacheableThumbHeaders, { "Cache-Control": "private, no-store" }),
            body: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
          })
        );
        await registerRoute(`**${postThumbPath}`, (route) =>
          route.fulfill({ status: 200, headers: fullCacheableThumbHeaders, body: Buffer.from([0x89, 0x50, 0x4e, 0x47]) })
        );

        exclStatuses = await pageCache.evaluate(
          async ({ aid, apkPath, posCtrlPath, non200Path, noStorePath, postPath, opaqueUrl, sseDevToken }) => {
            const posCtrlRes = await fetch(posCtrlPath, { credentials: "include" });
            const authRes = await fetch("/api/auth/token", { method: "GET", credentials: "include" });
            const meRes = await fetch("/api/family/me", { credentials: "include" });
            const dlRes = await fetch(`/api/family/photos/assets/${aid}/download?type=image`, { credentials: "include" });
            const apkRes = await fetch(apkPath, { credentials: "include" });
            const non200Res = await fetch(non200Path, { credentials: "include" });
            const noStoreRes = await fetch(noStorePath, { credentials: "include" });
            const opaqueRes = await fetch(opaqueUrl, { mode: "no-cors" });
            const postThumbRes = await fetch(postPath, { method: "POST", credentials: "include" });
            const sseCtrl = new AbortController();
            const sseRes = await fetch("/api/family/notifications/stream?sinceId=0", {
              credentials: "include",
              headers: {
                Accept: "text/event-stream",
                "X-Device-Id": "and-e2e-sw-sse-1",
                "X-Device-Token": sseDevToken,
              },
              signal: sseCtrl.signal,
            });
            const sseStatus = sseRes.status;
            const sseContentType = sseRes.headers.get("content-type") || "";
            sseCtrl.abort();
            return {
              posCtrlStatus: posCtrlRes.status,
              authStatus: authRes.status,
              meStatus: meRes.status,
              dlStatus: dlRes.status,
              apkStatus: apkRes.status,
              non200Status: non200Res.status,
              noStoreStatus: noStoreRes.status,
              opaqueType: opaqueRes.type,
              postThumbStatus: postThumbRes.status,
              sseStatus,
              sseContentType,
            };
          },
          {
            aid: firstAssetId,
            apkPath: apkStreamPath,
            posCtrlPath: posCtrlThumbPath,
            non200Path: non200ThumbPath,
            noStorePath: noStoreThumbPath,
            postPath: postThumbPath,
            opaqueUrl: `http://127.0.0.1:${opaquePort}/opaque-thumb.png`,
            sseDevToken: sseDevReg.deviceToken,
          }
        );
      } catch (err) {
        exclPrimaryErr = err;
      } finally {
        const cleanupErrs = [];
        const runCleanup = async (label, fn) => {
          try {
            await fn();
          } catch (err) {
            cleanupErrs.push(`${label}: ${err?.message || err}`);
          }
        };
        if (opaqueListening) {
          await runCleanup("11C opaqueServer.close()", async () => {
            const opaqueClosed = new Promise((resolve, reject) =>
              opaqueServer.close((err) => (err ? reject(err) : resolve()))
            );
            opaqueServer.closeAllConnections?.();
            await awaitWithTimeout(opaqueClosed, "11C opaqueServer.close()", 5000);
          });
        }
        for (const pattern of registeredRoutes) {
          await runCleanup(`unroute ${pattern}`, () =>
            awaitWithTimeout(bctxCache.unroute(pattern), `11C unroute ${pattern}`, 5000)
          );
        }
        await runCleanup("delete sse device", async () => {
          const res = await awaitWithTimeout(
            fetch(`${ctx.baseUrl}/api/family/notifications/devices/and-e2e-sw-sse-1`, {
              method: "DELETE",
              headers: { Cookie: ctx.ownerCookie },
            }),
            "11C delete sse device",
            5000
          );
          if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
          }
        });
        if (exclPrimaryErr) {
          if (cleanupErrs.length > 0) {
            console.error(`[WARN] 11C secondary cleanup issues: ${cleanupErrs.join("; ")}`);
          }
          throw exclPrimaryErr;
        }
        if (cleanupErrs.length > 0) {
          throw new Error(`11C cleanup failed: ${cleanupErrs.join("; ")}`);
        }
      }
      assert.equal(exclStatuses.posCtrlStatus, 200, "R2-M06: Positive control mocked thumbnail must return 200");
      assert.equal(exclStatuses.authStatus, 200, "Exclusion probe GET /api/auth/token must succeed with 200");
      assert.equal(exclStatuses.meStatus, 200, "Exclusion probe /api/family/me must succeed with 200");
      assert.equal(exclStatuses.dlStatus, 200, "Exclusion probe private original download must succeed with 200");
      assert.equal(exclStatuses.apkStatus, 200, "Exclusion probe APK download stream must succeed with 200");
      assert.equal(exclStatuses.non200Status, 206, "Exclusion probe non-200 thumbnail must return 206");
      assert.equal(exclStatuses.noStoreStatus, 200, "Exclusion probe no-store thumbnail must return 200");
      assert.equal(exclStatuses.opaqueType, "opaque", "Exclusion probe cross-origin fetch must be opaque");
      assert.equal(exclStatuses.postThumbStatus, 200, "R2-M06: Exclusion probe POST thumbnail path must return 200");
      assert.equal(exclStatuses.sseStatus, 200, "Exclusion probe SSE stream must succeed with 200 before checking CacheStorage");
      assert.ok(exclStatuses.sseContentType.toLowerCase().includes("text/event-stream"), `SSE probe must return text/event-stream, got: ${exclStatuses.sseContentType}`);
      await pageCache.waitForTimeout(250);

      const allCachedUrls = await pageCache.evaluate(async () => {
        const names = await caches.keys();
        const out = [];
        for (const n of names) {
          const c = await caches.open(n);
          const reqs = await c.keys();
          for (const r of reqs) out.push({ bucket: n, url: r.url });
        }
        return out;
      });
      assert.ok(
        allCachedUrls.some((e) => e.bucket === ownerBucket && new URL(e.url).pathname === posCtrlThumbPath),
        `R2-M06: Positive control thumbnail MUST be cached in ${ownerBucket} to validate negative fixtures!`
      );
      for (const entry of allCachedUrls) {
        const u = new URL(entry.url);
        const p = u.pathname;
        assert.ok(!p.startsWith("/api/auth"), `Sensitive GET /api/auth/* leaked into SW cache ${entry.bucket}: ${entry.url}`);
        assert.ok(p !== "/api/family/me", `Sensitive /api/family/me leaked into SW cache ${entry.bucket}`);
        assert.ok(!p.endsWith("/download"), `Private original download leaked into SW cache ${entry.bucket}: ${entry.url}`);
        assert.ok(!p.startsWith("/api/shares"), `APK/share stream leaked into SW cache ${entry.bucket}: ${entry.url}`);
        assert.ok(!p.includes("/notifications/stream"), `SSE stream leaked into SW cache ${entry.bucket}: ${entry.url}`);
        assert.ok(p !== postThumbPath, `R2-M06: Non-GET POST on thumbnail path leaked into SW cache ${entry.bucket}`);
        assert.ok(p !== non200ThumbPath, `Non-200 (206) thumbnail leaked into SW cache ${entry.bucket}`);
        assert.ok(p !== noStoreThumbPath, `Cache-Control: no-store thumbnail leaked into SW cache ${entry.bucket}`);
        assert.ok(!p.includes("opaque-thumb.png"), `Opaque response leaked into SW cache ${entry.bucket}`);
      }

      // B-02: Revocable shared-album thumbnail cached in SW as restrictedUser MUST return 403 & be evicted immediately after revocation!
      await bctxCache.clearCookies();
      await bctxCache.addCookies([
        { name: "access_token", value: ctx.restrictedCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
      ]);
      await pageCache.reload({ waitUntil: "networkidle" });
      await pageCache.waitForSelector(".photo-tile img");
      await pageCache.waitForTimeout(250);
      const sharedAlbId = ctx.mockImmich.sharedAlbumId;
      const sharedThumbUrl = `/api/family/photos/assets/${firstAssetId}/thumbnail?albumId=${encodeURIComponent(sharedAlbId)}`;
      const sharedSt1 = await pageCache.evaluate(async (u) => (await fetch(u, { credentials: "include" })).status, sharedThumbUrl);
      assert.equal(sharedSt1, 200, "Authorized shared-album member should receive 200 through SW");
      await pageCache.waitForTimeout(200);
      const sharedCachedBefore = await pageCache.evaluate(async ({ bucket, targetPath }) => {
        const c = await caches.open(bucket);
        const ks = await c.keys();
        return ks.some((r) => r.url.includes(targetPath));
      }, { bucket: restrictedBucket, targetPath: sharedThumbUrl });
      assert.equal(sharedCachedBefore, true, "Shared-album thumbnail should be stored in member SW bucket before revocation");

      // Revoke membership -> re-fetching same URL through SW MUST return 403 AND evict it from SW cache!
      ctx.mockImmich.setSharedAlbumMember(sharedAlbId, "immich-u-2", false);
      try {
        const sharedStAfter = await pageCache.evaluate(async (u) => (await fetch(u, { credentials: "include" })).status, sharedThumbUrl);
        assert.equal(sharedStAfter, 403, `Revoked shared-album thumbnail through SW MUST return 403 (never stale cached 200), got ${sharedStAfter}`);
        await pageCache.waitForTimeout(250);
        const sharedCachedAfter = await pageCache.evaluate(async ({ bucket, targetPath }) => {
          const c = await caches.open(bucket);
          const ks = await c.keys();
          return ks.some((r) => r.url.includes(targetPath));
        }, { bucket: restrictedBucket, targetPath: sharedThumbUrl });
        assert.equal(sharedCachedAfter, false, "Revoked shared-album thumbnail MUST be evicted from SW cache on 403");
      } finally {
        ctx.mockImmich.setSharedAlbumMember(sharedAlbId, "immich-u-2", true);
      }

      assert.deepEqual(cacheErrors, [], `Unexpected JS errors in 11C: ${cacheErrors.join("; ")}`);
      await bctxCache.close();
    }

    // 11D. [B-01 + B-03 + M-10] Live multi-tab account isolation, held-read fencing across 401/logout/account-switch WITHOUT reload & SW-401 notification!
    {
      const bctxMulti = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      await mockAvatars(bctxMulti);
      await bctxMulti.addCookies([
        { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
      ]);
      const tab1 = await bctxMulti.newPage();
      const tab2 = await bctxMulti.newPage();
      const multiErrors = [];
      tab1.on("pageerror", (e) => multiErrors.push(`tab1:${e.message}`));
      tab2.on("pageerror", (e) => multiErrors.push(`tab2:${e.message}`));

      await tab1.goto(`${ctx.baseUrl}/#tab=photos`, { waitUntil: "networkidle" });
      await tab1.waitForSelector(".photo-tile img");
      await tab1.waitForFunction(() => Boolean(navigator.serviceWorker && navigator.serviceWorker.controller), { timeout: 10000 });
      const liveThumbUrl = await tab1.evaluate(() => document.querySelector(".photo-tile img")?.getAttribute("src") || "");
      assert.ok(liveThumbUrl, "Expected live thumbnail URL on tab1");
      await tab1.evaluate(async (u) => { await fetch(u, { credentials: "include" }); }, liveThumbUrl);
      await tab1.waitForTimeout(200);

      await tab2.goto(`${ctx.baseUrl}/#tab=store`, { waitUntil: "networkidle" });
      await tab2.waitForSelector("#store-results .store-card");

      const preWarm = await Promise.all([
        tab1.evaluate(async () => ({ swr: window.__FAMILY_HUB_CACHE_STATS__(), buckets: (await caches.keys()).filter((k) => k.startsWith("fh-thumbs-v1-u-")) })),
        tab2.evaluate(() => ({ swr: window.__FAMILY_HUB_CACHE_STATS__() })),
      ]);
      assert.ok(preWarm[0].buckets.includes(ownerBucket), "Pre-test: owner SW bucket must exist");
      assert.ok(preWarm[0].swr.size > 0 && preWarm[1].swr.size > 0, "Pre-test: BOTH live tabs must have warm SWR caches");

      // Hold a Mine read in-flight on tab2 while tab1 triggers terminal HTTP 401 -> tab2 MUST clear SWR Map + state WITHOUT reloading AND fence the held read!
      let markTab2MineHeld = null;
      let releaseTab2Mine = null;
      const tab2MineHeld = new Promise((r) => { markTab2MineHeld = r; });
      const tab2MineGate = new Promise((r) => { releaseTab2Mine = registerRouteGate(r); });
      await tab2.route("**/api/family/mine", async (route) => {
        if (markTab2MineHeld) markTab2MineHeld();
        const real = await route.fetch();
        const body = await real.text();
        await tab2MineGate;
        await route.fulfill({ status: 200, contentType: "application/json", body });
      });
      await tab2.click('.nav-tab[data-tab="mine"]');
      await awaitWithTimeout(tab2MineHeld, "11D tab2MineHeld");

      // Trigger terminal 401 on tab1 (NO reload on tab2!)
      await tab1.route("**/api/auth/token", (route) => route.fulfill({ status: 401, contentType: "application/json", body: "{}" }));
      await tab1.route("**/api/family/cache-rev", (route) => route.fulfill({ status: 401, contentType: "application/json", body: "{}" }));
      await tab1.route("**/api/family/store", (route) => route.fulfill({ status: 401, contentType: "application/json", body: "{}" }));
      await tab1.click('.nav-tab[data-tab="store"]');
      await tab2.waitForFunction(() => window.__FAMILY_HUB_CACHE_STATS__().size === 0 && !window.__FAMILY_HUB_CACHE_STATS__().authenticated, { timeout: 5000 });

      // Release tab2's held pre-401 /api/family/mine response -> MUST be fenced and NOT repopulate tab2's SWR Map or state!
      releaseTab2Mine();
      await tab2.waitForTimeout(250);
      const after401Multi = await Promise.all([
        tab1.evaluate(async () => ({ swr: window.__FAMILY_HUB_CACHE_STATS__(), buckets: (await caches.keys()).filter((k) => k.startsWith("fh-thumbs-v1-u-")) })),
        tab2.evaluate(() => ({ swr: window.__FAMILY_HUB_CACHE_STATS__(), hasCards: document.querySelectorAll(".store-card").length })),
      ]);
      assert.equal(after401Multi[0].swr.size, 0, "tab1 SWR Map must be 0 after 401");
      assert.equal(after401Multi[0].swr.authenticated, false, "tab1 must clear state.me on terminal 401");
      assert.equal(after401Multi[0].buckets.length, 0, "SW thumbnail buckets must be 0 after 401");
      assert.equal(after401Multi[1].swr.size, 0, "tab2 SWR Map must stay 0 (without reload) even after held pre-401 read settles");
      assert.equal(after401Multi[1].swr.authenticated, false, "tab2 must clear state.me via cross-tab invalidation");
      assert.equal(after401Multi[1].hasCards, 0, "tab2 must clear private cards from DOM without reload");
      await tab1.unroute("**/api/auth/token");
      await tab1.unroute("**/api/family/cache-rev");
      await tab1.unroute("**/api/family/store");
      await tab2.unroute("**/api/family/mine");

      // Re-warm BOTH live tabs as Account A, then test LIVE cross-tab account switch (Account A -> Account B) WITHOUT reloading tab2!
      await tab1.goto("about:blank");
      await tab1.goto(`${ctx.baseUrl}/#tab=photos`, { waitUntil: "networkidle" });
      await tab1.waitForSelector(".photo-tile img");
      await tab1.evaluate(async (u) => { await fetch(u, { credentials: "include" }); }, liveThumbUrl);
      await tab2.goto("about:blank");
      await tab2.goto(`${ctx.baseUrl}/#tab=store`, { waitUntil: "networkidle" });
      await tab2.waitForSelector("#store-results .store-card");
      await tab2.waitForTimeout(200);
      assert.equal(await tab2.evaluate(() => window.__FAMILY_HUB_CACHE_STATS__().userId), ownerId);

      // Swap cookie to Account B (restrictedUser) and boot tab1 -> tab1 broadcasts auth_sync -> tab2 MUST clear Account A's SWR Map & switch live WITHOUT reloading tab2!
      await bctxMulti.clearCookies();
      await bctxMulti.addCookies([
        { name: "access_token", value: ctx.restrictedCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
      ]);
      await tab1.goto("about:blank");
      await tab1.goto(`${ctx.baseUrl}/#tab=photos`, { waitUntil: "networkidle" });
      await tab1.waitForSelector(".photo-tile img");
      await tab2.waitForFunction((bId) => {
        const s = window.__FAMILY_HUB_CACHE_STATS__();
        return s.userId === bId && s.keys.every((k) => k.startsWith(`${bId}::`));
      }, restrictedId, { timeout: 6000 });
      const postSwitchMulti = await tab1.evaluate(async () => ({
        buckets: (await caches.keys()).filter((k) => k.startsWith("fh-thumbs-v1-u-")),
        swr: window.__FAMILY_HUB_CACHE_STATS__(),
      }));
      assert.ok(!postSwitchMulti.buckets.includes(ownerBucket), `Account A SW bucket ${ownerBucket} MUST be deleted after switch to Account B`);

      // Populate Account B's SW thumbnail bucket, then test SW-handled thumbnail 401 notifies live page to clear SWR Map (B-03)!
      const bLiveThumb = await tab1.evaluate(() => document.querySelector(".photo-tile img")?.getAttribute("src") || "");
      assert.ok(bLiveThumb, "Expected Account B thumbnail URL");
      await tab1.evaluate(async (u) => { await fetch(u, { credentials: "include" }); }, bLiveThumb);
      await tab1.waitForTimeout(200);
      const sw401ThumbPath = "/api/family/photos/assets/99999999-9999-4999-8999-999999999903/thumbnail";
      await bctxMulti.route(`**${sw401ThumbPath}`, (route) => route.fulfill({ status: 401, contentType: "application/json", body: "{}" }));
      const sw401St = await tab1.evaluate(async (u) => (await fetch(u, { credentials: "include" })).status, sw401ThumbPath);
      assert.equal(sw401St, 401);
      await tab1.waitForFunction(() => window.__FAMILY_HUB_CACHE_STATS__().size === 0 && !window.__FAMILY_HUB_CACHE_STATS__().authenticated, { timeout: 5000 });
      await bctxMulti.unroute(`**${sw401ThumbPath}`);
      const afterSw401Buckets = await tab1.evaluate(async () => (await caches.keys()).filter((k) => k.startsWith("fh-thumbs-v1-u-")));
      assert.equal(afterSw401Buckets.length, 0, "SW-handled thumbnail 401 must purge SW buckets AND notify live page to clear SWR Map");

      // Re-warm Account B on tab1 & tab2, then perform real Sign-Out (Set-Cookie expires cookie!) -> BOTH tabs & SW buckets wiped!
      await tab1.goto("about:blank");
      await tab1.goto(`${ctx.baseUrl}/#tab=photos`, { waitUntil: "networkidle" });
      await tab1.waitForSelector(".photo-tile img");
      await tab1.evaluate(async (u) => { await fetch(u, { credentials: "include" }); }, bLiveThumb);
      await tab2.goto("about:blank");
      await tab2.goto(`${ctx.baseUrl}/#tab=store`, { waitUntil: "networkidle" });
      await tab2.waitForSelector("#store-results");
      await tab1.waitForTimeout(200);

      await bctxMulti.route("**/api/auth/signOut", async (route) => {
        await route.fulfill({
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
            "Set-Cookie": "access_token=; Path=/; Max-Age=0",
          },
          body: JSON.stringify({ ok: true }),
        });
      });
      await tab1.click('.nav-tab[data-tab="mine"]');
      await tab1.waitForSelector('[data-action="open-settings"]');
      await tab1.click('[data-action="open-settings"]');
      await tab1.waitForSelector('[data-action="signout"]');
      await tab1.click('[data-action="signout"]');
      await tab1.waitForSelector('[data-action="confirm-dialog-ok"]');
      await Promise.all([
        tab1.waitForNavigation({ waitUntil: "networkidle" }),
        tab1.click('[data-action="confirm-dialog-ok"]'),
      ]);
      await tab1.waitForSelector(".gate-card");
      await tab2.waitForFunction(() => window.__FAMILY_HUB_CACHE_STATS__().size === 0 && !window.__FAMILY_HUB_CACHE_STATS__().authenticated, { timeout: 5000 });
      const afterRealLogout = await tab1.evaluate(async () => ({
        buckets: (await caches.keys()).filter((k) => k.startsWith("fh-thumbs-v1-u-")),
        swr: window.__FAMILY_HUB_CACHE_STATS__(),
      }));
      assert.equal(afterRealLogout.buckets.length, 0, "Real sign-out MUST delete 100% of SW thumbnail cache buckets");
      assert.equal(afterRealLogout.swr.size, 0, "Real sign-out MUST clear 100% of frontend SWR Map");

      assert.deepEqual(multiErrors, [], `Unexpected JS errors in 11D: ${multiErrors.join("; ")}`);
      await bctxMulti.close();
    }

    // 11E. [R2 Fixes: B-03, B-05, B-07, M-01, M-02, M-03] Explore live-switch isolation, separate-context Mine fence, instant owned Albums + upstream shared-album revocation, 401 recovery (Store & Timeline) & invalidated loading release
    {
      const r2Errors = [];

      // 11E-1. R2-M03 Classic SWR: Mine renders cached frame in 0ms and silently updates separate-context visibility mutation on background revalidation!
      {
        const bctxMine = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        await mockAvatars(bctxMine);
        await bctxMine.addCookies([
          { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
        ]);
        const pMine = await bctxMine.newPage();
        pMine.on("pageerror", (e) => r2Errors.push(`mine:${e.message}`));

        await pMine.goto(`${ctx.baseUrl}/#tab=mine`, { waitUntil: "networkidle" });
        await pMine.waitForFunction(() => (document.querySelector(".mine-list, #mine-results, main")?.textContent || "").includes("示例"));
        await pMine.click('.nav-tab[data-tab="store"]');
        await pMine.waitForSelector("#store-results");

        // Mutate sample-pack visibility family -> private from a completely separate session (no BroadcastChannel!)
        const mutRes = await fetch(`${ctx.baseUrl}/api/family/shares/sample-pack/settings`, {
          method: "PUT",
          headers: { Cookie: ctx.ownerCookie, "Content-Type": "application/json" },
          body: JSON.stringify({ visibility: "private" }),
        });
        assert.equal(mutRes.status, 200);

        let markMineHeld = null;
        let releaseMine = null;
        const mineHeld = new Promise((r) => { markMineHeld = r; });
        const mineGate = new Promise((r) => { releaseMine = registerRouteGate(r); });
        await pMine.route("**/api/family/mine*", async (route) => {
          if (markMineHeld) markMineHeld();
          await mineGate;
          await route.continue();
        });

        try {
          await pMine.click('.nav-tab[data-tab="mine"]');
          await awaitWithTimeout(mineHeld, "11E-1 mineHeld");
          // R2-M03: Classic 0ms SWR paints cached Mine frame immediately while /mine revalidates silently in background
          const mineFirstFrameText = (await pMine.textContent("main")) || "";
          assert.ok(mineFirstFrameText.includes("示例"), "R2-M03: Classic 0ms SWR renders cached Mine first frame immediately");

          releaseMine();
          await pMine.waitForTimeout(250);
          // Verify final rendered card reflects updated private visibility (filter "仅自己") after silent SWR revalidation!
          await pMine.click('[data-action="mine-filter"][data-val="private"]');
          await pMine.waitForFunction(() => (document.querySelector("main")?.textContent || "").includes("示例"), { timeout: 6000 });
        } finally {
          await pMine.unroute("**/api/family/mine*");
          await fetch(`${ctx.baseUrl}/api/family/shares/sample-pack/settings`, {
            method: "PUT",
            headers: { Cookie: ctx.ownerCookie, "Content-Type": "application/json" },
            body: JSON.stringify({ visibility: "family" }),
          });
          await bctxMine.close();
        }
      }

      // 11E-2. M-03 + B-07: Warm Owned Albums render IMMEDIATELY in 0ms (no /cache-rev wait, no loading flicker), AND upstream revoked shared album is NEVER painted!
      {
        // Part A: Owner warm owned album renders in 0ms while BOTH /cache-rev AND /photos/albums are held!
        const bctxAlbOwn = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        await mockAvatars(bctxAlbOwn);
        await bctxAlbOwn.addCookies([
          { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
        ]);
        const pAlbOwn = await bctxAlbOwn.newPage();
        pAlbOwn.on("pageerror", (e) => r2Errors.push(`albOwn:${e.message}`));
        await pAlbOwn.goto(`${ctx.baseUrl}/#tab=photos&sub=albums`, { waitUntil: "networkidle" });
        await pAlbOwn.waitForFunction(() => (document.querySelector("main")?.textContent || "").includes("三亚旅行"));
        await pAlbOwn.click('[data-action="photo-subtab"][data-sub="timeline"]');
        await pAlbOwn.waitForSelector(".photo-tile");

        let releaseAlbOwnRev = null;
        let releaseAlbOwnList = null;
        const albOwnRevGate = new Promise((r) => { releaseAlbOwnRev = registerRouteGate(r); });
        const albOwnListGate = new Promise((r) => { releaseAlbOwnList = registerRouteGate(r); });
        await pAlbOwn.route("**/api/family/cache-rev", async (route) => { await albOwnRevGate; await route.continue().catch(() => {}); });
        await pAlbOwn.route("**/api/family/photos/albums", async (route) => { await albOwnListGate; await route.continue().catch(() => {}); });
        await pAlbOwn.click('[data-action="photo-subtab"][data-sub="albums"]');
        await pAlbOwn.waitForTimeout(80);
        const instantAlbText = (await pAlbOwn.textContent("main")) || "";
        assert.ok(instantAlbText.includes("三亚旅行"), "M-03: Warm owned Albums MUST render immediately in 0ms while BOTH /cache-rev and /photos/albums are held!");
        releaseAlbOwnRev();
        releaseAlbOwnList();
        await pAlbOwn.waitForTimeout(50);
        await pAlbOwn.unroute("**/api/family/cache-rev");
        await pAlbOwn.unroute("**/api/family/photos/albums");
        await bctxAlbOwn.close();

        // Part B (R2-M03): Still-authorized shared album stays visible on 0ms cached first frame (no strip/flicker),
        // AND upstream-revoked shared album is cleanly removed on background SWR revalidation!
        const bctxAlbMem = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        await mockAvatars(bctxAlbMem);
        await bctxAlbMem.addCookies([
          { name: "access_token", value: ctx.restrictedCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
        ]);
        const pAlbMem = await bctxAlbMem.newPage();
        pAlbMem.on("pageerror", (e) => r2Errors.push(`albMem:${e.message}`));
        await pAlbMem.goto(`${ctx.baseUrl}/#tab=photos&sub=albums`, { waitUntil: "networkidle" });
        await pAlbMem.waitForFunction(() => (document.querySelector("main")?.textContent || "").includes("共享京都"));
        await pAlbMem.click('[data-action="photo-subtab"][data-sub="timeline"]');
        await pAlbMem.waitForSelector(".photo-tile");

        // (1) Still-authorized shared album MUST remain on immediate 0ms cached frame while /albums is held!
        let releaseAuthMemAlb = null;
        const authMemAlbGate = new Promise((r) => { releaseAuthMemAlb = registerRouteGate(r); });
        await pAlbMem.route("**/api/family/photos/albums", async (route) => { await authMemAlbGate; await route.continue(); });
        try {
          await pAlbMem.click('[data-action="photo-subtab"][data-sub="albums"]');
          await pAlbMem.waitForTimeout(100);
          const firstFrameAuthAlb = (await pAlbMem.textContent("main")) || "";
          assert.ok(firstFrameAuthAlb.includes("共享京都"), "R2-M03: Still-authorized shared album MUST paint immediately on 0ms cached Albums frame without disappearing!");
          releaseAuthMemAlb();
          await pAlbMem.waitForTimeout(200);
        } finally {
          await pAlbMem.unroute("**/api/family/photos/albums");
        }

        // (2) Now revoke membership UPSTREAM in Immich -> background SWR revalidation cleanly removes 共享京都!
        await pAlbMem.click('[data-action="photo-subtab"][data-sub="timeline"]');
        await pAlbMem.waitForSelector(".photo-tile");
        ctx.mockImmich.setSharedAlbumMember(ctx.mockImmich.sharedAlbumId, "immich-u-2", false);
        let releaseMemAlb = null;
        const memAlbGate = new Promise((r) => { releaseMemAlb = registerRouteGate(r); });
        await pAlbMem.route("**/api/family/photos/albums", async (route) => { await memAlbGate; await route.continue(); });
        try {
          await pAlbMem.click('[data-action="photo-subtab"][data-sub="albums"]');
          await pAlbMem.waitForTimeout(80);
          releaseMemAlb();
          await pAlbMem.waitForFunction(() => !(document.querySelector("main")?.textContent || "").includes("共享京都"), { timeout: 6000 });
          const finalFrameMemAlb = (await pAlbMem.textContent("main")) || "";
          assert.ok(!finalFrameMemAlb.includes("共享京都"), "R2-M03: Upstream-revoked shared album MUST be removed after live SWR revalidation!");
        } finally {
          ctx.mockImmich.setSharedAlbumMember(ctx.mockImmich.sharedAlbumId, "immich-u-2", true);
          await pAlbMem.unroute("**/api/family/photos/albums");
          await bctxAlbMem.close();
        }
      }

      // 11E-3. B-03: Live account switch while Explore results screen is open AND a search response is held MUST clear Explore & fence held search!
      {
        const bctxExpSw = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        await mockAvatars(bctxExpSw);
        await bctxExpSw.addCookies([
          { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
        ]);
        const tA = await bctxExpSw.newPage();
        const tB = await bctxExpSw.newPage();
        tA.on("pageerror", (e) => r2Errors.push(`expSwA:${e.message}`));
        tB.on("pageerror", (e) => r2Errors.push(`expSwB:${e.message}`));

        await tB.goto(`${ctx.baseUrl}/#tab=photos&sub=explore`, { waitUntil: "networkidle" });
        await tB.waitForSelector("#photo-ai-search-input");
        // Run search #1 so Explore results screen is open with Account A's title & tiles
        await tB.fill("#photo-ai-search-input", "东京保密猫");
        await tB.click('[data-action="photo-search-submit"]');
        await tB.waitForFunction(() => (document.querySelector(".photo-album-detail-title")?.textContent || "").includes("东京保密猫"));

        // Now start search #2 and HOLD its response across the live account switch!
        let markSearchHeld = null;
        let releaseHeldSearch = null;
        const searchHeld = new Promise((r) => { markSearchHeld = r; });
        const searchGate = new Promise((r) => { releaseHeldSearch = registerRouteGate(r); });
        await tB.route("**/api/family/photos/search", async (route) => {
          if (markSearchHeld) markSearchHeld();
          await searchGate;
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              items: [{ id: "11111111-1111-4111-8111-111111111101", type: "IMAGE", fileCreatedAt: "2026-12-07T09:42:38Z", thumbUrl: "/api/family/photos/assets/11111111-1111-4111-8111-111111111101/thumbnail", viewUrl: "/api/family/photos/assets/11111111-1111-4111-8111-111111111101/view?type=image", downloadUrl: "/api/family/photos/assets/11111111-1111-4111-8111-111111111101/download?type=image" }],
              total: 1,
            }),
          });
        });
        await tB.fill("#photo-ai-search-input", "旧账号延迟搜索");
        await tB.click('[data-action="photo-search-submit"]');
        await awaitWithTimeout(searchHeld, "11E-3 searchHeld");

        // Swap cookie to Account B and boot tA -> broadcasts auth_sync -> tB switches live WITHOUT reloading!
        await bctxExpSw.clearCookies();
        await bctxExpSw.addCookies([
          { name: "access_token", value: ctx.restrictedCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
        ]);
        await tA.goto(`${ctx.baseUrl}/#tab=store`, { waitUntil: "networkidle" });
        await tB.waitForFunction((bId) => window.__FAMILY_HUB_CACHE_STATS__().userId === bId, restrictedId, { timeout: 6000 });

        // Release Account A's held Explore search response -> MUST be discarded!
        releaseHeldSearch();
        await tB.waitForTimeout(250);
        const tBText = (await tB.textContent("main")) || "";
        assert.ok(!tBText.includes("东京保密猫"), "B-03: Account B MUST NOT see Account A's previous Explore search title!");
        assert.ok(!tBText.includes("旧账号延迟搜索"), "B-03: Held Account A Explore search response MUST NOT render under Account B!");
        assert.equal(await tB.locator(".photo-album-detail-title").count(), 0, "B-03: photoSearchActive results screen MUST be closed on live account switch!");
        await tB.unroute("**/api/family/photos/search");
        await bctxExpSw.close();
      }

      // 11E-4. M-01: Recoverable & Terminal 401 on BOTH Store list AND abortable Photo Timeline!
      {
        const bctx401 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        await mockAvatars(bctx401);
        await bctx401.addCookies([
          { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
        ]);
        const p401 = await bctx401.newPage();
        p401.on("pageerror", (e) => r2Errors.push(`m01:${e.message}`));

        // (a) Recoverable 401 on abortable Photo Timeline: unmounts private DOM immediately on first 401, refreshes, then loads fresh photos!
        await p401.goto(`${ctx.baseUrl}/#tab=store`, { waitUntil: "networkidle" });
        await p401.waitForSelector("#store-results .store-card");
        let tl401Calls = 0;
        let markRefreshHeld = null;
        let releaseRefresh = null;
        const refreshHeld = new Promise((r) => { markRefreshHeld = r; });
        const refreshGate = new Promise((r) => { releaseRefresh = registerRouteGate(r); });
        await p401.route("**/api/family/photos/timeline*", async (route) => {
          tl401Calls += 1;
          if (tl401Calls === 1) {
            await route.fulfill({ status: 401, contentType: "application/json", body: '{"error":"expired"}' });
            return;
          }
          await route.continue();
        });
        await p401.route("**/api/auth/token", async (route) => {
          if (markRefreshHeld) markRefreshHeld();
          await refreshGate;
          await route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' });
        });
        await p401.click('.nav-tab[data-tab="photos"]');
        await awaitWithTimeout(refreshHeld, "11E-4 refreshHeld");
        // Private UI MUST already be removed on the first 401 while refresh is held!
        assert.equal(await p401.locator(".store-card").count(), 0, "M-01: Old private Store cards must unmount immediately on first 401");
        assert.equal(await p401.locator(".photo-tile").count(), 0, "M-01: Private photo tiles must not remain mounted during 401 recovery");
        assert.ok((await p401.locator('[data-state="auth-recovering"]').count()) >= 1, "M-01: Auth-recovering shell must render while refresh is in-flight");
        releaseRefresh();
        await p401.waitForSelector(".photo-tile img", { timeout: 8000 });
        assert.ok(tl401Calls >= 2, "M-01: Abortable photo timeline MUST recover with a fresh guarded load after refresh");
        await p401.unroute("**/api/family/photos/timeline*");
        await p401.unroute("**/api/auth/token");

        // (b) Recoverable 401 on Store list: same-user refresh launches fresh guarded load & renders Store cards!
        let st401Calls = 0;
        let markStRetry = null;
        const stRetrySeen = new Promise((r) => { markStRetry = r; });
        await p401.route("**/api/family/store*", async (route) => {
          st401Calls += 1;
          if (st401Calls === 1) {
            await route.fulfill({ status: 401, contentType: "application/json", body: '{"error":"expired"}' });
            return;
          }
          if (markStRetry) markStRetry();
          await route.continue();
        });
        await p401.route("**/api/auth/token", (route) =>
          route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' })
        );
        await p401.click('.nav-tab[data-tab="store"]');
        await Promise.race([
          stRetrySeen,
          new Promise((_, rej) => setTimeout(() => rej(new Error("Timed out waiting for Store post-401 retry")), 8000)),
        ]);
        await p401.waitForSelector("#store-results .store-card", { timeout: 8000 });
        assert.ok(st401Calls >= 2, "M-01: Store list MUST recover cleanly on recoverable 401 instead of discarding same-user retry");
        await p401.unroute("**/api/family/store*");
        await p401.unroute("**/api/auth/token");

        // (c) Terminal 401 on abortable Photo Timeline: MUST NOT self-cancel terminal reset -> mounts .gate-card auth gate!
        await p401.route("**/api/family/photos/timeline*", (route) =>
          route.fulfill({ status: 401, contentType: "application/json", body: '{"error":"revoked"}' })
        );
        await p401.route("**/api/auth/token", (route) =>
          route.fulfill({ status: 401, contentType: "application/json", body: '{}' })
        );
        await p401.click('.nav-tab[data-tab="photos"]');
        await p401.waitForSelector(".gate-card:not([data-state='auth-recovering'])", { timeout: 8000 });
        const termStats = await p401.evaluate(() => window.__FAMILY_HUB_CACHE_STATS__());
        assert.equal(termStats.authenticated, false, "M-01: Terminal 401 on abortable photo timeline MUST clear state.me");
        assert.equal(termStats.size, 0, "M-01: Terminal 401 on abortable photo timeline MUST clear SWR Map");
        await p401.unroute("**/api/family/photos/timeline*");
        await p401.unroute("**/api/auth/token");
        await bctx401.close();
      }

      // 11E-5. M-02: Held Albums & Explore foreground loads invalidated from a second tab MUST release loading ownership so revisit completes!
      {
        const bctxM02 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        await mockAvatars(bctxM02);
        await bctxM02.addCookies([
          { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
        ]);
        const tab1 = await bctxM02.newPage();
        const tab2 = await bctxM02.newPage();
        tab1.on("pageerror", (e) => r2Errors.push(`m02t1:${e.message}`));
        tab2.on("pageerror", (e) => r2Errors.push(`m02t2:${e.message}`));

        await tab1.goto(`${ctx.baseUrl}/#tab=photos`, { waitUntil: "networkidle" });
        await tab1.waitForSelector(".photo-tile");
        await tab2.goto(`${ctx.baseUrl}/#tab=photos`, { waitUntil: "networkidle" });
        await tab2.waitForSelector(".photo-tile");

        // (a) Held Albums request on tab1 -> invalidated by tab2 -> revisit Albums on tab1 MUST start a new request & complete!
        let albCallCount = 0;
        let markAlb1Held = null;
        let releaseAlb1 = null;
        const alb1Held = new Promise((r) => { markAlb1Held = r; });
        const alb1Gate = new Promise((r) => { releaseAlb1 = registerRouteGate(r); });
        await tab1.route("**/api/family/photos/albums", async (route) => {
          albCallCount += 1;
          if (albCallCount === 1) {
            if (markAlb1Held) markAlb1Held();
            await alb1Gate;
          }
          await route.continue().catch(() => {});
        });
        await tab1.click('[data-action="photo-subtab"][data-sub="albums"]');
        await awaitWithTimeout(alb1Held, "11E-5 alb1Held");
        // Tab 2 broadcasts cross-tab swr_invalidate for photos:albums (same as album mutation in tab2)
        await tab2.evaluate(() => {
          const ch = new BroadcastChannel("family-hub-auth-v1");
          ch.postMessage({ type: "swr_invalidate", senderId: "tab2-m02", scopes: ["photos:albums"], ts: Date.now() });
          ch.close();
        });
        await tab1.waitForTimeout(100);
        // Switch away and revisit Albums on tab1 while call #1 is STILL held -> call #2 MUST fire and render 三亚旅行!
        await tab1.click('[data-action="photo-subtab"][data-sub="timeline"]');
        await tab1.click('[data-action="photo-subtab"][data-sub="albums"]');
        await tab1.waitForFunction(() => (document.querySelector("main")?.textContent || "").includes("三亚旅行"), { timeout: 6000 });
        assert.ok(albCallCount >= 2, `M-02: Invalidated Albums must release loading ownership and issue a fresh request (got ${albCallCount})`);
        releaseAlb1();
        await tab1.waitForTimeout(50);
        await tab1.unroute("**/api/family/photos/albums");

        // (b) Held Explore request on tab1 -> invalidated by tab2 -> revisit Explore on tab1 MUST start a new request & complete!
        let expCallCount = 0;
        let markExp1Held = null;
        let releaseExp1 = null;
        const exp1Held = new Promise((r) => { markExp1Held = r; });
        const exp1Gate = new Promise((r) => { releaseExp1 = registerRouteGate(r); });
        await tab1.route("**/api/family/photos/explore", async (route) => {
          expCallCount += 1;
          if (expCallCount === 1) {
            if (markExp1Held) markExp1Held();
            await exp1Gate;
          }
          await route.continue().catch(() => {});
        });
        await tab1.click('[data-action="photo-subtab"][data-sub="explore"]');
        await awaitWithTimeout(exp1Held, "11E-5 exp1Held");
        await tab2.evaluate(() => {
          const ch = new BroadcastChannel("family-hub-auth-v1");
          ch.postMessage({ type: "swr_invalidate", senderId: "tab2-m02", scopes: ["photos:explore", "photos:people"], ts: Date.now() });
          ch.close();
        });
        await tab1.waitForTimeout(100);
        await tab1.click('[data-action="photo-subtab"][data-sub="timeline"]');
        await tab1.click('[data-action="photo-subtab"][data-sub="explore"]');
        await tab1.waitForFunction(() => (document.querySelector("main")?.textContent || "").includes("Tokyo") || (document.querySelector("main")?.textContent || "").includes("示例"), { timeout: 6000 });
        assert.ok(expCallCount >= 2, `M-02: Invalidated Explore must release loading ownership and issue a fresh request (got ${expCallCount})`);
        releaseExp1();
        await tab1.waitForTimeout(50);
        await tab1.unroute("**/api/family/photos/explore");

        await bctxM02.close();
      }

      assert.deepEqual(r2Errors, [], `Unexpected JS errors in 11E: ${r2Errors.join("; ")}`);
    }

    // 11F. [R3 Fixes: R2-B01, R2-M01, R2-M04, R2-M05] Delayed 401 no-replay across account switch, sync DOM unmount before SW clear, Cloud Photos sub-view + photoNavEpoch guard & explicit forceReload refresh=1
    {
      const r3Errors = [];

      // 11F-1. R2-B01: Delayed 401 on a write request initiated by Account A arriving AFTER switching to Account B MUST NEVER replay under Account B's cookie!
      {
        const bctxB01 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        await mockAvatars(bctxB01);
        await bctxB01.addCookies([
          { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
        ]);
        const tabA = await bctxB01.newPage();
        const tabSwitch = await bctxB01.newPage();
        tabA.on("pageerror", (e) => r3Errors.push(`b01A:${e.message}`));
        tabSwitch.on("pageerror", (e) => r3Errors.push(`b01Sw:${e.message}`));

        await tabA.goto(`${ctx.baseUrl}/#tab=mine`, { waitUntil: "networkidle" });
        await tabA.waitForSelector('[data-action="set-vis"][data-id="sample-pack"][data-vis="private"]');

        let writeInterceptCount = 0;
        let markWriteHeld = null;
        let releaseWrite = null;
        const writeHeld = new Promise((r) => { markWriteHeld = r; });
        const writeGate = new Promise((r) => { releaseWrite = registerRouteGate(r); });
        await tabA.route("**/api/family/shares/sample-pack/settings", async (route) => {
          writeInterceptCount += 1;
          if (writeInterceptCount === 1) {
            if (markWriteHeld) markWriteHeld();
            await writeGate;
            await route.fulfill({ status: 401, contentType: "application/json", body: '{"error":"expired"}' });
            return;
          }
          await route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' });
        });
        await tabA.route("**/api/auth/token", (route) =>
          route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' })
        );

        // Account A triggers a mutating write (PUT visibility -> private), which holds in flight
        await tabA.locator('[data-action="set-vis"][data-id="sample-pack"][data-vis="private"]').first().click();
        await awaitWithTimeout(writeHeld, "11F-1 writeHeld");

        // While Account A's write is in flight, switch browser session to Account B (restrictedUser) and let tabA adopt Account B live!
        await bctxB01.clearCookies();
        await bctxB01.addCookies([
          { name: "access_token", value: ctx.restrictedCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
        ]);
        await tabSwitch.goto(`${ctx.baseUrl}/#tab=store`, { waitUntil: "networkidle" });
        await tabA.waitForFunction((bId) => window.__FAMILY_HUB_CACHE_STATS__().userId === bId, restrictedId, { timeout: 6000 });

        // Now release Account A's delayed 401 -> MUST NOT trigger recovery or replay Account A's write under Account B!
        releaseWrite();
        await tabA.waitForTimeout(350);
        assert.equal(writeInterceptCount, 1, `R2-B01: Delayed 401 from Account A MUST NOT replay write request under Account B (got ${writeInterceptCount} calls)!`);
        assert.equal(await tabA.evaluate(() => window.__FAMILY_HUB_CACHE_STATS__().userId), restrictedId, "R2-B01: Account B must remain cleanly signed in");

        await tabA.unroute("**/api/family/shares/sample-pack/settings");
        await tabA.unroute("**/api/auth/token");

        // (b) R2-B01: Even when same-account 401 recovery succeeds (and cookie silently rotates in another tab before any retry),
        // apiFetch MUST NEVER auto-replay the mutation!
        await bctxB01.clearCookies();
        await bctxB01.addCookies([
          { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
        ]);
        await tabA.goto("about:blank");
        await tabA.goto(`${ctx.baseUrl}/#tab=mine`, { waitUntil: "networkidle" });
        await tabA.waitForSelector('[data-action="set-vis"][data-id="sample-pack"][data-vis="private"]');
        let writeCount2 = 0;
        let markTokenHit = null;
        let releaseToken = null;
        const tokenHit = new Promise((r) => { markTokenHit = r; });
        const tokenGate = new Promise((r) => { releaseToken = registerRouteGate(r); });
        await tabA.route("**/api/family/shares/sample-pack/settings", async (route) => {
          writeCount2 += 1;
          await route.fulfill({ status: 401, contentType: "application/json", body: '{"error":"expired"}' });
        });
        await tabA.route("**/api/auth/token", async (route) => {
          if (markTokenHit) markTokenHit();
          await tokenGate;
          await route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' });
        });
        await tabA.locator('[data-action="set-vis"][data-id="sample-pack"][data-vis="private"]').first().click();
        await awaitWithTimeout(tokenHit, "11F-1 tokenHit");
        // Silently rotate cookie to Account B BEFORE recovery completes (no BroadcastChannel from another tab!)
        await bctxB01.clearCookies();
        await bctxB01.addCookies([
          { name: "access_token", value: ctx.restrictedCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
        ]);
        releaseToken();
        await tabA.waitForFunction((bId) => window.__FAMILY_HUB_CACHE_STATS__().userId === bId, restrictedId, { timeout: 6000 });
        await tabA.waitForTimeout(250);
        assert.equal(writeCount2, 1, `R2-B01: Silent cookie rotation before retry dispatch MUST NEVER replay write (got ${writeCount2} calls)!`);
        await tabA.unroute("**/api/family/shares/sample-pack/settings");
        await tabA.unroute("**/api/auth/token");
        await bctxB01.close();
      }

      // 11F-2. R2-M01: On 401 headers with a HELD/STALLED body, private DOM MUST be synchronously unmounted BEFORE the 401 body is released AND BEFORE FAMILY_HUB_AUTH_CLEAR is posted to SW!
      {
        const bctxM01 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        await mockAvatars(bctxM01);
        await bctxM01.addCookies([
          { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
        ]);
        const pM01 = await bctxM01.newPage();
        pM01.on("pageerror", (e) => r3Errors.push(`r2m01:${e.message}`));

        await pM01.goto(`${ctx.baseUrl}/#tab=store`, { waitUntil: "networkidle" });
        await pM01.waitForSelector("#store-results .store-card");
        await pM01.waitForFunction(() => Boolean(navigator.serviceWorker && navigator.serviceWorker.controller), { timeout: 10000 });

        // Spy on SW postMessage AND wrap window.fetch for /api/family/photos/timeline to return a 401 with a HELD ReadableStream body!
        await pM01.evaluate(() => {
          window.__R2_M01_OBSERVATIONS__ = [];
          window.__R2_M01_BODY_RELEASED__ = false;
          window.__R2_M01_BODY_CANCELED__ = false;
          const ctrl = navigator.serviceWorker.controller;
          const origPost = ctrl.postMessage.bind(ctrl);
          ctrl.postMessage = function (msg, transfer) {
            if (msg && msg.type === "FAMILY_HUB_AUTH_CLEAR") {
              window.__R2_M01_OBSERVATIONS__.push({
                storeCardsAtSwClear: document.querySelectorAll(".store-card").length,
                photoTilesAtSwClear: document.querySelectorAll(".photo-tile").length,
                hasRecoveringShell: document.querySelectorAll('[data-state="auth-recovering"]').length > 0,
                swrSizeAtSwClear: window.__FAMILY_HUB_CACHE_STATS__().size,
                bodyReleasedAtSwClear: window.__R2_M01_BODY_RELEASED__,
              });
            }
            return origPost(msg, transfer);
          };
          const origFetch = window.fetch.bind(window);
          let interceptedOnce = false;
          window.fetch = function (input, init) {
            const u = typeof input === "string" ? input : (input && input.url) || "";
            if (!interceptedOnce && u.includes("/api/family/photos/timeline")) {
              interceptedOnce = true;
              const stalledStream = new ReadableStream({
                start(streamCtrl) {
                  window.__R2_M01_RELEASE_401_BODY__ = () => {
                    window.__R2_M01_BODY_RELEASED__ = true;
                    try {
                      streamCtrl.enqueue(new TextEncoder().encode('{"error":"expired"}'));
                      streamCtrl.close();
                    } catch (_e) {}
                  };
                },
                cancel() {
                  window.__R2_M01_BODY_CANCELED__ = true;
                },
              });
              return Promise.resolve(
                new Response(stalledStream, { status: 401, headers: { "Content-Type": "application/json" } })
              );
            }
            return origFetch(input, init);
          };
        });

        let markRefreshHeld = null;
        let releaseRefresh = null;
        const refreshHeld = new Promise((r) => { markRefreshHeld = r; });
        const refreshGate = new Promise((r) => { releaseRefresh = registerRouteGate(r); });
        await pM01.route("**/api/auth/token", async (route) => {
          if (markRefreshHeld) markRefreshHeld();
          await refreshGate;
          await route.fulfill({ status: 401, contentType: "application/json", body: "{}" });
        });

        await pM01.click('.nav-tab[data-tab="photos"]');
        await awaitWithTimeout(refreshHeld, "11F-2 refreshHeld");

        // Check DOM & SW observation BEFORE releasing the 401 body!
        const midCheck = await pM01.evaluate(() => ({
          storeCardsNow: document.querySelectorAll(".store-card").length,
          photoTilesNow: document.querySelectorAll(".photo-tile").length,
          hasRecoveringNow: document.querySelectorAll('[data-state="auth-recovering"]').length > 0,
          bodyReleased: window.__R2_M01_BODY_RELEASED__,
          bodyCanceled: window.__R2_M01_BODY_CANCELED__,
          obs: window.__R2_M01_OBSERVATIONS__,
        }));
        assert.equal(midCheck.bodyReleased, false, "401 body must still be unreleased during this check");
        assert.equal(midCheck.storeCardsNow, 0, "R2-M01: Private .store-card DOM MUST unmount immediately on 401 headers even while 401 body is held!");
        assert.equal(midCheck.photoTilesNow, 0, "R2-M01: Private .photo-tile DOM MUST unmount immediately while 401 body is held!");
        assert.equal(midCheck.hasRecoveringNow, true, "R2-M01: Auth-recovering shell MUST mount immediately while 401 body is held!");
        assert.equal(midCheck.bodyCanceled, true, "R2-M01: Stalled 401 body stream should be canceled promptly");
        assert.ok(midCheck.obs.length >= 1, "Expected FAMILY_HUB_AUTH_CLEAR SW dispatch during 401 recovery");
        assert.equal(midCheck.obs[0].storeCardsAtSwClear, 0, "R2-M01: Private .store-card DOM MUST already be unmounted BEFORE SW cache clear is triggered!");
        assert.equal(midCheck.obs[0].photoTilesAtSwClear, 0, "R2-M01: Private .photo-tile DOM MUST already be unmounted BEFORE SW cache clear is triggered!");
        assert.equal(midCheck.obs[0].hasRecoveringShell, true, "R2-M01: Auth-recovering shell MUST already be painted synchronously BEFORE SW cache clear!");
        assert.equal(midCheck.obs[0].swrSizeAtSwClear, 0, "R2-M01: In-memory SWR state MUST already be cleared synchronously BEFORE SW cache clear!");
        assert.equal(midCheck.obs[0].bodyReleasedAtSwClear, false, "R2-M01: Recovery & SW clear must run before stalled 401 body finishes");

        releaseRefresh();
        await pM01.waitForSelector(".gate-card:not([data-state='auth-recovering'])", { timeout: 8000 });
        await pM01.unroute("**/api/auth/token");
        await bctxM01.close();
      }

      // 11F-3. R2-M04 + R2-M05: Held album detail A-to-B (success & error), leaving Albums, sub-view + photoNavEpoch guard & explicit forceReload refresh=1!
      {
        const bctxM04 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        await mockAvatars(bctxM04);
        await bctxM04.addCookies([
          { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
        ]);
        const pM04 = await bctxM04.newPage();
        pM04.on("pageerror", (e) => r3Errors.push(`r2m04:${e.message}`));

        await pM04.goto(`${ctx.baseUrl}/#tab=photos`, { waitUntil: "networkidle" });
        await pM04.waitForSelector(".photo-tile img");

        // R2-M05: Clicking explicit refresh on Timeline MUST send refresh=1
        const seenRefreshUrls = [];
        await pM04.route("**/api/family/photos/**", async (route) => {
          const u = route.request().url();
          if (u.includes("refresh=1")) seenRefreshUrls.push(u);
          await route.continue();
        });
        await pM04.click('[data-action="photos-refresh"]');
        await pM04.waitForFunction(() => !document.querySelector('[data-state="loading"]'), { timeout: 6000 });
        await pM04.waitForTimeout(150);
        assert.ok(
          seenRefreshUrls.some((u) => u.includes("/api/family/photos/timeline") && u.includes("refresh=1")),
          `R2-M05: Explicit Timeline refresh (forceReload) MUST pass refresh=1; saw: ${JSON.stringify(seenRefreshUrls)}`
        );

        // R2-M05: Clicking explicit refresh on Explore MUST send refresh=1 on /people and /explore
        await pM04.click('[data-action="photo-subtab"][data-sub="explore"]');
        await pM04.waitForSelector('[data-action="photo-explore-refresh"]');
        await pM04.click('[data-action="photo-explore-refresh"]');
        await pM04.waitForTimeout(300);
        assert.ok(
          seenRefreshUrls.some((u) => u.includes("/api/family/photos/people") && u.includes("refresh=1")),
          `R2-M05: Explicit Explore refresh MUST pass refresh=1 on /people; saw: ${JSON.stringify(seenRefreshUrls)}`
        );
        assert.ok(
          seenRefreshUrls.some((u) => u.includes("/api/family/photos/explore") && u.includes("refresh=1")),
          `R2-M05: Explicit Explore refresh MUST pass refresh=1 on /explore; saw: ${JSON.stringify(seenRefreshUrls)}`
        );

        // R2-M05-TEST: Clicking explicit refresh on Albums MUST send refresh=1 on /albums
        await pM04.click('[data-action="photo-subtab"][data-sub="albums"]');
        await pM04.waitForSelector('[data-action="photo-albums-refresh"]');
        const albRefreshRespPromise = pM04.waitForResponse(
          (r) => r.url().includes("/api/family/photos/albums") && r.url().includes("refresh=1"),
          { timeout: 6000 }
        );
        await pM04.click('[data-action="photo-albums-refresh"]');
        const albRefreshResp = await albRefreshRespPromise;
        assert.equal(albRefreshResp.status(), 200, "R2-M05-TEST: Albums refresh=1 response must succeed");
        assert.ok(
          seenRefreshUrls.some((u) => u.includes("/api/family/photos/albums") && u.includes("refresh=1")),
          `R2-M05-TEST: Explicit Albums refresh button MUST pass refresh=1 on /albums; saw: ${JSON.stringify(seenRefreshUrls)}`
        );
        await pM04.unroute("**/api/family/photos/**");

        // R2-M04 (a): Held Albums list -> leave to Timeline -> late list response must not paint into Timeline
        let markAlbHeld = null;
        let releaseAlb = null;
        const albHeld = new Promise((r) => { markAlbHeld = r; });
        const albGate = new Promise((r) => { releaseAlb = registerRouteGate(r); });
        await pM04.route("**/api/family/photos/albums", async (route) => {
          if (markAlbHeld) markAlbHeld();
          await albGate;
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              albums: [
                { id: "33333333-3333-4333-8333-333333333301", albumName: "WRONG-VIEW-ALBUM-SENTINEL", assetCount: 1, shared: false, isOwned: true, role: "owner" },
              ],
              ready: true,
              rev: "1",
            }),
          });
        });
        await pM04.click('[data-action="photo-subtab"][data-sub="albums"]');
        await awaitWithTimeout(albHeld, "11F-3 albHeld");
        await pM04.click('[data-action="photo-subtab"][data-sub="timeline"]');
        await pM04.waitForSelector(".photo-tile");
        releaseAlb();
        await pM04.waitForTimeout(250);
        const timelineTextAfterAlb = (await pM04.textContent("main")) || "";
        assert.ok(!timelineTextAfterAlb.includes("WRONG-VIEW-ALBUM-SENTINEL"), "R2-M04: Late Albums completion MUST NOT paint into active Timeline sub-view!");
        assert.ok((await pM04.locator(".photo-tile").count()) >= 1, "R2-M04: Active Timeline tiles must remain intact");
        await pM04.unroute("**/api/family/photos/albums");

        // R2-M04 (b): Held album detail A -> navigate to album B -> late album A 200 AND late album A 500 error MUST NOT overwrite or clear album B!
        const albAId = "33333333-3333-4333-8333-333333333311";
        const albBId = "33333333-3333-4333-8333-333333333322";
        await pM04.route("**/api/family/photos/albums", (route) =>
          route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              albums: [
                { id: albAId, albumName: "相册A延迟源", assetCount: 1, shared: false, isOwned: true, role: "owner" },
                { id: albBId, albumName: "相册B目标标题", assetCount: 1, shared: false, isOwned: true, role: "owner" },
              ],
              ready: true,
              rev: "2",
            }),
          })
        );
        let albACall = 0;
        let markAlbA1Held = null;
        let releaseAlbA1 = null;
        const albA1Held = new Promise((r) => { markAlbA1Held = r; });
        const albA1Gate = new Promise((r) => { releaseAlbA1 = registerRouteGate(r); });
        let markAlbA2Held = null;
        let releaseAlbA2 = null;
        const albA2Held = new Promise((r) => { markAlbA2Held = r; });
        const albA2Gate = new Promise((r) => { releaseAlbA2 = registerRouteGate(r); });
        let markAlbA3Held = null;
        let releaseAlbA3 = null;
        const albA3Held = new Promise((r) => { markAlbA3Held = r; });
        const albA3Gate = new Promise((r) => { releaseAlbA3 = registerRouteGate(r); });

        await pM04.route(`**/api/family/photos/albums/${albAId}`, async (route) => {
          albACall += 1;
          if (albACall === 1) {
            if (markAlbA1Held) markAlbA1Held();
            await albA1Gate;
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({ id: albAId, albumName: "相册A延迟覆盖成功", assetCount: 0, items: [], isOwned: true, role: "owner" }),
            });
            return;
          }
          if (albACall === 2) {
            if (markAlbA2Held) markAlbA2Held();
            await albA2Gate;
            await route.fulfill({
              status: 500,
              contentType: "application/json",
              body: JSON.stringify({ message: "相册A延迟报错" }),
            });
            return;
          }
          if (markAlbA3Held) markAlbA3Held();
          await albA3Gate;
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ id: albAId, albumName: "离开相册后延迟返回", assetCount: 0, items: [], isOwned: true, role: "owner" }),
          });
        });
        await pM04.route(`**/api/family/photos/albums/${albBId}`, (route) =>
          route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ id: albBId, albumName: "相册B目标标题", assetCount: 0, items: [], isOwned: true, role: "owner" }),
          })
        );

        await pM04.click('[data-action="photo-subtab"][data-sub="albums"]');
        await pM04.waitForSelector(`[data-action="photo-open-album"][data-album-id="${albAId}"]`);

        // Case 1: Open A (held) -> navigate via hash to B -> release A (200) -> B MUST stay active and not be overwritten by A!
        await pM04.click(`[data-action="photo-open-album"][data-album-id="${albAId}"]`);
        await awaitWithTimeout(albA1Held, "11F-3 albA1Held");
        await pM04.evaluate((bId) => { window.location.hash = `#tab=photos&sub=albums&album=${bId}`; }, albBId);
        await pM04.waitForFunction(() => (document.querySelector(".photo-album-detail-title")?.textContent || "").includes("相册B目标标题"), { timeout: 6000 });
        releaseAlbA1();
        await pM04.waitForTimeout(250);
        assert.ok(
          ((await pM04.textContent(".photo-album-detail-title")) || "").includes("相册B目标标题"),
          "R2-M04: Late Album A 200 detail MUST NOT overwrite active Album B!"
        );

        // Case 2: Open A (held) -> navigate via hash to B -> release A (500 error) -> B MUST remain active (activeAlbumId NOT cleared)!
        await pM04.evaluate((aId) => { window.location.hash = `#tab=photos&sub=albums&album=${aId}`; }, albAId);
        await awaitWithTimeout(albA2Held, "11F-3 albA2Held");
        await pM04.evaluate((bId) => { window.location.hash = `#tab=photos&sub=albums&album=${bId}`; }, albBId);
        await pM04.waitForFunction(() => (document.querySelector(".photo-album-detail-title")?.textContent || "").includes("相册B目标标题"), { timeout: 6000 });
        releaseAlbA2();
        await pM04.waitForTimeout(250);
        assert.ok(
          ((await pM04.textContent(".photo-album-detail-title")) || "").includes("相册B目标标题"),
          "R2-M04: Late Album A 500 error MUST NOT clear active Album B!"
        );

        // Case 3: Open A (held) -> leave Albums entirely to Timeline -> release A (200) -> Timeline stays active, Album A does not mount!
        await pM04.evaluate((aId) => { window.location.hash = `#tab=photos&sub=albums&album=${aId}`; }, albAId);
        await awaitWithTimeout(albA3Held, "11F-3 albA3Held");
        await pM04.click('[data-action="photo-subtab"][data-sub="timeline"]');
        await pM04.waitForSelector(".photo-tile");
        releaseAlbA3();
        await pM04.waitForTimeout(250);
        assert.equal(await pM04.locator(".photo-album-detail-title").count(), 0, "R2-M04: Late Album A detail after leaving Albums MUST NOT mount!");
        assert.ok(!((await pM04.textContent("main")) || "").includes("离开相册后延迟返回"), "R2-M04: Late Album A title MUST NOT appear after leaving Albums!");

        await pM04.unroute("**/api/family/photos/albums");
        await pM04.unroute(`**/api/family/photos/albums/${albAId}`);
        await pM04.unroute(`**/api/family/photos/albums/${albBId}`);
        await bctxM04.close();
      }

      // 11F-4. R2-M03: Warm hash/deep-link navigation to Store, Mine, Photos Timeline & Albums preserves 0ms cached first frame while network responses are HELD!
      {
        const bctxWarm = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        await mockAvatars(bctxWarm);
        await bctxWarm.addCookies([
          { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
        ]);
        const pWarm = await bctxWarm.newPage();
        pWarm.on("pageerror", (e) => r3Errors.push(`warmHash:${e.message}`));

        // Warm all four scopes
        await pWarm.goto(`${ctx.baseUrl}/#tab=store`, { waitUntil: "networkidle" });
        await pWarm.waitForSelector("#store-results .store-card");
        await pWarm.click('.nav-tab[data-tab="mine"]');
        await pWarm.waitForFunction(() => (document.querySelector("main")?.textContent || "").includes("示例"));
        await pWarm.click('.nav-tab[data-tab="photos"]');
        await pWarm.waitForSelector(".photo-tile");
        await pWarm.click('[data-action="photo-subtab"][data-sub="albums"]');
        await pWarm.waitForFunction(() => (document.querySelector("main")?.textContent || "").includes("三亚旅行"));

        // Hold ALL four network endpoints while navigating via hashchange!
        let releaseWarmAll = null;
        const warmAllGate = new Promise((r) => { releaseWarmAll = registerRouteGate(r); });
        await pWarm.route("**/api/family/store*", async (route) => { await warmAllGate; await route.continue().catch(() => {}); });
        await pWarm.route("**/api/family/mine*", async (route) => { await warmAllGate; await route.continue().catch(() => {}); });
        await pWarm.route("**/api/family/photos/timeline*", async (route) => { await warmAllGate; await route.continue().catch(() => {}); });
        await pWarm.route("**/api/family/photos/albums*", async (route) => { await warmAllGate; await route.continue().catch(() => {}); });
        try {
          await pWarm.evaluate(() => { window.location.hash = "#tab=store"; });
          await pWarm.waitForTimeout(80);
          assert.ok((await pWarm.locator("#store-results .store-card").count()) >= 1, "R2-M03: Warm hash navigation to #tab=store MUST render cached cards immediately while /store is held!");

          await pWarm.evaluate(() => { window.location.hash = "#tab=mine"; });
          await pWarm.waitForTimeout(80);
          assert.ok(((await pWarm.textContent("main")) || "").includes("示例"), "R2-M03: Warm hash navigation to #tab=mine MUST render cached items immediately while /mine is held!");

          await pWarm.evaluate(() => { window.location.hash = "#tab=photos&sub=timeline"; });
          await pWarm.waitForTimeout(80);
          assert.ok((await pWarm.locator(".photo-tile").count()) >= 1, "R2-M03: Warm hash navigation to #tab=photos&sub=timeline MUST render cached tiles immediately while /timeline is held!");

          await pWarm.evaluate(() => { window.location.hash = "#tab=photos&sub=albums"; });
          await pWarm.waitForTimeout(80);
          assert.ok(((await pWarm.textContent("main")) || "").includes("三亚旅行"), "R2-M03: Warm hash navigation to #tab=photos&sub=albums MUST render cached albums immediately while /albums is held!");
        } finally {
          releaseWarmAll();
          await pWarm.waitForTimeout(100);
          await pWarm.unroute("**/api/family/store*");
          await pWarm.unroute("**/api/family/mine*");
          await pWarm.unroute("**/api/family/photos/timeline*");
          await pWarm.unroute("**/api/family/photos/albums*");
          await bctxWarm.close();
        }
      }

      // 11F-5. SWR-BINDING-SYNC: Same-browser Immich unbind & rebind in Tab 1 synchronously clears open Album detail & fences held Explore search in sibling Tab 2!
      {
        const bctxBind = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        await mockAvatars(bctxBind);
        await bctxBind.addCookies([
          { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
        ]);
        const tab1 = await bctxBind.newPage();
        const tab2 = await bctxBind.newPage();
        tab1.on("pageerror", (e) => r3Errors.push(`bindT1:${e.message}`));
        tab2.on("pageerror", (e) => r3Errors.push(`bindT2:${e.message}`));

        try {
          // Ensure owner starts bound to ownerKey
          await fetch(`${ctx.baseUrl}/api/family/photos/binding`, {
            method: "PUT",
            headers: { Cookie: ctx.ownerCookie, "Content-Type": "application/json" },
            body: JSON.stringify({ apiKey: ctx.mockImmich.ownerKey }),
          });

          await tab1.goto(`${ctx.baseUrl}/#tab=photos`, { waitUntil: "networkidle" });
          await tab1.waitForSelector(".photo-tile");
          await tab2.goto(`${ctx.baseUrl}/#tab=photos&sub=albums`, { waitUntil: "networkidle" });
          await tab2.waitForSelector('[data-action="photo-open-album"]');

          // Part A: Tab 2 opens Album detail (三亚旅行); Tab 1 unbinds via UI -> Tab 2 MUST immediately unmount album detail without reload!
          await tab2.locator('[data-action="photo-open-album"]').first().click();
          await tab2.waitForFunction(() => (document.querySelector(".photo-album-detail-title")?.textContent || "").includes("三亚旅行"), { timeout: 6000 });

          await tab1.click('[data-action="open-photos-settings"]');
          await tab1.waitForSelector('[data-action="photos-unbind"]');
          await tab1.click('[data-action="photos-unbind"]');
          await tab1.waitForSelector("#fh-dialog-ok");
          await tab1.click("#fh-dialog-ok");

          await tab2.waitForFunction(() => {
            const detailTitle = document.querySelector(".photo-album-detail-title");
            const txt = document.querySelector("main")?.textContent || "";
            return !detailTitle && !txt.includes("三亚旅行");
          }, { timeout: 6000 });
          assert.equal(await tab2.locator(".photo-album-detail-title").count(), 0, "SWR-BINDING-SYNC: Sibling tab MUST close open Album detail immediately on unbind!");

          // Part B: Rebind Tab 1 to ownerKey, start a HELD Explore search on Tab 2, then rebind Tab 1 to bindableKey -> Tab 2 MUST clear Explore & discard held search!
          await tab1.waitForSelector('[data-action="photos-toggle-bind-form"], #photos-bind-key-input', { timeout: 6000 });
          if ((await tab1.locator("#photos-bind-key-input").count()) === 0) {
            await tab1.click('[data-action="photos-toggle-bind-form"]');
            await tab1.waitForSelector("#photos-bind-key-input");
          }
          await tab1.fill("#photos-bind-key-input", ctx.mockImmich.ownerKey);
          await tab1.click('[data-action="photos-bind-submit"]');
          await tab1.waitForSelector(".photo-tile", { timeout: 8000 });

          await tab2.click('[data-action="photo-subtab"][data-sub="explore"]');
          await tab2.waitForSelector("#photo-ai-search-input");
          let markBindSearchHeld = null;
          let releaseBindSearch = null;
          const bindSearchHeld = new Promise((r) => { markBindSearchHeld = r; });
          const bindSearchGate = new Promise((r) => { releaseBindSearch = registerRouteGate(r); });
          await tab2.route("**/api/family/photos/search", async (route) => {
            if (markBindSearchHeld) markBindSearchHeld();
            await bindSearchGate;
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({
                items: [
                  {
                    id: "11111111-1111-4111-8111-111111111101",
                    type: "IMAGE",
                    fileCreatedAt: "2026-12-07T09:42:38Z",
                    thumbUrl: "/api/family/photos/assets/11111111-1111-4111-8111-111111111101/thumbnail",
                    viewUrl: "/api/family/photos/assets/11111111-1111-4111-8111-111111111101/view?type=image",
                    downloadUrl: "/api/family/photos/assets/11111111-1111-4111-8111-111111111101/download?type=image",
                  },
                ],
                total: 1,
              }),
            });
          });
          await tab2.fill("#photo-ai-search-input", "旧绑定延迟探索搜索");
          await tab2.click('[data-action="photo-search-submit"]');
          await awaitWithTimeout(bindSearchHeld, "11F-5 bindSearchHeld");

          // Rebind Tab 1 to bindableKey via Settings modal
          if ((await tab1.locator("#photos-bind-key-input").count()) === 0) {
            if ((await tab1.locator('[data-action="photos-toggle-bind-form"]').count()) === 0) {
              await tab1.click('[data-action="open-photos-settings"]');
              await tab1.waitForSelector('[data-action="photos-toggle-bind-form"]');
            }
            await tab1.click('[data-action="photos-toggle-bind-form"]');
            await tab1.waitForSelector("#photos-bind-key-input");
          }
          await tab1.fill("#photos-bind-key-input", ctx.mockImmich.bindableKey);
          await tab1.click('[data-action="photos-bind-submit"]');

          // Wait for Tab 2 to synchronously clear Explore search screen upon receiving photo_binding_changed
          await tab2.waitForFunction(() => document.querySelectorAll(".photo-album-detail-title").length === 0, { timeout: 6000 });
          releaseBindSearch();
          await tab2.waitForTimeout(300);
          const tab2AfterRebind = (await tab2.textContent("main")) || "";
          assert.ok(!tab2AfterRebind.includes("旧绑定延迟探索搜索"), "SWR-BINDING-SYNC: Held Explore search from old binding MUST be discarded in sibling tab!");
          assert.equal(await tab2.locator(".photo-album-detail-title").count(), 0, "SWR-BINDING-SYNC: Sibling tab must not reopen old Explore search screen!");
          await tab2.unroute("**/api/family/photos/search");
        } finally {
          // Restore owner binding back to ownerKey
          await fetch(`${ctx.baseUrl}/api/family/photos/binding`, {
            method: "PUT",
            headers: { Cookie: ctx.ownerCookie, "Content-Type": "application/json" },
            body: JSON.stringify({ apiKey: ctx.mockImmich.ownerKey }),
          }).catch(() => {});
          await bctxBind.close();
        }
      }

      // 11F-6. R2-M02 (Receiver defense-in-depth): Page MUST reject obsolete/wrong-owner FAMILY_HUB_SW_AUTH_INVALIDATED messages!
      {
        const bctxRecv = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        await mockAvatars(bctxRecv);
        await bctxRecv.addCookies([
          { name: "access_token", value: ctx.restrictedCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
        ]);
        const pRecv = await bctxRecv.newPage();
        pRecv.on("pageerror", (e) => r3Errors.push(`r2m02Recv:${e.message}`));

        await pRecv.goto(`${ctx.baseUrl}/#tab=store`, { waitUntil: "networkidle" });
        await pRecv.waitForSelector("#store-results");
        await pRecv.waitForFunction(() => Boolean(navigator.serviceWorker && navigator.serviceWorker.controller), { timeout: 10000 });
        const statsBefore = await pRecv.evaluate(() => window.__FAMILY_HUB_CACHE_STATS__());
        assert.equal(statsBefore.userId, restrictedId);
        assert.ok(statsBefore.size > 0);

        // Dispatch synthetic obsolete SW invalidation messages (wrong owner + unscoped legacy) on navigator.serviceWorker
        await pRecv.evaluate((oldUid) => {
          navigator.serviceWorker.dispatchEvent(
            new MessageEvent("message", {
              data: { type: "FAMILY_HUB_SW_AUTH_INVALIDATED", reason: "session_401", invalidatedUserId: oldUid, epoch: 1 },
            })
          );
          navigator.serviceWorker.dispatchEvent(
            new MessageEvent("message", {
              data: { type: "FAMILY_HUB_SW_AUTH_INVALIDATED", reason: "session_401" },
            })
          );
        }, ownerId);
        await pRecv.waitForTimeout(200);
        const statsAfter = await pRecv.evaluate(() => window.__FAMILY_HUB_CACHE_STATS__());
        assert.equal(statsAfter.authenticated, true, "R2-M02: Obsolete/unscoped SW invalidation MUST NOT sign out current Account B!");
        assert.equal(statsAfter.userId, restrictedId, "R2-M02: Current Account B identity MUST remain intact");
        assert.ok(statsAfter.size > 0, "R2-M02: Current Account B SWR cache MUST NOT be wiped by obsolete SW invalidation!");
        await bctxRecv.close();
      }

      // 11F-7. R2-M03: Valid empty-list ([]) cache hits in Store & Mine MUST propagate cacheHit:true (no redundant redraw on unchanged [] & failed background refresh NEVER overwrites valid empty state!)
      {
        const bctxEmpty = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        await mockAvatars(bctxEmpty);
        await bctxEmpty.addCookies([
          { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
        ]);
        const pEmpty = await bctxEmpty.newPage();
        pEmpty.on("pageerror", (e) => r3Errors.push(`r2m03Empty:${e.message}`));

        let storeMode = "empty";
        let mineMode = "empty";
        let holdStore = false;
        let holdMine = false;
        let releaseStore = null;
        let releaseMine = null;
        let storeBgHits = 0;
        let mineBgHits = 0;
        await pEmpty.route("**/api/family/store*", async (route) => {
          storeBgHits += 1;
          if (holdStore) {
            await new Promise((r) => { releaseStore = registerRouteGate(r); });
          }
          if (storeMode === "fail") {
            await route.fulfill({
              status: 500,
              contentType: "application/json",
              body: JSON.stringify({ error: "upstream_down", message: "后台刷新失败" }),
            });
            return;
          }
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ items: [], rev: "empty-store-1" }),
          });
        });
        await pEmpty.route("**/api/family/mine*", async (route) => {
          mineBgHits += 1;
          if (holdMine) {
            await new Promise((r) => { releaseMine = registerRouteGate(r); });
          }
          if (mineMode === "fail") {
            await route.fulfill({
              status: 500,
              contentType: "application/json",
              body: JSON.stringify({ error: "upstream_down", message: "我的空间后台刷新失败" }),
            });
            return;
          }
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ items: [], rev: "empty-mine-1" }),
          });
        });

        try {
          // Warm BOTH Store & Mine with valid empty [] cache entries
          await pEmpty.goto(`${ctx.baseUrl}/#tab=store`, { waitUntil: "networkidle" });
          await pEmpty.waitForFunction(() => (document.querySelector("#store-results")?.textContent || "").includes("暂无内容"));
          await pEmpty.click('.nav-tab[data-tab="mine"]');
          await pEmpty.waitForFunction(() => (document.querySelector("main")?.textContent || "").includes("暂无分享"));

          // Part A: Unchanged [] background refresh on Store & Mine MUST NOT trigger redundant DOM redraws
          holdStore = true;
          const prevStoreHits = storeBgHits;
          await pEmpty.click('.nav-tab[data-tab="store"]');
          await pEmpty.waitForFunction(() => (document.querySelector("#store-results")?.textContent || "").includes("暂无内容"));
          await pEmpty.waitForFunction(() => Boolean(document.getElementById("store-results")));
          // Wait for held background refresh request to arrive, then attach MutationObserver before releasing
          while (storeBgHits <= prevStoreHits) await pEmpty.waitForTimeout(20);
          await pEmpty.evaluate(() => {
            window.__R2_M03_MUTATIONS__ = 0;
            const target = document.getElementById("app") || document.body;
            window.__R2_M03_OBS__ = new MutationObserver((list) => {
              window.__R2_M03_MUTATIONS__ += list.length;
            });
            window.__R2_M03_OBS__.observe(target, { childList: true, subtree: true });
          });
          holdStore = false;
          if (releaseStore) releaseStore();
          await pEmpty.waitForTimeout(250);
          const storeRedraws = await pEmpty.evaluate(() => {
            if (window.__R2_M03_OBS__) window.__R2_M03_OBS__.disconnect();
            return window.__R2_M03_MUTATIONS__ || 0;
          });
          assert.equal(storeRedraws, 0, `R2-M03: Unchanged empty Store [] background refresh MUST NOT trigger redundant redraw (saw ${storeRedraws} mutations)`);

          holdMine = true;
          const prevMineHits = mineBgHits;
          await pEmpty.click('.nav-tab[data-tab="mine"]');
          await pEmpty.waitForFunction(() => (document.querySelector("main")?.textContent || "").includes("暂无分享"));
          while (mineBgHits <= prevMineHits) await pEmpty.waitForTimeout(20);
          await pEmpty.evaluate(() => {
            window.__R2_M03_MINE_MUTATIONS__ = 0;
            const target = document.getElementById("app") || document.body;
            window.__R2_M03_MINE_OBS__ = new MutationObserver((list) => {
              window.__R2_M03_MINE_MUTATIONS__ += list.length;
            });
            window.__R2_M03_MINE_OBS__.observe(target, { childList: true, subtree: true });
          });
          holdMine = false;
          if (releaseMine) releaseMine();
          await pEmpty.waitForTimeout(250);
          const mineRedraws = await pEmpty.evaluate(() => {
            if (window.__R2_M03_MINE_OBS__) window.__R2_M03_MINE_OBS__.disconnect();
            return window.__R2_M03_MINE_MUTATIONS__ || 0;
          });
          assert.equal(mineRedraws, 0, `R2-M03: Unchanged empty Mine [] background refresh MUST NOT trigger redundant redraw (saw ${mineRedraws} mutations)`);

          // Part B: Failed (500) background refresh on Store & Mine MUST preserve valid empty cached state (ZERO load-error banner!)
          storeMode = "fail";
          const storeFailResp = pEmpty.waitForResponse((r) => r.url().includes("/api/family/store") && r.status() === 500, { timeout: 6000 });
          await pEmpty.click('.nav-tab[data-tab="store"]');
          await storeFailResp;
          await pEmpty.waitForTimeout(200);
          assert.equal(await pEmpty.locator('[data-state="load-error"]').count(), 0, "R2-M03: Failed background refresh MUST NOT overwrite valid empty Store cache with error state!");
          assert.ok(((await pEmpty.textContent("#store-results")) || "").includes("暂无内容"), "R2-M03: Valid empty Store state must remain visible after failed background refresh");

          mineMode = "fail";
          const mineFailResp = pEmpty.waitForResponse((r) => r.url().includes("/api/family/mine") && r.status() === 500, { timeout: 6000 });
          await pEmpty.click('.nav-tab[data-tab="mine"]');
          await mineFailResp;
          await pEmpty.waitForTimeout(200);
          assert.equal(await pEmpty.locator('[data-state="load-error"]').count(), 0, "R2-M03: Failed background refresh MUST NOT overwrite valid empty Mine cache with error state!");
          assert.ok(((await pEmpty.textContent("main")) || "").includes("暂无分享"), "R2-M03: Valid empty Mine state must remain visible after failed background refresh");
        } finally {
          await pEmpty.unroute("**/api/family/store*");
          await pEmpty.unroute("**/api/family/mine*");
          await bctxEmpty.close();
        }
      }

      // 11F-8. R2-M04 (Explore normal search): Completion callback MUST verify BOTH captured photoNavEpoch AND exact Explore sub-view (leave to Timeline AND leave-and-return to Explore)!
      {
        const bctxExpSearch = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        await mockAvatars(bctxExpSearch);
        await bctxExpSearch.addCookies([
          { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
        ]);
        const pExpSearch = await bctxExpSearch.newPage();
        pExpSearch.on("pageerror", (e) => r3Errors.push(`r2m04ExpSearch:${e.message}`));

        await pExpSearch.goto(`${ctx.baseUrl}/#tab=photos&sub=explore`, { waitUntil: "networkidle" });
        await pExpSearch.waitForSelector("#photo-ai-search-input");

        let searchCall = 0;
        let markSearch1Held = null;
        let releaseSearch1 = null;
        const search1Held = new Promise((r) => { markSearch1Held = r; });
        const search1Gate = new Promise((r) => { releaseSearch1 = registerRouteGate(r); });
        let markSearch2Held = null;
        let releaseSearch2 = null;
        const search2Held = new Promise((r) => { markSearch2Held = r; });
        const search2Gate = new Promise((r) => { releaseSearch2 = registerRouteGate(r); });
        let markSearch3Held = null;
        let releaseSearch3 = null;
        const search3Held = new Promise((r) => { markSearch3Held = r; });
        const search3Gate = new Promise((r) => { releaseSearch3 = registerRouteGate(r); });
        const sentinelAssetId = "44444444-4444-4444-8444-444444444401";
        const activeSearchAssetId = "44444444-4444-4444-8444-444444444403";

        await pExpSearch.route("**/api/family/photos/search", async (route) => {
          searchCall += 1;
          let assetId = sentinelAssetId;
          let filename = "STALE-EXPLORE-SEARCH-SENTINEL.jpg";
          if (searchCall === 1) {
            if (markSearch1Held) markSearch1Held();
            await search1Gate;
          } else if (searchCall === 2) {
            if (markSearch2Held) markSearch2Held();
            await search2Gate;
          } else {
            assetId = activeSearchAssetId;
            filename = "REPEATED-EXPLORE-CLICK-SURVIVED.jpg";
            if (markSearch3Held) markSearch3Held();
            await search3Gate;
          }
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              items: [
                {
                  id: assetId,
                  type: "IMAGE",
                  filename,
                  fileCreatedAt: "2026-12-07T09:42:38Z",
                  thumbUrl: `/api/family/photos/assets/${assetId}/thumbnail`,
                  viewUrl: `/api/family/photos/assets/${assetId}/view?type=image`,
                  downloadUrl: `/api/family/photos/assets/${assetId}/download?type=image`,
                },
              ],
              total: 1,
            }),
          });
        });

        try {
          // Case A: Start search -> leave Explore to Timeline -> release search -> Timeline stays active, stale search does not apply!
          await pExpSearch.fill("#photo-ai-search-input", "离开后延迟搜索A");
          await pExpSearch.click('[data-action="photo-search-submit"]');
          await awaitWithTimeout(search1Held, "11F-8 search1Held");
          await pExpSearch.click('[data-action="photo-subtab"][data-sub="timeline"]');
          await pExpSearch.waitForSelector(".photo-tile");
          releaseSearch1();
          await pExpSearch.waitForTimeout(250);
          assert.equal(await pExpSearch.locator(`.photo-tile[data-id="${sentinelAssetId}"]`).count(), 0, "R2-M04: Stale Explore search MUST NOT paint after leaving to Timeline!");

          // Case B: Return to Explore -> start search #2 (held) -> leave to Timeline -> QUICKLY return to Explore -> release stale search #2 -> photoNavEpoch changed so stale search MUST NOT overwrite Explore UI!
          await pExpSearch.click('[data-action="photo-subtab"][data-sub="explore"]');
          await pExpSearch.waitForSelector("#photo-ai-search-input");
          await pExpSearch.fill("#photo-ai-search-input", "离开再返回延迟搜索B");
          await pExpSearch.click('[data-action="photo-search-submit"]');
          await awaitWithTimeout(search2Held, "11F-8 search2Held");
          await pExpSearch.click('[data-action="photo-subtab"][data-sub="timeline"]');
          await pExpSearch.click('[data-action="photo-subtab"][data-sub="explore"]');
          await pExpSearch.waitForSelector("#photo-ai-search-input");
          releaseSearch2();
          await pExpSearch.waitForTimeout(250);
          assert.equal(await pExpSearch.locator(`.photo-tile[data-id="${sentinelAssetId}"]`).count(), 0, "R2-M04: Stale Explore search MUST NOT overwrite UI after leaving and returning to Explore!");
          assert.equal(await pExpSearch.locator(".photo-album-detail-title").count(), 0, "R2-M04: Explore landing view must remain active without stale search overlay!");

          // Case C (R2-M04 R4): Start search #3 on Explore (held) -> repeatedly click the ALREADY ACTIVE Explore sub-tab -> MUST be a no-op (MUST NOT advance photoNavEpoch or drop the in-flight search result!)
          await pExpSearch.fill("#photo-ai-search-input", "重复点探索保活搜索C");
          await pExpSearch.click('[data-action="photo-search-submit"]');
          await awaitWithTimeout(search3Held, "11F-8 search3Held");
          await pExpSearch.click('[data-action="photo-subtab"][data-sub="explore"]');
          await pExpSearch.click('[data-action="photo-subtab"][data-sub="explore"]');
          releaseSearch3();
          await pExpSearch.waitForSelector(`.photo-tile[data-id="${activeSearchAssetId}"]`, { timeout: 6000 });
          assert.equal(
            await pExpSearch.locator(`.photo-tile[data-id="${activeSearchAssetId}"]`).count(),
            1,
            "R2-M04: Repeatedly clicking the active Explore sub-tab while search is in flight MUST NOT drop the search result!"
          );
          assert.equal(
            await pExpSearch.locator(".photo-grid .spinner, .boot-loader .spinner").count(),
            0,
            "R2-M04: Search loading spinner must clear after in-flight search finishes!"
          );
        } finally {
          await pExpSearch.unroute("**/api/family/photos/search");
          await bctxExpSearch.close();
        }
      }

      // 11F-9. R2-M04-COLD-RETURN: Leaving Albums or Explore during a cold load and quickly returning MUST NOT deadlock!
      {
        const bctxCold = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        await mockAvatars(bctxCold);
        await bctxCold.addCookies([
          { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
        ]);
        const pCold = await bctxCold.newPage();
        pCold.on("pageerror", (e) => r3Errors.push(`r2m04Cold:${e.message}`));

        await pCold.goto(`${ctx.baseUrl}/#tab=photos`, { waitUntil: "networkidle" });
        await pCold.waitForSelector(".photo-tile");

        // (a) Cold Albums leave-and-quick-return
        let coldAlbCalls = 0;
        let markColdAlb1Held = null;
        let releaseColdAlb1 = null;
        const coldAlb1Held = new Promise((r) => { markColdAlb1Held = r; });
        const coldAlb1Gate = new Promise((r) => { releaseColdAlb1 = registerRouteGate(r); });
        await pCold.route("**/api/family/photos/albums", async (route) => {
          coldAlbCalls += 1;
          if (coldAlbCalls === 1) {
            if (markColdAlb1Held) markColdAlb1Held();
            await coldAlb1Gate;
          }
          await route.continue().catch(() => {});
        });

        await pCold.click('[data-action="photo-subtab"][data-sub="albums"]');
        await awaitWithTimeout(coldAlb1Held, "11F-9 coldAlb1Held");
        // Leave during cold load & immediately return while call #1 is STILL held!
        await pCold.click('[data-action="photo-subtab"][data-sub="timeline"]');
        await pCold.click('[data-action="photo-subtab"][data-sub="albums"]');
        await pCold.waitForFunction(() => (document.querySelector("main")?.textContent || "").includes("三亚旅行"), { timeout: 6000 });
        assert.ok(coldAlbCalls >= 2, `R2-M04-COLD-RETURN: Quick return to cold Albums MUST NOT deadlock on old loading flag (got ${coldAlbCalls} calls)`);
        releaseColdAlb1();
        await pCold.waitForTimeout(150);
        assert.ok(((await pCold.textContent("main")) || "").includes("三亚旅行"), "R2-M04-COLD-RETURN: Albums content must remain intact after stale call #1 finishes");
        await pCold.unroute("**/api/family/photos/albums");

        // (b) Cold Explore leave-and-quick-return
        let coldExpCalls = 0;
        let markColdExp1Held = null;
        let releaseColdExp1 = null;
        const coldExp1Held = new Promise((r) => { markColdExp1Held = r; });
        const coldExp1Gate = new Promise((r) => { releaseColdExp1 = registerRouteGate(r); });
        await pCold.route("**/api/family/photos/explore", async (route) => {
          coldExpCalls += 1;
          if (coldExpCalls === 1) {
            if (markColdExp1Held) markColdExp1Held();
            await coldExp1Gate;
          }
          await route.continue().catch(() => {});
        });

        await pCold.click('[data-action="photo-subtab"][data-sub="explore"]');
        await awaitWithTimeout(coldExp1Held, "11F-9 coldExp1Held");
        await pCold.click('[data-action="photo-subtab"][data-sub="timeline"]');
        await pCold.click('[data-action="photo-subtab"][data-sub="explore"]');
        await pCold.waitForFunction(
          () => {
            const txt = document.querySelector("main")?.textContent || "";
            return txt.includes("Tokyo") || txt.includes("示例");
          },
          { timeout: 6000 }
        );
        assert.ok(coldExpCalls >= 2, `R2-M04-COLD-RETURN: Quick return to cold Explore MUST NOT deadlock on old loading flag (got ${coldExpCalls} calls)`);
        releaseColdExp1();
        await pCold.waitForTimeout(150);
        await pCold.unroute("**/api/family/photos/explore");
        await bctxCold.close();
      }

      // 11F-10. SWR-LOCAL-MUTATION-SYNC: Multi-tab owner-scoped delete/revoke broadcast immediately updates open Album detail, Explore search, open Lightbox, AND fences stale in-flight Album detail fetch!
      {
        const bctxMut = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        await mockAvatars(bctxMut);
        await bctxMut.addCookies([
          { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
        ]);
        const tab1 = await bctxMut.newPage();
        const tab2 = await bctxMut.newPage();
        tab1.on("pageerror", (e) => r3Errors.push(`mutSyncT1:${e.message}`));
        tab2.on("pageerror", (e) => r3Errors.push(`mutSyncT2:${e.message}`));

        const syncAlbId = "55555555-5555-4555-8555-555555555501";
        const assetDelId = "55555555-5555-4555-8555-555555555511";
        const assetKeepId = "55555555-5555-4555-8555-555555555522";
        const makeMockAsset = (id, name) => ({
          id,
          type: "IMAGE",
          filename: name,
          bucket: "2026-12-01",
          fileCreatedAt: "2026-12-07T09:42:38Z",
          thumbUrl: `/api/family/photos/assets/${id}/thumbnail`,
          viewUrl: `/api/family/photos/assets/${id}/view?type=image`,
          downloadUrl: `/api/family/photos/assets/${id}/download?type=image`,
        });

        let serverDeleted = false;
        let holdNextAlbumDetail = false;
        let markAlbDetailHeld = null;
        let releaseAlbDetail = null;
        let albDetailHeld = null;
        let albDetailGate = null;

        const routePhotosForTab = async (p) => {
          await p.route("**/api/family/photos/timeline*", async (route) => {
            const items = serverDeleted
              ? [makeMockAsset(assetKeepId, "keep.jpg")]
              : [makeMockAsset(assetDelId, "delete-me.jpg"), makeMockAsset(assetKeepId, "keep.jpg")];
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({
                connected: true,
                totalCount: items.length,
                hasMore: false,
                buckets: [{ timeBucket: "2026-12-01", count: items.length }],
                loadedBuckets: ["2026-12-01"],
                nextBucket: null,
                nextOffset: 0,
                items,
              }),
            });
          });
          await p.route("**/api/family/photos/albums", async (route) => {
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({
                albums: [
                  { id: syncAlbId, albumName: "多标签同步测试相册", assetCount: serverDeleted ? 1 : 2, shared: false, isOwned: true, role: "owner" },
                ],
                ready: true,
                rev: serverDeleted ? "2" : "1",
              }),
            });
          });
          await p.route(`**/api/family/photos/albums/${syncAlbId}`, async (route) => {
            if (holdNextAlbumDetail) {
              holdNextAlbumDetail = false;
              const staleSnapshot = [makeMockAsset(assetDelId, "delete-me.jpg"), makeMockAsset(assetKeepId, "keep.jpg")];
              if (markAlbDetailHeld) markAlbDetailHeld();
              await albDetailGate;
              await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({
                  id: syncAlbId,
                  albumName: "多标签同步测试相册",
                  assetCount: staleSnapshot.length,
                  isOwned: true,
                  role: "owner",
                  items: staleSnapshot,
                }),
              });
              return;
            }
            const items = serverDeleted
              ? [makeMockAsset(assetKeepId, "keep.jpg")]
              : [makeMockAsset(assetDelId, "delete-me.jpg"), makeMockAsset(assetKeepId, "keep.jpg")];
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({
                id: syncAlbId,
                albumName: "多标签同步测试相册",
                assetCount: items.length,
                isOwned: true,
                role: "owner",
                items,
              }),
            });
          });
          await p.route("**/api/family/photos/search", async (route) => {
            const items = serverDeleted
              ? [makeMockAsset(assetKeepId, "keep.jpg")]
              : [makeMockAsset(assetDelId, "delete-me.jpg"), makeMockAsset(assetKeepId, "keep.jpg")];
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({ items, total: items.length }),
            });
          });
          await p.route(`**/api/family/photos/assets/${assetDelId}`, async (route) => {
            if (route.request().method() === "DELETE") {
              serverDeleted = true;
              await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
              return;
            }
            await route.continue().catch(() => {});
          });
          await p.route("**/api/family/photos/assets/*/thumbnail", async (route) => {
            await route.fulfill({ status: 200, contentType: "image/png", body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+X2gAAAAASUVORK5CYII=", "base64") });
          });
          await p.route("**/api/family/photos/assets/*/view*", async (route) => {
            await route.fulfill({ status: 200, contentType: "image/png", body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+X2gAAAAASUVORK5CYII=", "base64") });
          });
        };

        try {
          await routePhotosForTab(tab1);
          await routePhotosForTab(tab2);

          // Part A: Open Album detail + Open Lightbox on Tab 2 -> Delete assetDelId via UI in Tab 1 -> Tab 2 closes Lightbox & removes deleted asset from Album detail immediately!
          await tab1.goto(`${ctx.baseUrl}/#tab=photos`, { waitUntil: "networkidle" });
          await tab1.waitForSelector(`.photo-tile[data-id="${assetDelId}"]`);
          await tab2.goto(`${ctx.baseUrl}/#tab=photos&sub=albums&album=${syncAlbId}`, { waitUntil: "networkidle" });
          await tab2.waitForSelector(`.photo-tile[data-id="${assetDelId}"]`);
          await tab2.click(`.photo-tile[data-id="${assetDelId}"]`);
          await tab2.waitForSelector("#photo-lightbox-dialog");

          // Trigger real UI delete in Tab 1 via Lightbox delete
          await tab1.click(`.photo-tile[data-id="${assetDelId}"]`);
          await tab1.waitForSelector("#photo-lightbox-del");
          await tab1.click("#photo-lightbox-del");
          await tab1.waitForSelector("#fh-dialog-ok");
          await tab1.click("#fh-dialog-ok");

          await tab2.waitForFunction(
            (delId) => !document.getElementById("photo-lightbox-dialog") && !document.querySelector(`.photo-tile[data-id="${delId}"]`),
            assetDelId,
            { timeout: 6000 }
          );
          assert.equal(await tab2.locator("#photo-lightbox-dialog").count(), 0, "SWR-LOCAL-MUTATION-SYNC: Tab 2 MUST immediately close open Lightbox for deleted photo!");
          assert.equal(await tab2.locator(`.photo-tile[data-id="${assetDelId}"]`).count(), 0, "SWR-LOCAL-MUTATION-SYNC: Tab 2 MUST immediately remove deleted photo from open Album detail!");
          assert.equal(await tab2.locator(`.photo-tile[data-id="${assetKeepId}"]`).count(), 1, "SWR-LOCAL-MUTATION-SYNC: Tab 2 MUST keep unaffected photo in open Album detail!");

          // Part B: Open Explore search results on Tab 2 -> Delete assetDelId in Tab 1 -> Tab 2 immediately removes deleted asset from Explore search results!
          if ((await tab1.locator("#photo-lightbox-dialog").count()) > 0) {
            await tab1.click('[data-action="photo-lightbox-close"]');
            await tab1.waitForSelector("#photo-lightbox-dialog", { state: "detached", timeout: 4000 });
          }
          serverDeleted = false;
          await tab1.click('[data-action="photos-refresh"]');
          await tab1.waitForSelector(`.photo-tile[data-id="${assetDelId}"]`);
          await tab2.click('[data-action="photo-subtab"][data-sub="explore"]');
          await tab2.waitForSelector("#photo-ai-search-input");
          await tab2.fill("#photo-ai-search-input", "多标签同步搜索");
          await tab2.click('[data-action="photo-search-submit"]');
          await tab2.waitForSelector(`.photo-tile[data-id="${assetDelId}"]`);

          await tab1.click(`.photo-tile[data-id="${assetDelId}"]`);
          await tab1.waitForSelector("#photo-lightbox-del");
          await tab1.click("#photo-lightbox-del");
          await tab1.waitForSelector("#fh-dialog-ok");
          await tab1.click("#fh-dialog-ok");

          await tab2.waitForFunction((delId) => !document.querySelector(`.photo-tile[data-id="${delId}"]`), assetDelId, { timeout: 6000 });
          assert.equal(await tab2.locator(`.photo-tile[data-id="${assetDelId}"]`).count(), 0, "SWR-LOCAL-MUTATION-SYNC: Tab 2 MUST immediately remove deleted photo from Explore search results!");
          assert.equal(await tab2.locator(`.photo-tile[data-id="${assetKeepId}"]`).count(), 1, "SWR-LOCAL-MUTATION-SYNC: Remaining Explore search result MUST stay visible!");

          // Part C: In-flight Album detail fetch on Tab 2 MUST be fenced by mutation generation so stale in-flight response CANNOT repaint deleted item!
          if ((await tab1.locator("#photo-lightbox-dialog").count()) > 0) {
            await tab1.click('[data-action="photo-lightbox-close"]');
            await tab1.waitForSelector("#photo-lightbox-dialog", { state: "detached", timeout: 4000 });
          }
          serverDeleted = false;
          await tab1.click('[data-action="photos-refresh"]');
          await tab1.waitForSelector(`.photo-tile[data-id="${assetDelId}"]`);
          albDetailHeld = new Promise((r) => { markAlbDetailHeld = r; });
          albDetailGate = new Promise((r) => { releaseAlbDetail = registerRouteGate(r); });
          holdNextAlbumDetail = true;

          await tab2.click('[data-action="photo-subtab"][data-sub="albums"]');
          await tab2.waitForSelector(`[data-action="photo-open-album"][data-album-id="${syncAlbId}"]`);
          await tab2.click(`[data-action="photo-open-album"][data-album-id="${syncAlbId}"]`);
          await awaitWithTimeout(albDetailHeld, "11F-10 albDetailHeld");

          // While Tab 2's album detail fetch #1 (stale snapshot with assetDelId) is HELD, Tab 1 deletes assetDelId!
          await tab1.click(`.photo-tile[data-id="${assetDelId}"]`);
          await tab1.waitForSelector("#photo-lightbox-del");
          await tab1.click("#photo-lightbox-del");
          await tab1.waitForSelector("#fh-dialog-ok");
          await tab1.click("#fh-dialog-ok");

          // Wait for Tab 2's fresh reload (call #2) to render ONLY assetKeepId
          await tab2.waitForSelector(`.photo-tile[data-id="${assetKeepId}"]`, { timeout: 6000 });
          assert.equal(await tab2.locator(`.photo-tile[data-id="${assetDelId}"]`).count(), 0);

          // Now release stale in-flight call #1 (containing assetDelId) -> MUST be rejected and NEVER repaint assetDelId!
          releaseAlbDetail();
          await tab2.waitForTimeout(250);
          assert.equal(
            await tab2.locator(`.photo-tile[data-id="${assetDelId}"]`).count(),
            0,
            "SWR-LOCAL-MUTATION-SYNC: Stale in-flight Album detail response MUST NOT repaint deleted photo!"
          );
          assert.equal(await tab2.locator(`.photo-tile[data-id="${assetKeepId}"]`).count(), 1);

          // Part D: Cross-account isolation — local_mutation for a different owner MUST be completely ignored!
          await tab2.evaluate((keepId) => {
            const ch = new BroadcastChannel("family-hub-auth-v1");
            ch.postMessage({
              type: "local_mutation",
              senderId: "foreign-account-tab",
              userId: "foreign-other-owner-id",
              owner: "foreign-other-owner-id",
              kind: "photo_delete",
              scopes: ["photos:timeline", "photos:albums", "photos:explore"],
              assetIds: [keepId],
              ts: Date.now(),
            });
            ch.close();
          }, assetKeepId);
          await tab2.waitForTimeout(200);
          assert.equal(
            await tab2.locator(`.photo-tile[data-id="${assetKeepId}"]`).count(),
            1,
            "SWR-LOCAL-MUTATION-SYNC: Cross-account local_mutation MUST be ignored!"
          );
        } finally {
          await bctxMut.close();
        }
      }

      // 11F-11. SWR-BINDING-COMPLETION: Late Immich bind (PUT) & unbind (DELETE) completions resolving AFTER switching to Account B MUST NOT corrupt Account B's state or emit cross-account photo_binding_changed!
      for (const bindMode of ["bind", "unbind"]) {
        const bctxBindComp = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        await mockAvatars(bctxBindComp);
        await bctxBindComp.addCookies([
          { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
        ]);
        const pComp = await bctxBindComp.newPage();
        const pObserver = await bctxBindComp.newPage();
        pComp.on("pageerror", (e) => r3Errors.push(`bindComp_${bindMode}:${e.message}`));
        pObserver.on("pageerror", (e) => r3Errors.push(`bindObs_${bindMode}:${e.message}`));

        let markWriteHeld = null;
        let releaseWrite = null;
        const writeHeld = new Promise((r) => { markWriteHeld = r; });
        const writeGate = new Promise((r) => { releaseWrite = registerRouteGate(r); });

        try {
          await pObserver.goto(`${ctx.baseUrl}/#tab=store`, { waitUntil: "networkidle" });
          await pObserver.evaluate(() => {
            window.__OBSERVED_BIND_EVENTS__ = [];
            const ch = new BroadcastChannel("family-hub-auth-v1");
            ch.onmessage = (ev) => {
              if (ev && ev.data && ev.data.type === "photo_binding_changed") {
                window.__OBSERVED_BIND_EVENTS__.push(ev.data);
              }
            };
            window.__OBSERVED_BIND_CH__ = ch;
          });

          await pComp.goto(`${ctx.baseUrl}/#tab=photos`, { waitUntil: "networkidle" });
          await pComp.waitForSelector('[data-action="open-photos-settings"]');
          await pComp.route("**/api/family/photos/binding", async (route) => {
            const m = route.request().method();
            if ((bindMode === "bind" && m === "PUT") || (bindMode === "unbind" && m === "DELETE")) {
              if (markWriteHeld) markWriteHeld();
              await writeGate;
              await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({ ok: true, connected: bindMode === "bind" }),
              });
              return;
            }
            await route.continue().catch(() => {});
          });

          await pComp.click('[data-action="open-photos-settings"]');
          if (bindMode === "bind") {
            await pComp.waitForSelector('[data-action="photos-toggle-bind-form"], #photos-bind-key-input');
            if ((await pComp.locator("#photos-bind-key-input").count()) === 0) {
              await pComp.click('[data-action="photos-toggle-bind-form"]');
              await pComp.waitForSelector("#photos-bind-key-input");
            }
            await pComp.fill("#photos-bind-key-input", ctx.mockImmich.ownerKey);
            await pComp.click('[data-action="photos-bind-submit"]');
          } else {
            await pComp.waitForSelector('[data-action="photos-unbind"]');
            await pComp.click('[data-action="photos-unbind"]');
            await pComp.waitForSelector("#fh-dialog-ok");
            await pComp.click("#fh-dialog-ok");
          }
          await awaitWithTimeout(writeHeld, "11F-11 writeHeld");

          // Switch browser session from Account A (owner) to Account B (restricted) BEFORE Account A's binding write resolves!
          await bctxBindComp.clearCookies();
          await bctxBindComp.addCookies([
            { name: "access_token", value: ctx.restrictedCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
          ]);
          await pObserver.evaluate((nextUid) => {
            const ch = new BroadcastChannel("family-hub-auth-v1");
            ch.postMessage({ type: "auth_sync", senderId: "switch-driver", userId: nextUid, ts: Date.now() });
            ch.close();
          }, restrictedId);

          await pComp.waitForFunction(
            (expectedUid) => {
              const s = window.__FAMILY_HUB_CACHE_STATS__ && window.__FAMILY_HUB_CACHE_STATS__();
              return s && s.authenticated === true && s.userId === expectedUid;
            },
            restrictedId,
            { timeout: 8000 }
          );
          // Navigate Account B to Store so we can confirm Account B's state & epoch remain completely undisturbed
          await pComp.click('.nav-tab[data-tab="store"]');
          await pComp.waitForSelector("#store-results");
          const acctBStatsBefore = await pComp.evaluate(() => window.__FAMILY_HUB_CACHE_STATS__());
          assert.equal(acctBStatsBefore.userId, restrictedId);

          // Now release Account A's held bind/unbind response (200 OK) -> MUST be completely ignored!
          releaseWrite();
          await pComp.waitForTimeout(300);

          const acctBStatsAfter = await pComp.evaluate(() => window.__FAMILY_HUB_CACHE_STATS__());
          const emittedBindEvents = await pObserver.evaluate(() => window.__OBSERVED_BIND_EVENTS__ || []);
          assert.equal(acctBStatsAfter.userId, restrictedId, `SWR-BINDING-COMPLETION (${bindMode}): Account B identity must remain intact`);
          assert.equal(acctBStatsAfter.accountEpoch, acctBStatsBefore.accountEpoch, `SWR-BINDING-COMPLETION (${bindMode}): Account B epoch must NOT be disturbed by late Account A ${bindMode}`);
          assert.equal(
            emittedBindEvents.length,
            0,
            `SWR-BINDING-COMPLETION (${bindMode}): Late Account A ${bindMode} completion MUST NOT emit photo_binding_changed (especially not under Account B)! Got: ${JSON.stringify(emittedBindEvents)}`
          );
        } finally {
          await pComp.unroute("**/api/family/photos/binding").catch(() => {});
          await bctxBindComp.close();
        }
      }

      assert.deepEqual(r3Errors, [], `Unexpected JS errors in 11F: ${r3Errors.join("; ")}`);
    }

    console.log("  [PASS] [Cache Phase 1] Unified 0ms SWR (clicks + hash/deep-links + shared albums), R2-B01 no-replay, R2-M01 held-401-body sync unmount, R2-M02 SW invalidation pinning, R2-M04 held album detail guard & SWR-BINDING-SYNC verified");
  }

  // === Scenario 11G: Duplicate Photo Cleanup — Allow Whole-Group Trash (0 Kept), Keep-1 Regression & 390px/1280px Geometry ===
  {
    const urlObj = new URL(ctx.baseUrl);
    // (1) Real-backend 390px Mobile flow: uncheck last kept photo -> 0 kept -> confirm modal -> real POST resolve -> group disappears
    const bctxDup = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await bctxDup.addCookies([
      { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
    ]);
    const pageDup = await bctxDup.newPage();
    const dupErrors = [];
    pageDup.on("pageerror", (e) => dupErrors.push(e.message));
    try {
      await pageDup.goto(`${ctx.baseUrl}/#tab=photos&sub=explore&view=duplicates`, { waitUntil: "networkidle" });
      await pageDup.waitForSelector(".photo-dup-card");
      assert.equal(await pageDup.locator(".photo-dup-item.is-kept").count(), 1, "Default duplicate group keeps 1 recommended photo");
      assert.equal(await pageDup.locator(".photo-dup-item.is-discard").count(), 1, "Default duplicate group marks 1 copy for trash");
      assert.ok(
        (await pageDup.textContent('[data-action="photo-dup-resolve-selected"]')).includes("保留已选，删其余（1 张）"),
        "Default primary button must show keep-selected label"
      );
      await maybeSaveGuardScreenshot(pageDup, "dup-default-390.png");
      await assertCleanMobileLayout(pageDup, "Mobile Duplicates Default (390px)");

      // Uncheck the sole kept photo -> 0 kept MUST be allowed (no '每组至少保留 1 张' block)
      await pageDup.click('.photo-dup-item.is-kept [data-action="photo-dup-toggle-keep"]');
      assert.equal(await pageDup.locator(".photo-dup-item.is-kept").count(), 0, "User must be able to uncheck all kept photos (0 kept)");
      assert.equal(await pageDup.locator(".photo-dup-item.is-discard").count(), 2, "All 2 photos must show discard state when 0 kept");
      const primaryBtn = pageDup.locator('[data-action="photo-dup-resolve-selected"]');
      assert.ok((await primaryBtn.getAttribute("class")).includes("btn-danger"), "0-kept primary CTA must switch to danger tint");
      assert.ok(
        (await primaryBtn.textContent()).includes("整组移入回收站（2 张）"),
        "0-kept primary CTA must clearly display '整组移入回收站（2 张）'"
      );
      assert.equal(await pageDup.locator('[data-action="photo-dup-trash-all"]').count(), 0, "0-kept card must not duplicate a second trash-all button");
      assert.equal(await pageDup.locator('[data-action="photo-dup-reset-keep"]').count(), 1, "0-kept card must offer 恢复推荐 button");
      await maybeSaveGuardScreenshot(pageDup, "dup-zero-keep-390.png");
      await assertCleanMobileLayout(pageDup, "Mobile Duplicates Zero-Keep (390px)");

      // Reset to recommendation then uncheck again
      await pageDup.click('[data-action="photo-dup-reset-keep"]');
      assert.equal(await pageDup.locator(".photo-dup-item.is-kept").count(), 1, "恢复推荐 must restore 1 kept photo");
      await pageDup.click('.photo-dup-item.is-kept [data-action="photo-dup-toggle-keep"]');
      assert.equal(await pageDup.locator(".photo-dup-item.is-kept").count(), 0);

      // Click 整组移入回收站（2 张）-> confirm dialog with recoverable trash semantics
      await primaryBtn.click();
      await pageDup.waitForSelector("#fh-dialog-ok");
      const dlgText = await pageDup.textContent(".fh-dialog-card");
      assert.ok(dlgText.includes("整组移入回收站（2 张）"), "Confirm dialog must display exact whole-group trash count");
      assert.ok(dlgText.includes("30 天回收站") && dlgText.includes("恢复"), "Confirm dialog must clarify recoverable 30-day trash semantics");
      await maybeSaveGuardScreenshot(pageDup, "dup-confirm-390.png");
      await assertCleanMobileLayout(pageDup, "Mobile Duplicates Delete-All Confirm Modal (390px)");

      // Cancel keeps card untouched
      await pageDup.click("#fh-dialog-cancel");
      assert.equal(await pageDup.locator(".photo-dup-card").count(), 1, "Canceling confirm dialog must leave duplicate card intact");

      // Confirm -> real backend resolve -> force:false upstream -> card disappears immediately
      const beforeDelCount = ctx.mockImmich.deleteRequests.length;
      await primaryBtn.click();
      await pageDup.waitForSelector("#fh-dialog-ok");
      const resolveRespP = pageDup.waitForResponse(
        (r) => r.url().includes("/api/family/photos/duplicates/") && r.url().endsWith("/resolve") && r.request().method() === "POST"
      );
      await pageDup.click("#fh-dialog-ok");
      const resolveResp = await resolveRespP;
      assert.equal(resolveResp.status(), 200, "Real backend whole-group trash resolve must succeed with 200");
      const resolveJson = await resolveResp.json();
      assert.equal(resolveJson.trashedCount, 2);
      assert.equal(ctx.mockImmich.deleteRequests.length, beforeDelCount + 1);
      assert.equal(ctx.mockImmich.deleteRequests.at(-1).body.force, false, "Upstream Immich delete MUST use force:false (recoverable trash)");
      assert.equal(ctx.mockImmich.deleteRequests.at(-1).body.ids.length, 2);

      await pageDup.waitForFunction(() => document.querySelectorAll(".photo-dup-card").length === 0, { timeout: 5000 });
      assert.ok(
        (await pageDup.textContent(".photo-album-detail-sub")).includes("所有重复照片均已处理"),
        "Header subtitle must update cleanly once last duplicate group is cleared"
      );
      assert.equal(await pageDup.locator(".photo-state-box").count(), 1, "Empty state must appear with zero zombie cards");
      assert.deepEqual(dupErrors, [], `Unexpected JS errors in real-backend duplicates E2E: ${dupErrors.join("; ")}`);
    } finally {
      await bctxDup.close();
    }

    // (2) Multi-group 390px flow: keep-1 regression on Group 1 + 1-tap 整组全删 on Group 2 + group counter sync
    const bctxDupMulti = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await bctxDupMulti.addCookies([
      { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
    ]);
    const pageDupM = await bctxDupMulti.newPage();
    const multiErrors = [];
    pageDupM.on("pageerror", (e) => multiErrors.push(e.message));
    const postedPayloads = [];
    try {
      const grp1Id = "88888888-8888-4888-8888-888888888801";
      const grp2Id = "88888888-8888-4888-8888-888888888802";
      const thumbUrl = `/api/family/photos/assets/${ctx.mockImmich.ownerAssets[0].id}/thumbnail`;
      await pageDupM.route("**/api/family/photos/duplicates", async (route) => {
        if (route.request().method() !== "GET") return route.continue();
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            ready: true,
            totalGroups: 2,
            totalSavingsBytes: 5100000,
            groups: [
              {
                duplicateId: grp1Id,
                recommendedKeepId: "11111111-1111-4111-8111-111111111101",
                potentialSavingsBytes: 1100000,
                assets: [
                  { id: "11111111-1111-4111-8111-111111111101", thumbUrl, filename: "img_hd.jpg", width: 4000, height: 3000, fileSize: 5200000, type: "IMAGE" },
                  { id: "11111111-1111-4111-8111-111111111102", thumbUrl, filename: "img_sd.jpg", width: 1600, height: 1200, fileSize: 1100000, type: "IMAGE" },
                ],
              },
              {
                duplicateId: grp2Id,
                recommendedKeepId: "11111111-1111-4111-8111-111111111103",
                potentialSavingsBytes: 4000000,
                assets: [
                  { id: "11111111-1111-4111-8111-111111111103", thumbUrl, filename: "blur_1.jpg", width: 3000, height: 2000, fileSize: 2200000, type: "IMAGE" },
                  { id: "11111111-1111-4111-8111-111111111104", thumbUrl, filename: "blur_2.jpg", width: 3000, height: 2000, fileSize: 2100000, type: "IMAGE" },
                  { id: "11111111-1111-4111-8111-111111111105", thumbUrl, filename: "blur_3.jpg", width: 2400, height: 1600, fileSize: 1900000, type: "IMAGE" },
                ],
              },
            ],
          }),
        });
      });
      await pageDupM.route("**/api/family/photos/duplicates/*/resolve", async (route) => {
        const body = route.request().postDataJSON();
        postedPayloads.push({ url: route.request().url(), body });
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ok: true, action: body.action, trashedCount: (body.trashIds || []).length }),
        });
      });

      await pageDupM.goto(`${ctx.baseUrl}/#tab=photos&sub=explore&view=duplicates`, { waitUntil: "networkidle" });
      await pageDupM.waitForSelector(`.photo-dup-card[data-dup-id="${grp1Id}"]`);
      assert.equal(await pageDupM.locator(".photo-dup-card").count(), 2);
      assert.ok((await pageDupM.textContent(".photo-album-detail-sub")).includes("共 2 组"));

      // Group 1: normal keep-1 regression
      await pageDupM.click(`.photo-dup-card[data-dup-id="${grp1Id}"] [data-action="photo-dup-resolve-selected"]`);
      await pageDupM.waitForFunction((id) => !document.querySelector(`.photo-dup-card[data-dup-id="${id}"]`), grp1Id, { timeout: 5000 });
      assert.equal(await pageDupM.locator(".photo-dup-card").count(), 1);
      assert.ok((await pageDupM.textContent(".photo-album-detail-sub")).includes("共 1 组"), "Group count must decrement to 共 1 组");
      assert.equal(postedPayloads[0].body.action, "keep_selected");
      assert.deepEqual(postedPayloads[0].body.keepIds, ["11111111-1111-4111-8111-111111111101"]);
      assert.deepEqual(postedPayloads[0].body.trashIds, ["11111111-1111-4111-8111-111111111102"]);

      // Group 2: direct 1-tap 整组全删 (3 photos -> 0 kept)
      await pageDupM.click(`.photo-dup-card[data-dup-id="${grp2Id}"] [data-action="photo-dup-trash-all"]`);
      await pageDupM.waitForSelector("#fh-dialog-ok");
      assert.ok((await pageDupM.textContent("#fh-dialog-ok")).includes("整组移入回收站（3 张）"));
      await pageDupM.click("#fh-dialog-ok");
      await pageDupM.waitForFunction(() => document.querySelectorAll(".photo-dup-card").length === 0, { timeout: 5000 });
      assert.equal(postedPayloads[1].body.action, "trash_all");
      assert.deepEqual(postedPayloads[1].body.keepIds, []);
      assert.equal(postedPayloads[1].body.trashIds.length, 3);
      assert.ok((await pageDupM.textContent(".photo-album-detail-sub")).includes("所有重复照片均已处理"));
      assert.deepEqual(multiErrors, [], `Unexpected JS errors in multi-group duplicates E2E: ${multiErrors.join("; ")}`);
    } finally {
      await bctxDupMulti.close();
    }

    // (3) Desktop 1280x800 layout sanity check on duplicates view
    const bctxDupDesk = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await bctxDupDesk.addCookies([
      { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
    ]);
    const pageDupDesk = await bctxDupDesk.newPage();
    try {
      await pageDupDesk.goto(`${ctx.baseUrl}/#tab=photos&sub=explore&view=duplicates`, { waitUntil: "networkidle" });
      await pageDupDesk.waitForSelector(".photo-dup-card");
      await maybeSaveGuardScreenshot(pageDupDesk, "dup-desktop-1280.png");
      const overflowDesk = await pageDupDesk.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      assert.equal(overflowDesk, false, "Desktop 1280x800 duplicates view must have zero horizontal overflow");
    } finally {
      await bctxDupDesk.close();
    }

    console.log("  [PASS] [Duplicates Delete-All] 390px 0-keep uncheck, confirm dialog, 1-tap 整组全删, keep-1 regression, counter sync & 1280px layout verified");
  }

  // === Scenario 11H: Avatar 502/404 Zero-Broken-Image Fallback + Topbar Recovery + 409 Stale Cursor Auto-Recovery (390x844) ===
  {
    const urlObj = new URL(ctx.baseUrl);
    const bctxAv = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await bctxAv.route("**/a/**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: "<!doctype html><html><body><h1>Demo</h1></body></html>",
      })
    );
    let avatarMode = "502";
    let avatarFetchCount = 0;
    await bctxAv.route("**/api/avatars/**", (route) => {
      avatarFetchCount += 1;
      if (avatarMode === "502") {
        return route.fulfill({ status: 502, contentType: "text/plain", body: "Bad Gateway" });
      }
      if (avatarMode === "404") {
        return route.fulfill({ status: 404, contentType: "text/plain", body: "Not Found" });
      }
      return route.fulfill({
        status: 200,
        contentType: "image/png",
        headers: { "Cache-Control": "private, max-age=86400, stale-while-revalidate=604800", ETag: '"ciavatar01"' },
        body: TINY_PNG,
      });
    });
    await bctxAv.addCookies([
      { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
    ]);
    const pageAv = await bctxAv.newPage();
    const avErrors = [];
    pageAv.on("pageerror", (e) => avErrors.push(e.message));

    try {
      // 1. 502 on avatar -> must immediately degrade to orange circular initial span (0 broken <img>!)
      await pageAv.goto(`${ctx.baseUrl}/#tab=store`, { waitUntil: "networkidle" });
      await pageAv.waitForSelector('.user-chip span.avatar.avatar-fallback[data-avatar-fallback="1"]');
      const degraded502 = await pageAv.evaluate(() => {
        const chipImg = document.querySelector(".user-chip img.avatar-img");
        const fallback = document.querySelector('.user-chip span.avatar.avatar-fallback[data-avatar-fallback="1"]');
        const brokenImgs = Array.from(document.querySelectorAll("img.avatar-img")).filter(
          (i) => i.complete && i.naturalWidth === 0
        );
        const r = fallback ? fallback.getBoundingClientRect() : null;
        const bg = fallback ? getComputedStyle(fallback).backgroundImage : "";
        return {
          hasChipImg: Boolean(chipImg),
          fallbackText: fallback ? fallback.textContent.trim() : "",
          width: r ? r.width : 0,
          height: r ? r.height : 0,
          hasGradient: bg.includes("gradient"),
          brokenCount: brokenImgs.length,
        };
      });
      assert.equal(degraded502.hasChipImg, false, "Failed 502 avatar <img> must be replaced by initial fallback span");
      assert.ok(degraded502.fallbackText.length >= 1, "Fallback avatar must display user initial");
      assert.ok(degraded502.width >= 24 && Math.abs(degraded502.width - degraded502.height) <= 2, "Fallback avatar must stay circular");
      assert.equal(degraded502.hasGradient, true, "Fallback avatar must restore orange gradient background");
      assert.equal(degraded502.brokenCount, 0, "Zero broken avatar <img> elements allowed after 502");
      await assertCleanMobileLayout(pageAv, "Mobile 390px Avatar 502 Fallback");

      if (process.env.UI_GUARD_SCREENSHOT_DIR) {
        fs.mkdirSync(process.env.UI_GUARD_SCREENSHOT_DIR, { recursive: true });
        await pageAv.screenshot({ path: path.join(process.env.UI_GUARD_SCREENSHOT_DIR, "390-avatar-502-fallback.png") });
      }

      // 2. Server recovers to 200 -> switching tabs MUST unstick persistent topbar (never locked by lastTopbarRightHtml!)
      avatarMode = "200";
      await pageAv.click('[data-action="nav-mine"]');
      await pageAv.waitForFunction(() => {
        const img = document.querySelector(".user-chip img.avatar-img");
        return Boolean(img && img.complete && img.naturalWidth > 0);
      });
      assert.equal(await pageAv.locator('.user-chip [data-avatar-fallback="1"]').count(), 0);

      if (process.env.UI_GUARD_SCREENSHOT_DIR) {
        await pageAv.screenshot({ path: path.join(process.env.UI_GUARD_SCREENSHOT_DIR, "390-avatar-recovered.png") });
      }

      // 2b. Cached avatar survives transient 404 on reload (proving SW cache hit with 0 network requests)
      avatarMode = "404";
      await pageAv.waitForFunction(async () => Boolean((await navigator.serviceWorker.ready)?.active), null, { timeout: 8000 });
      const countBeforeCachedReload = avatarFetchCount;
      await pageAv.reload({ waitUntil: "networkidle" });
      await pageAv.waitForFunction(() => {
        const img = document.querySelector(".user-chip img.avatar-img");
        return Boolean(img && img.complete && img.naturalWidth > 0);
      }, null, { timeout: 8000 });
      assert.equal(avatarFetchCount, countBeforeCachedReload, "SW-cached versioned avatar must render on reload with 0 extra network hits");

      // 3. Fresh 404 avatar -> degrades cleanly to initial fallback AND stops retrying after retry cap (no infinite loop!)
      const bctxAv404 = await browser.newContext({ viewport: { width: 390, height: 844 } });
      await bctxAv404.route("**/a/**", (route) =>
        route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: "<!doctype html><html><body>Demo</body></html>" })
      );
      let av404Mode = "404";
      let av404FetchCount = 0;
      await bctxAv404.route("**/api/avatars/**", (route) => {
        av404FetchCount += 1;
        if (av404Mode === "404") {
          return route.fulfill({ status: 404, contentType: "text/plain", body: "Not Found" });
        }
        return route.fulfill({
          status: 200,
          contentType: "image/png",
          headers: { "Cache-Control": "private, max-age=86400, stale-while-revalidate=604800", ETag: '"ciavatar01"' },
          body: TINY_PNG,
        });
      });
      await bctxAv404.addCookies([
        { name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), domain: urlObj.hostname, path: "/" },
      ]);
      const pageAv404 = await bctxAv404.newPage();
      pageAv404.on("pageerror", (e) => avErrors.push(e.message));
      try {
        await pageAv404.goto(`${ctx.baseUrl}/#tab=store`, { waitUntil: "networkidle" });
        await pageAv404.waitForSelector('.user-chip span.avatar.avatar-fallback[data-avatar-fallback="1"]');
        // Switch tabs 6 times -> retry cap (3) must bound network requests instead of looping forever
        for (const act of ["nav-mine", "nav-store", "nav-mine", "nav-store", "nav-mine", "nav-store"]) {
          await pageAv404.click(`[data-action="${act}"]`);
          await pageAv404.waitForTimeout(120);
        }
        const countAtCap = av404FetchCount;
        await pageAv404.click('[data-action="nav-mine"]');
        await pageAv404.waitForTimeout(150);
        assert.equal(av404FetchCount, countAtCap, "Repeated tab switches on persistent 404 must stop retrying at retry cap");
        assert.equal(await pageAv404.locator(".user-chip img.avatar-img").count(), 0);

        // Dispatching 'online' once avatar recovers restores the real image immediately
        av404Mode = "200";
        await pageAv404.evaluate(() => window.dispatchEvent(new Event("online")));
        await pageAv404.waitForFunction(() => {
          const img = document.querySelector(".user-chip img.avatar-img");
          return Boolean(img && img.complete && img.naturalWidth > 0);
        });
      } finally {
        await bctxAv404.close();
      }

      // 4. Cloud Photos 409 immich_cursor_bucket_missing on Load More -> auto-recovers cleanly via ?refresh=1
      let injected409 = false;
      const timelineUrls = [];
      await pageAv.route("**/api/family/photos/timeline**", async (route) => {
        const reqUrl = route.request().url();
        timelineUrls.push(reqUrl);
        const u = new URL(reqUrl);
        if (u.searchParams.has("bucket") && !injected409) {
          injected409 = true;
          return route.fulfill({
            status: 409,
            contentType: "application/json",
            body: JSON.stringify({
              statusCode: 409,
              error: "immich_cursor_bucket_missing",
              retryable: true,
              message: "云相册目标时间分组已变更，请重试或刷新相册",
            }),
          });
        }
        return route.continue();
      });

      const refreshAfter409 = pageAv.waitForResponse(
        (r) => {
          const p = new URL(r.url()).searchParams;
          return r.url().includes("/api/family/photos/timeline") && p.get("refresh") === "1" && !p.has("bucket") && r.status() === 200;
        },
        { timeout: 8000 }
      );
      await pageAv.click('[data-action="nav-photos"]');
      await pageAv.waitForSelector(".photo-month-grid .photo-tile");
      if (!injected409) {
        const loadMoreBtn = pageAv.locator('[data-action="photos-load-more"]');
        assert.ok((await loadMoreBtn.count()) > 0, "Expected Load More button on page 1 of timeline");
        // The timeline sentinel (IntersectionObserver) may already be auto-loading the same continuation: the button is
        // then disabled ("加载中…") and is replaced by the 409 recovery reload before it ever re-enables. Check-and-click
        // atomically in the page; if a load is already in flight, that request is the one that receives the 409.
        await pageAv.evaluate(() => {
          const btn = document.querySelector('[data-action="photos-load-more"]');
          if (btn && !btn.disabled) btn.click();
        });
      }
      await refreshAfter409;
      await pageAv.waitForFunction(
        () => !document.querySelector(".photo-load-more-error") && document.querySelectorAll(".photo-tile").length > 0,
        null,
        { timeout: 8000 }
      );
      assert.equal(injected409, true, "Expected 409 immich_cursor_bucket_missing to be injected on continuation");
      assert.ok(
        timelineUrls.some((u) => {
          const p = new URL(u).searchParams;
          return p.get("refresh") === "1" && !p.has("bucket");
        }),
        `Expected automatic clean ?refresh=1 reload without stale bucket= after 409, got: ${JSON.stringify(timelineUrls)}`
      );
      await assertCleanMobileLayout(pageAv, "Mobile 390px Photos Post-409 Recovery");

      assert.deepEqual(avErrors, [], `Unexpected pageerror in Scenario 11H: ${avErrors.join("; ")}`);
      console.log("  [PASS] [Scenario 11H] 390px avatar 502/404 zero-broken-image fallback, topbar recovery on tab/online, retry cap & 409 cursor auto-recovery verified");
    } finally {
      await bctxAv.close();
    }
  }

  // === Scenario 11I: [Cache-perf] Long timeline content-visibility (no blank / scroll jump at 390px & 1280px), Set-based selection & precise SW thumbnail eviction on delete ===
  {
    const urlObj = new URL(ctx.baseUrl);
    const shotDir = process.env.TIMELINE_SCREENSHOT_DIR || path.join(os.tmpdir(), "orange-hub-timeline-shots");
    fs.mkdirSync(shotDir, { recursive: true });
    const ownerCookieValue = ctx.ownerCookie.replace("access_token=", "");

    // Part 1: 24 months of synthetic tiles (variable heights) layered over the real first timeline page.
    for (const vp of [
      { label: "mobile", width: 390, height: 844 },
      { label: "desktop", width: 1280, height: 800 },
    ]) {
      const bctxTl = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, serviceWorkers: "block" });
      await mockAvatars(bctxTl);
      await bctxTl.addCookies([{ name: "access_token", value: ownerCookieValue, domain: urlObj.hostname, path: "/" }]);
      let expandedCount = 0;
      await bctxTl.route("**/api/family/photos/timeline*", async (route) => {
        const reqUrl = new URL(route.request().url());
        const res = await route.fetch();
        const json = await res.json();
        if (reqUrl.searchParams.get("bucket") || !Array.isArray(json.items) || json.items.length === 0) {
          return route.fulfill({ response: res, json });
        }
        const items = [];
        for (let m = 0; m < 24; m++) {
          const year = 2026 - Math.floor(m / 12);
          const month = String(12 - (m % 12)).padStart(2, "0");
          const count = 4 + ((m * 7) % 23);
          for (let k = 0; k < count; k++) {
            const tpl = json.items.find((x) => x.type === "IMAGE") || json.items[0];
            const id = `44444444-4444-4444-8444-${String(m * 100 + k).padStart(12, "0")}`;
            items.push({
              ...tpl,
              id,
              type: "IMAGE",
              isFavorite: false,
              fileCreatedAt: `${year}-${month}-15T10:00:00.000Z`,
              thumbUrl: `/api/family/photos/assets/${id}/thumbnail`,
              viewUrl: String(tpl.viewUrl).split(tpl.id).join(id),
              downloadUrl: String(tpl.downloadUrl).split(tpl.id).join(id),
            });
          }
        }
        expandedCount = items.length;
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          headers: { "cache-control": "private, no-store" },
          body: JSON.stringify({ ...json, items, totalCount: items.length, hasMore: false, nextBucket: null, nextOffset: 0, truncated: false }),
        });
      });
      await bctxTl.route("**/api/family/photos/assets/44444444-*/thumbnail*", (route) =>
        route.fulfill({ status: 200, contentType: "image/png", headers: { "cache-control": "private, max-age=60" }, body: TINY_PNG })
      );
      const pageTl = await bctxTl.newPage();
      const tlErrors = [];
      pageTl.on("pageerror", (e) => tlErrors.push(e.message));
      try {
        await pageTl.goto(`${ctx.baseUrl}/#tab=photos`, { waitUntil: "networkidle" });
        await pageTl.waitForFunction(() => document.querySelectorAll(".photo-month-group").length >= 24, null, { timeout: 15000 });
        assert.ok(expandedCount > 300, `Expected a long synthetic timeline, got ${expandedCount}`);
        const style = await pageTl.evaluate(() => {
          const g = document.querySelector(".photo-month-group");
          const cs = getComputedStyle(g);
          return { cv: cs.contentVisibility, cis: cs.containIntrinsicSize || cs.containIntrinsicHeight, groups: document.querySelectorAll(".photo-month-group").length };
        });
        assert.equal(style.cv, "auto", `[${vp.label}] month groups must use content-visibility:auto`);
        assert.ok(String(style.cis).includes("400px"), `[${vp.label}] month groups must reserve contain-intrinsic-size 400px, got ${style.cis}`);
        assert.equal(style.groups, 24);

        const probe = () =>
          pageTl.evaluate(() => {
            const vh = window.innerHeight;
            const header = document.querySelector(".topbar");
            const top = header ? Math.max(0, header.getBoundingClientRect().bottom) : 0;
            const tiles = Array.from(document.querySelectorAll(".photo-tile")).filter((t) => {
              const r = t.getBoundingClientRect();
              return r.bottom > top + 1 && r.top < vh - 1 && r.width > 0 && r.height > 0;
            });
            const midY = Math.round((top + vh) / 2);
            const midEl = document.elementFromPoint(Math.round(window.innerWidth / 2), midY);
            return {
              y: window.scrollY,
              max: document.documentElement.scrollHeight - vh,
              visibleTiles: tiles.length,
              midInGallery: Boolean(midEl && midEl.closest("#photo-gallery-groups, #photo-load-more-slot, .photo-gallery")),
              hOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
            };
          });

        const shots = [];
        let maxDrift = 0;
        let minVisible = Infinity;
        for (const direction of ["down", "up"]) {
          for (let i = 0; i < 60; i++) {
            const before = await probe();
            const atEnd = direction === "down" ? before.y >= before.max - 1 : before.y <= 0;
            if (atEnd) break;
            const target = direction === "down" ? Math.min(before.max, before.y + Math.round(vp.height * 0.8)) : Math.max(0, before.y - Math.round(vp.height * 0.8));
            await pageTl.evaluate((y) => window.scrollTo(0, y), target);
            await pageTl.waitForTimeout(120);
            const settled = await probe();
            await pageTl.waitForTimeout(200);
            const later = await probe();
            maxDrift = Math.max(maxDrift, Math.abs(later.y - settled.y));
            if (later.y > 400 && later.y < later.max - 400) minVisible = Math.min(minVisible, later.visibleTiles);
            assert.ok(later.visibleTiles > 0, `[${vp.label}] blank viewport while scrolling ${direction} at y=${later.y}`);
            assert.ok(!later.hOverflow, `[${vp.label}] horizontal overflow at y=${later.y}`);
            if (direction === "down" && i === 6) {
              const out = path.join(shotDir, `timeline-${vp.label}-mid.png`);
              await pageTl.screenshot({ path: out });
              shots.push(out);
            }
          }
          if (direction === "down") {
            const out = path.join(shotDir, `timeline-${vp.label}-bottom.png`);
            await pageTl.screenshot({ path: out });
            shots.push(out);
          }
        }
        assert.ok(maxDrift <= 2, `[${vp.label}] scroll position must not jump after content-visibility rendering (drift ${maxDrift}px)`);
        assert.ok(minVisible >= 3, `[${vp.label}] mid-list viewports must stay filled with tiles (min ${minVisible})`);
        const topShot = path.join(shotDir, `timeline-${vp.label}-top.png`);
        await pageTl.screenshot({ path: topShot });
        shots.push(topShot);

        // Set-based selection: "全选本月" marks exactly that month's tiles and flips to "取消本月".
        await pageTl.click('[data-action="photo-toggle-select"]');
        const monthBtn = pageTl.locator('[data-action="photo-toggle-month"]').first();
        await monthBtn.click();
        const sel = await pageTl.evaluate(() => {
          const g = document.querySelector(".photo-month-group");
          return {
            selected: g.querySelectorAll(".photo-tile.is-selected").length,
            total: g.querySelectorAll(".photo-tile").length,
            btn: g.querySelector('[data-action="photo-toggle-month"]').textContent.trim(),
            otherSelected: document.querySelectorAll(".photo-month-group:not(:first-child) .photo-tile.is-selected").length,
          };
        });
        assert.equal(sel.selected, sel.total, `[${vp.label}] select-month must select every tile of that month`);
        assert.equal(sel.btn, "取消本月");
        assert.equal(sel.otherSelected, 0, `[${vp.label}] other months must stay unselected`);
        const selShot = path.join(shotDir, `timeline-${vp.label}-select.png`);
        await pageTl.screenshot({ path: selShot });
        shots.push(selShot);
        if (vp.label === "mobile") await assertCleanMobileLayout(pageTl, "Mobile 390px Long Timeline Select Mode");
        assert.deepEqual(tlErrors, [], `Unexpected pageerror in Scenario 11I (${vp.label}): ${tlErrors.join("; ")}`);
        console.log(`  [PASS] [Scenario 11I] ${vp.label} ${vp.width}px long timeline (24 months / ${expandedCount} tiles): content-visibility auto, no blank viewport, drift ${maxDrift}px, Set-based month selection; screenshots: ${shots.join(", ")}`);
      } finally {
        await bctxTl.close();
      }
    }

    // Part 2: real SW — deleting one photo evicts only its thumbnail, keeps mediaRev and every other cached thumbnail.
    {
      const bctxDel = await browser.newContext({ viewport: { width: 390, height: 844 } });
      await mockAvatars(bctxDel);
      await bctxDel.addCookies([{ name: "access_token", value: ownerCookieValue, domain: urlObj.hostname, path: "/" }]);
      const pageDel = await bctxDel.newPage();
      const delErrors = [];
      pageDel.on("pageerror", (e) => delErrors.push(e.message));
      const bucket = `fh-thumbs-v1-u-${ctx.owner.id}`;
      // Like real Immich, a confirmed delete moves the asset to trash, so the post-delete timeline refresh no longer returns it.
      ctx.mockImmich.setTrashOnDelete(true);
      try {
        await pageDel.goto(`${ctx.baseUrl}/#tab=photos`, { waitUntil: "networkidle" });
        await pageDel.waitForSelector(".photo-tile img");
        await pageDel.waitForFunction(() => Boolean(navigator.serviceWorker && navigator.serviceWorker.controller), null, { timeout: 10000 });
        const tiles = await pageDel.evaluate(() =>
          Array.from(document.querySelectorAll(".photo-tile"))
            .map((t) => ({ id: t.getAttribute("data-id"), src: t.querySelector("img").getAttribute("src") }))
            .filter((t) => t.id && t.src && t.src.includes("/thumbnail"))
            .slice(0, 4)
        );
        assert.ok(tiles.length >= 3, "Need at least 3 owner tiles");
        for (const t of tiles) {
          assert.equal(await pageDel.evaluate(async (u) => (await fetch(u, { credentials: "include" })).status, t.src), 200);
        }
        await pageDel.waitForTimeout(300);
        const cachedBefore = await pageDel.evaluate(async (b) => (await (await caches.open(b)).keys()).map((r) => r.url), bucket);
        for (const t of tiles) assert.ok(cachedBefore.some((u) => u.includes(`/assets/${t.id}/`)), `Thumbnail ${t.id} must be cached before delete`);
        const revBefore = (await pageDel.evaluate(async () => (await (await fetch("/api/family/me", { credentials: "include" })).json()).mediaRev));
        const victim = tiles[0];
        await pageDel.click('[data-action="photo-toggle-select"]');
        await pageDel.click(`.photo-tile[data-id="${victim.id}"]`);
        await pageDel.click('.photo-select-bar-actions [data-action="photo-batch-delete"]');
        await pageDel.waitForSelector("#fh-dialog-ok");
        const deleteResponse = pageDel.waitForResponse(
          (r) => r.url().endsWith("/api/family/photos/assets/bulk-delete") && r.request().method() === "POST",
          { timeout: 15000 }
        );
        const refreshResponse = pageDel.waitForResponse(
          (r) => r.request().method() === "GET" && /\/api\/family\/photos\/timeline\?(?:.*&)?refresh=1(?:&|$)/.test(r.url()),
          { timeout: 15000 }
        );
        await pageDel.click("#fh-dialog-ok");
        assert.equal((await deleteResponse).status(), 200, "Bulk delete must be confirmed by the server");
        await pageDel.waitForFunction((id) => !document.querySelector(`.photo-tile[data-id="${id}"]`), victim.id, { timeout: 10000 });
        // The post-delete refresh must not bring the deleted photo back (checked after it lands, not in the gap before it).
        assert.equal((await refreshResponse).status(), 200);
        await pageDel.waitForTimeout(500);
        assert.equal(
          await pageDel.evaluate((id) => Boolean(document.querySelector(`.photo-tile[data-id="${id}"]`)), victim.id),
          false,
          "Deleted photo must stay gone after the post-delete timeline refresh"
        );
        await pageDel.waitForFunction(
          async ({ b, id }) => !(await (await caches.open(b)).keys()).some((r) => r.url.includes(`/assets/${id}/`)),
          { b: bucket, id: victim.id },
          { timeout: 5000 }
        );
        const cachedAfter = await pageDel.evaluate(async (b) => (await (await caches.open(b)).keys()).map((r) => r.url), bucket);
        for (const t of tiles.slice(1)) {
          assert.ok(cachedAfter.some((u) => u.includes(`/assets/${t.id}/`)), `Unrelated thumbnail ${t.id} must survive the delete (no bucket wipe)`);
        }
        const revAfter = (await pageDel.evaluate(async () => (await (await fetch("/api/family/me", { credentials: "include" })).json()).mediaRev));
        assert.equal(revAfter, revBefore, "Confirmed delete must not rotate mediaRev");
        const db = new DatabaseSync(ctx.hubDbPath);
        try {
          const row = db.prepare("SELECT checksum_sha1 FROM deleted_checksums WHERE user_id = ? AND asset_id = ?").get(ctx.owner.id, victim.id.toLowerCase());
          assert.ok(row && /^[0-9a-f]{40}$/.test(row.checksum_sha1), "Deleted photo checksum must be tombstoned for the owner");
        } finally {
          db.close();
        }
        const delShot = path.join(shotDir, "timeline-mobile-after-delete.png");
        await pageDel.screenshot({ path: delShot });
        await assertCleanMobileLayout(pageDel, "Mobile 390px Timeline After Delete");
        assert.deepEqual(delErrors, [], `Unexpected pageerror in Scenario 11I delete: ${delErrors.join("; ")}`);
        console.log(`  [PASS] [Scenario 11I] 390px delete evicts only the deleted thumbnail from SW cache (${cachedBefore.length} -> ${cachedAfter.length}), mediaRev unchanged, checksum tombstoned; screenshot: ${delShot}`);
      } finally {
        ctx.mockImmich.setTrashOnDelete(false);
        await bctxDel.close();
      }
    }
  }

  // === Scenario 12: Universal 390px + Desktop Geometric Health, Extreme Long-Name & Cold Back State Matrix ===
  await runUniversalUiGuardrailsSuite();

  // === Scenario 13: Smart Organize Suggestion & Date Organize -> Add to Existing Album E2E ===
  {
    const s13UrlObj = new URL(ctx.baseUrl);
    const s13OwnerCookie = {
      name: "access_token",
      value: ctx.ownerCookie.replace("access_token=", ""),
      domain: s13UrlObj.hostname,
      path: "/",
    };
    const S13_THUMB_URI =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const bctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
    await mockAvatars(bctx);
    await bctx.addCookies([s13OwnerCookie]);
    const page = await bctx.newPage();
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));

    const OWN_NEAR_ID = "66666666-6666-4666-8666-666666666601";
    const OWN_RECENT_FAR_ID = "66666666-6666-4666-8666-666666666602";
    const SHARED_EDITOR_ID = "66666666-6666-4666-8666-666666666603";
    const SHARED_VIEWER_ID = "66666666-6666-4666-8666-666666666604";
    const OTHER_PRIVATE_ID = "66666666-6666-4666-8666-666666666605";

    const cluster1Key = "2023-08-06..2023-08-07";
    const cluster2Key = "2023-09-10..2023-09-11";
    const cluster3Key = "2023-10-01..2023-10-02";
    const cluster4Key = "2023-11-05..2023-11-06";
    const cluster5Key = "2023-12-01..2023-12-02";
    const c1Ids = ["77777777-7777-4777-8777-777777777701", "77777777-7777-4777-8777-777777777702"];
    const c2Ids = ["77777777-7777-4777-8777-777777777711", "77777777-7777-4777-8777-777777777712", "77777777-7777-4777-8777-777777777713"];
    const c3Ids = ["77777777-7777-4777-8777-777777777731", "77777777-7777-4777-8777-777777777732"];
    const c4Ids = ["77777777-7777-4777-8777-777777777741", "77777777-7777-4777-8777-777777777742", "77777777-7777-4777-8777-777777777743"];
    const c5Ids = ["77777777-7777-4777-8777-777777777751", "77777777-7777-4777-8777-777777777752", "77777777-7777-4777-8777-777777777753"];
    const dateIds = ["77777777-7777-4777-8777-777777777721", "77777777-7777-4777-8777-777777777722"];

    const dismissedClusters = new Set();
    const organizedIds = new Set();
    const addRequests = [];
    let nextAddMode = "ok"; // "ok" | "fail403" | "slow_ok" | "held_207" | "held_200"
    let releaseSlowAdd = null;
    let held207Arrived = null;
    let releaseHeld207 = null;
    let held200Arrived = null;
    let releaseHeld200 = null;

    const mkThumbItems = (ids, day) =>
      ids.map((id, i) => ({
        id,
        type: "IMAGE",
        fileCreatedAt: `${day}T10:0${i}:00.000Z`,
        thumbUrl: S13_THUMB_URI,
        viewUrl: S13_THUMB_URI,
        downloadUrl: S13_THUMB_URI,
        filename: `demo-${i + 1}.jpg`,
        isOwner: true,
      }));

    try {
      await page.route("**/api/family/photos/albums**", async (route) => {
        const url = route.request().url();
        const method = route.request().method();
        const addMatch = url.match(/\/api\/family\/photos\/albums\/([^/?]+)\/assets/);
        if (addMatch && method === "POST") {
          const targetId = decodeURIComponent(addMatch[1]);
          const body = JSON.parse(route.request().postData() || "{}");
          addRequests.push({ albumId: targetId, body });
          if (nextAddMode === "fail403") {
            nextAddMode = "ok";
            await route.fulfill({
              status: 403,
              contentType: "application/json",
              body: JSON.stringify({ statusCode: 403, error: "album_add_forbidden", message: "无权向该相册添加照片" }),
            });
            return;
          }
          if (nextAddMode === "held_207") {
            nextAddMode = "ok";
            if (held207Arrived) held207Arrived();
            await new Promise((resolve) => {
              releaseHeld207 = resolve;
            });
            const reqIds = body.ids || [];
            await route.fulfill({
              status: 207,
              contentType: "application/json",
              body: JSON.stringify({
                ok: false,
                partial: true,
                added: 1,
                duplicates: 0,
                failedCount: Math.max(1, reqIds.length - 1),
                failedIds: reqIds.slice(1),
                total: reqIds.length,
                message: "部分加入失败",
              }),
            });
            return;
          }
          if (nextAddMode === "held_200") {
            nextAddMode = "ok";
            if (held200Arrived) held200Arrived();
            await new Promise((resolve) => {
              releaseHeld200 = resolve;
            });
          }
          if (nextAddMode === "slow_ok") {
            nextAddMode = "ok";
            await new Promise((resolve) => {
              releaseSlowAdd = resolve;
              setTimeout(resolve, 450);
            });
          }
          for (const id of body.ids || []) organizedIds.add(id);
          if (body.dismissClusterKey) dismissedClusters.add(body.dismissClusterKey);
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              ok: true,
              partial: false,
              added: (body.ids || []).length,
              duplicates: 0,
              failedCount: 0,
              total: (body.ids || []).length,
            }),
          });
          return;
        }
        if (method === "GET" && /\/api\/family\/photos\/albums(\?|$)/.test(url)) {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              ready: true,
              albums: [
                {
                  id: OWN_RECENT_FAR_ID,
                  albumName: "日常随手拍",
                  assetCount: 40,
                  shared: false,
                  isOwned: true,
                  role: "owner",
                  canAddAssets: true,
                  startDate: "2026-01-01T00:00:00.000Z",
                  endDate: "2026-01-05T00:00:00.000Z",
                  updatedAt: "2026-10-01T12:00:00.000Z",
                  thumbUrl: null,
                },
                {
                  id: OWN_NEAR_ID,
                  albumName: "夏日海岸游记",
                  assetCount: 18,
                  shared: false,
                  isOwned: true,
                  role: "owner",
                  canAddAssets: true,
                  startDate: "2023-08-05T00:00:00.000Z",
                  endDate: "2023-08-08T00:00:00.000Z",
                  updatedAt: "2023-08-09T09:00:00.000Z",
                  thumbUrl: null,
                },
                {
                  id: SHARED_EDITOR_ID,
                  albumName: "家庭共创旅拍",
                  assetCount: 12,
                  shared: true,
                  isOwned: false,
                  role: "editor",
                  canAddAssets: true,
                  ownerName: "家庭成员A",
                  startDate: "2023-09-09T00:00:00.000Z",
                  endDate: "2023-09-12T00:00:00.000Z",
                  updatedAt: "2025-05-01T08:00:00.000Z",
                  thumbUrl: null,
                },
                {
                  id: SHARED_VIEWER_ID,
                  albumName: "只读共享相册-不应出现",
                  assetCount: 9,
                  shared: true,
                  isOwned: false,
                  role: "viewer",
                  canAddAssets: false,
                  ownerName: "家庭成员B",
                  updatedAt: "2026-10-02T12:00:00.000Z",
                  thumbUrl: null,
                },
                {
                  id: OTHER_PRIVATE_ID,
                  albumName: "他人私有相册-不应出现",
                  assetCount: 7,
                  shared: false,
                  isOwned: false,
                  role: "viewer",
                  canAddAssets: false,
                  ownerName: "家庭成员C",
                  updatedAt: "2026-10-03T12:00:00.000Z",
                  thumbUrl: null,
                },
              ],
            }),
          });
          return;
        }
        await route.continue();
      });

      await page.route("**/api/family/photos/recommendations*", async (route) => {
        if (route.request().method() === "POST") {
          const body = JSON.parse(route.request().postData() || "{}");
          if (body.type === "new_cluster" && body.clusterKey) dismissedClusters.add(body.clusterKey);
          await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, dismissed: 1 }) });
          return;
        }
        const buildCluster = (clusterKey, title, startDate, endDate, ids) => {
          if (dismissedClusters.has(clusterKey)) return null;
          const rem = ids.filter((id) => !organizedIds.has(id));
          if (!rem.length) return null;
          const items = mkThumbItems(rem, startDate);
          return { clusterKey, title, startDate, endDate, count: rem.length, assetIds: rem, previews: items.slice(0, 4), items };
        };
        const createNew = [
          buildCluster(cluster1Key, "2023-08-06 ~ 08-07 旅拍", "2023-08-06", "2023-08-07", c1Ids),
          buildCluster(cluster2Key, "2023-09-10 ~ 09-11 旅拍", "2023-09-10", "2023-09-11", c2Ids),
          buildCluster(cluster3Key, "2023-10-01 ~ 10-02 旅拍", "2023-10-01", "2023-10-02", c3Ids),
          buildCluster(cluster4Key, "2023-11-05 ~ 11-06 旅拍", "2023-11-05", "2023-11-06", c4Ids),
          buildCluster(cluster5Key, "2023-12-01 ~ 12-02 旅拍", "2023-12-01", "2023-12-02", c5Ids),
        ].filter(Boolean);
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ready: true, addToExisting: [], createNew, autoAdded: [], rules: {} }),
        });
      });

      await page.route("**/api/family/photos/search", async (route) => {
        const items = mkThumbItems(dateIds, "2023-08-06");
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ items, total: items.length }),
        });
      });

      await page.goto(`${ctx.baseUrl}/#tab=photos&sub=explore`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector(`.photo-rec-card[data-rec-cluster="${cluster1Key}"]`);
      await assertGeometricHealth(page, "390px Scenario 13 Smart Organize Cards");

      // (1) Open Existing Album Picker from recommendation card -> verify strict writable filtering & date-proximity smart sort
      await page.click(`.photo-rec-card[data-rec-cluster="${cluster1Key}"] [data-action="photo-rec-add-existing-new"]`);
      await page.waitForSelector("#photo-picker-search");
      await page.waitForSelector('[data-action="photo-picker-choose"]');
      await assertGeometricHealth(page, "390px Scenario 13 Existing Album Picker");

      const visibleAlbumIds = await page.$$eval('[data-action="photo-picker-choose"]', (els) =>
        els.map((el) => el.getAttribute("data-album-id"))
      );
      assert.deepEqual(
        visibleAlbumIds,
        [OWN_NEAR_ID, OWN_RECENT_FAR_ID, SHARED_EDITOR_ID],
        "Picker must list ONLY own U shared-editor albums, sorted by date proximity first then recent updatedAt"
      );
      assert.ok(!visibleAlbumIds.includes(SHARED_VIEWER_ID), "Viewer-only shared album must be excluded from picker");
      assert.ok(!visibleAlbumIds.includes(OTHER_PRIVATE_ID), "Other user private album must be excluded from picker");
      const firstRowText = (await page.locator('[data-action="photo-picker-choose"]').first().textContent()) || "";
      assert.ok(firstRowText.includes("夏日海岸游记") && firstRowText.includes("时间相近") && firstRowText.includes("18 项"));

      // (2) Live search retains focus & filters cleanly, then Clear restores full list
      await page.fill("#photo-picker-search", "共创");
      const filteredIds = await page.$$eval('[data-action="photo-picker-choose"]', (els) =>
        els.map((el) => el.getAttribute("data-album-id"))
      );
      assert.deepEqual(filteredIds, [SHARED_EDITOR_ID], "Search input must filter matching writable albums");
      const focusedId = await page.evaluate(() => document.activeElement && document.activeElement.id);
      assert.equal(focusedId, "photo-picker-search", "Live search must keep focus in #photo-picker-search");
      await page.click('[data-action="photo-picker-clear-search"]');
      assert.equal(await page.locator('[data-action="photo-picker-choose"]').count(), 3, "Clear search must restore all writable albums");

      // (3) Negative: 403 error on add MUST NOT dismiss or delete the recommendation card
      nextAddMode = "fail403";
      await page.click(`[data-action="photo-picker-choose"][data-album-id="${OWN_NEAR_ID}"]`);
      await page.waitForTimeout(150);
      assert.equal(
        await page.locator(`.photo-rec-card[data-rec-cluster="${cluster1Key}"]`).count(),
        1,
        "Failed add must NOT delete the recommendation card"
      );
      assert.equal(dismissedClusters.has(cluster1Key), false, "Failed add must NOT dismiss cluster");

      // (4) Duplicate-submit protection: rapid double-click on slow request sends ONLY 1 request, then collapses card & persists on refresh
      const beforeDoubleCount = addRequests.length;
      nextAddMode = "slow_ok";
      const targetBtn = page.locator(`[data-action="photo-picker-choose"][data-album-id="${OWN_NEAR_ID}"]`);
      await targetBtn.click();
      await targetBtn.click({ force: true }).catch(() => {});
      if (releaseSlowAdd) releaseSlowAdd();
      await page.waitForSelector("#photo-picker-search", { state: "detached", timeout: 5000 });
      await page.waitForFunction((ck) => !document.querySelector(`.photo-rec-card[data-rec-cluster="${ck}"]`), cluster1Key);
      assert.equal(addRequests.length - beforeDoubleCount, 1, "Double-click during in-flight add must send strictly ONE POST request");
      assert.equal(addRequests[addRequests.length - 1].body.dismissClusterKey, cluster1Key, "Full cluster add must send dismissClusterKey");

      // Refresh page -> cluster 1 stays gone ("刷新保态")
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForSelector(`.photo-rec-card[data-rec-cluster="${cluster2Key}"]`);
      assert.equal(await page.locator(`.photo-rec-card[data-rec-cluster="${cluster1Key}"]`).count(), 0, "Organized cluster must remain dismissed after reload");

      // (5) Partial selection in 「查看」 -> add 2 of 3 photos to shared editor album -> NO dismissClusterKey, 1 photo remains, then add last -> closes & dismisses!
      await page.click(`.photo-rec-card[data-rec-cluster="${cluster2Key}"] [data-action="photo-rec-preview-new"]`);
      await page.waitForSelector(".photo-select-bar.is-rec-dock");
      await assertDockGeometry(page, "390px Scenario 13 Cluster Preview 3-Col Dock", { expectedPrimaryCols: 3, expectedBatchCols: 0 });

      // Uncheck 1 of the 3 photos
      await page.locator('.photo-month-grid .photo-tile[data-source="explore"]').last().click();
      const selHeaderText = (await page.textContent(".photo-select-bar-top strong")) || "";
      assert.ok(selHeaderText.includes("已选 2 / 3"), `Expected 2/3 selected, got: ${selHeaderText}`);

      await page.click('[data-action="photo-rec-add-selected-existing-cluster"]');
      await page.waitForSelector("#photo-picker-search");
      await page.waitForSelector('[data-action="photo-picker-choose"]');
      // For cluster 2 (2023-09-10..09-11), SHARED_EDITOR_ID (2023-09-09..09-12) is date-proximate -> must rank FIRST!
      const c2Order = await page.$$eval('[data-action="photo-picker-choose"]', (els) =>
        els.map((el) => el.getAttribute("data-album-id"))
      );
      assert.equal(c2Order[0], SHARED_EDITOR_ID, "Date-proximate shared editor album must rank first for cluster 2");

      const beforePartialIdx = addRequests.length;
      await page.click(`[data-action="photo-picker-choose"][data-album-id="${SHARED_EDITOR_ID}"]`);
      await page.waitForSelector("#photo-picker-search", { state: "detached", timeout: 5000 });
      const partialReq = addRequests[beforePartialIdx];
      assert.equal(partialReq.albumId, SHARED_EDITOR_ID);
      assert.equal(partialReq.body.ids.length, 2, "Partial add must send ONLY the 2 selected IDs");
      assert.equal(partialReq.body.dismissClusterKey, undefined, "Partial add must NOT send dismissClusterKey");
      assert.equal(await page.locator('.photo-month-grid .photo-tile[data-source="explore"]').count(), 1, "Preview must keep only the 1 remaining unselected photo");

      // Now add the final remaining photo -> must send dismissClusterKey & close preview
      await page.click('[data-action="photo-rec-add-selected-existing-cluster"]');
      await page.waitForSelector("#photo-picker-search");
      await page.waitForSelector('[data-action="photo-picker-choose"]');
      await page.click(`[data-action="photo-picker-choose"][data-album-id="${SHARED_EDITOR_ID}"]`);
      await page.waitForSelector(".photo-select-bar.is-rec-dock", { state: "detached", timeout: 5000 });
      assert.equal(addRequests[addRequests.length - 1].body.dismissClusterKey, cluster2Key, "Final remaining photo add must dismiss cluster");

      // (6) Codex P1 regression A + B:
      //   (6A) Close Cluster 3 picker -> open Cluster 4 preview & select Cluster 4 (NO picker open yet!) -> release Cluster 3's 207 ->
      //        Cluster 4's photoSelectedIds MUST NOT be overwritten by Cluster 3's failed IDs!
      const held207PromiseA = new Promise((r) => { held207Arrived = r; });
      nextAddMode = "held_207";
      await page.click(`.photo-rec-card[data-rec-cluster="${cluster3Key}"] [data-action="photo-rec-add-existing-new"]`);
      await page.waitForSelector('[data-action="photo-picker-choose"]');
      await page.click(`[data-action="photo-picker-choose"][data-album-id="${OWN_NEAR_ID}"]`);
      await held207PromiseA;
      await page.click('[data-action="close-photo-album-picker"]');
      await page.waitForSelector("#photo-picker-search", { state: "detached", timeout: 5000 });
      // Enter Cluster 4 preview (with all 3 photos selected, picker NOT opened yet)
      await page.click(`.photo-rec-card[data-rec-cluster="${cluster4Key}"] [data-action="photo-rec-preview-new"]`);
      await page.waitForSelector(".photo-select-bar.is-rec-dock");
      // Release Cluster 3's 207 while Cluster 4 preview is open with no picker
      if (releaseHeld207) releaseHeld207();
      await page.waitForFunction(() => {
        const btn = document.querySelector('[data-action="photo-rec-add-selected-existing-cluster"]');
        return Boolean(btn && !btn.disabled);
      });
      const c4SelTextAfterStale207 = (await page.textContent(".photo-select-bar-top strong")) || "";
      assert.ok(
        c4SelTextAfterStale207.includes("已选 3 / 3"),
        `Stale 207 from Cluster 3 must NOT overwrite Cluster 4 preview selection (got: ${c4SelTextAfterStale207})`
      );
      await page.click('[data-action="photo-rec-add-selected-existing-cluster"]');
      await page.waitForSelector('[data-action="photo-picker-choose"]');
      const pickerTitleAfterStale207 = (await page.textContent(".modal-title")) || "";
      assert.ok(
        pickerTitleAfterStale207.includes("(3 项)"),
        `Cluster 4 picker must hold Cluster 4's 3 items (got: ${pickerTitleAfterStale207})`
      );
      assert.equal(await page.locator(".photo-picker-partial-notice").count(), 0, "Stale 207 notice must NOT leak into Cluster 4 picker");
      await page.click(`[data-action="photo-picker-choose"][data-album-id="${SHARED_EDITOR_ID}"]`);
      await page.waitForSelector(".photo-select-bar.is-rec-dock", { state: "detached", timeout: 5000 });
      const c4Req = addRequests[addRequests.length - 1];
      assert.deepEqual(c4Req.body.ids, c4Ids, "Submitting Cluster 4 MUST send strictly Cluster 4 IDs and ZERO IDs from Cluster 3!");
      assert.equal(c4Req.body.dismissClusterKey, cluster4Key);
      assert.equal(
        await page.locator(`.photo-rec-card[data-rec-cluster="${cluster3Key}"] .photo-rec-partial-hint`).count(),
        1,
        "Cluster 3 card must still record its own 207 partial-retry hint cleanly"
      );

      // (6B) Codex P1 regression (stale 200 after picker closed): submit X -> close picker -> re-select ONLY Y (leaving Z unchecked) ->
      //      stale 200 arrives -> selection MUST stay strictly [Y] (NEVER auto-select Z!) and next submit sends strictly [Y]!
      await page.click(`.photo-rec-card[data-rec-cluster="${cluster5Key}"] [data-action="photo-rec-preview-new"]`);
      await page.waitForSelector(".photo-select-bar.is-rec-dock");
      // Uncheck Y (index 1) and Z (index 2), leaving ONLY X (index 0) selected
      await page.locator('.photo-month-grid .photo-tile[data-source="explore"]').nth(1).click();
      await page.locator('.photo-month-grid .photo-tile[data-source="explore"]').nth(2).click();
      const held200Promise = new Promise((r) => { held200Arrived = r; });
      nextAddMode = "held_200";
      await page.click('[data-action="photo-rec-add-selected-existing-cluster"]');
      await page.waitForSelector('[data-action="photo-picker-choose"]');
      await page.click(`[data-action="photo-picker-choose"][data-album-id="${OWN_NEAR_ID}"]`);
      await held200Promise;
      // Close picker while X's 200 is in flight, then manually uncheck X & check ONLY Y (leaving Z unchecked!)
      await page.click('[data-action="close-photo-album-picker"]');
      await page.waitForSelector("#photo-picker-search", { state: "detached", timeout: 5000 });
      await page.locator('.photo-month-grid .photo-tile[data-source="explore"]').nth(0).click(); // uncheck X
      await page.locator('.photo-month-grid .photo-tile[data-source="explore"]').nth(1).click(); // check Y only
      // Release stale 200 for X
      if (releaseHeld200) releaseHeld200();
      await page.waitForFunction(() => {
        const tiles = document.querySelectorAll('.photo-month-grid .photo-tile[data-source="explore"]');
        const btn = document.querySelector('[data-action="photo-rec-add-selected-existing-cluster"]');
        return tiles.length === 2 && Boolean(btn && !btn.disabled);
      });
      const c5SelAfterStale200 = (await page.textContent(".photo-select-bar-top strong")) || "";
      assert.ok(
        c5SelAfterStale200.includes("已选 1 / 2"),
        `Stale 200 must NOT expand user's manual selection [Y] to include unchecked Z (got: ${c5SelAfterStale200})`
      );
      await page.click('[data-action="photo-rec-add-selected-existing-cluster"]');
      await page.waitForSelector('[data-action="photo-picker-choose"]');
      await page.click(`[data-action="photo-picker-choose"][data-album-id="${SHARED_EDITOR_ID}"]`);
      await page.waitForSelector("#photo-picker-search", { state: "detached", timeout: 5000 });
      assert.deepEqual(
        addRequests[addRequests.length - 1].body.ids,
        [c5Ids[1]],
        "Submitting after stale 200 MUST send strictly [Y] and NEVER include unchecked Z!"
      );
      await page.click('.photo-select-bar [data-action="photo-explore-back"]');

      // (7) Date organize ("按日期整理") -> filter -> 一键加入相册 -> searchable, date-proximity-sorted picker works for existing albums too
      await page.fill("#photo-date-from", "2023-08-06");
      await page.fill("#photo-date-to", "2023-08-07");
      await page.click('[data-action="photo-search-date"]');
      await page.waitForSelector('[data-action="photo-explore-all-to-album"]');
      await page.click('[data-action="photo-explore-all-to-album"]');
      await page.waitForSelector("#photo-picker-search");
      await page.waitForSelector('[data-action="photo-picker-choose"]');
      const dateOrder = await page.$$eval('[data-action="photo-picker-choose"]', (els) =>
        els.map((el) => el.getAttribute("data-album-id"))
      );
      assert.equal(dateOrder[0], OWN_NEAR_ID, "Date organize picker must also smart-sort date-proximate existing album first");
      await page.click(`[data-action="photo-picker-choose"][data-album-id="${OWN_NEAR_ID}"]`);
      await page.waitForSelector("#photo-picker-search", { state: "detached", timeout: 5000 });
      assert.deepEqual(addRequests[addRequests.length - 1].body.ids, dateIds, "Date organize must batch-add filtered photos to chosen existing album");

      assert.deepEqual(errors, [], `Unexpected JS errors in Scenario 13: ${errors.join("; ")}`);
    } finally {
      await bctx.close();
    }
    console.log("  [PASS] [Scenario 13] Smart Organize & Date Organize -> Existing Album Picker (writable filter, date-proximity sort, live search, double-click guard, failure safety, partial add & reload persistence)");
  }

  console.log("ALL Gate 4 Playwright E2E & layout tests passed!\n");
  }
} catch (err) {
  primaryErr = err;
} finally {
  releaseAllPendingRouteGates();
  const cleanupErrs = [];
  try {
    await awaitWithTimeout(browser.close(), "browser.close()", 15000);
  } catch (err) {
    cleanupErrs.push(`browser.close(): ${err?.message || err}`);
  }
  try {
    await awaitWithTimeout(ctx.stop(), "fixture-server ctx.stop()", 15000);
  } catch (err) {
    cleanupErrs.push(`ctx.stop(): ${err?.message || err}`);
  }
  if (primaryErr) {
    if (cleanupErrs.length > 0) {
      console.error(`[WARN] Teardown cleanup issues after test failure: ${cleanupErrs.join("; ")}`);
    }
    throw primaryErr;
  }
  if (cleanupErrs.length > 0) {
    throw new Error(`Teardown cleanup failed: ${cleanupErrs.join("; ")}`);
  }
}
