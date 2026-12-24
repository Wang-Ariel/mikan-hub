// 相册列表整理（390px + 1280px）：搜索、4 种排序、按年份分组、自动分类筛选、年份快筛、置顶、自定义标签增删改、刷新保态、零溢出。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server.mjs";

console.log("=== Album organizer UI (search / sort / group / filter / pin / tags) ===");

const ctx = await startFixtureServer();
const SHOT_DIR = process.env.ALBUM_UI_SCREENSHOT_DIR || process.env.UI_GUARD_SCREENSHOT_DIR || "";
let browser;

let activePage = null;
async function step(name, fn) {
  try {
    await fn();
  } catch (err) {
    if (activePage && SHOT_DIR) {
      try {
        await shot(activePage, "album-org-failure.png");
        fs.writeFileSync(path.join(SHOT_DIR, "album-org-failure.html"), await activePage.content());
      } catch {}
    }
    throw err;
  }
  console.log(`  [PASS] ${name}`);
}

async function shot(page, name) {
  if (!SHOT_DIR) return;
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOT_DIR, name), fullPage: false });
}

const OWNER_USER = { user: { id: "immich-u-1", name: "Owner User", email: "owner-photos@example.com" }, role: "owner" };
const GUEST_USER = { user: { id: "immich-u-2", name: "Restricted Guest", email: "restricted@example.com" }, role: "viewer" };
const LONG_NAME = "超长的旅行相册名称用于回归测试".repeat(6);
function album(name, extra) {
  return {
    id: randomUUID(),
    albumName: name,
    description: "",
    shared: false,
    albumUsers: [OWNER_USER],
    ...extra,
  };
}
const A = {
  qingdao: album("2024-07 青岛旅行", { assetCount: 120, startDate: "2024-07-10T00:00:00.000Z", endDate: "2024-07-15T00:00:00.000Z", updatedAt: "2025-01-01T00:00:00.000Z" }),
  kyoto: album("2025-02 京都赏樱", {
    assetCount: 80,
    description: "和家人一起看樱花",
    shared: true,
    albumUsers: [OWNER_USER, GUEST_USER],
    startDate: "2025-02-20T00:00:00.000Z",
    endDate: "2025-02-24T00:00:00.000Z",
    updatedAt: "2025-03-01T00:00:00.000Z",
  }),
  cat: album("猫咪日常", { assetCount: 300, startDate: "2023-01-01T00:00:00.000Z", endDate: "2026-11-30T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" }),
  dog: album("狗狗日常", { assetCount: 5, updatedAt: "2021-06-01T00:00:00.000Z" }),
  sea: album("海边风景", { assetCount: 12, updatedAt: "2026-08-01T00:00:00.000Z" }),
  party: album("Birthday Party 2023", { assetCount: 40, startDate: "2023-05-01T00:00:00.000Z", endDate: "2023-05-01T00:00:00.000Z", updatedAt: "2023-05-02T00:00:00.000Z" }),
  long: album(LONG_NAME, { assetCount: 7, startDate: "2022-03-01T00:00:00.000Z", endDate: "2022-03-03T00:00:00.000Z", updatedAt: "2022-03-04T00:00:00.000Z" }),
};
for (const a of Object.values(A)) ctx.mockImmich.addMockAlbum(a);
const SANYA = "三亚旅行"; // built-in fixture album (2026-12-01 ~ 12-07, 2 items)
{
  const db = new DatabaseSync(ctx.hubDbPath);
  try {
    db.prepare("INSERT OR REPLACE INTO subject_pairs (owner, kind, rev, settings) VALUES (?, ?, ?, ?)").run(
      "immich-u-1",
      "pets",
      randomUUID(),
      JSON.stringify({ albums: [A.cat.id, A.dog.id], people: [] })
    );
  } finally {
    db.close();
  }
}
const ruleRes = await fetch(`${ctx.baseUrl}/api/family/photos/albums/${A.sea.id}/smart-rule`, {
  method: "PUT",
  headers: { Cookie: ctx.ownerCookie, "Content-Type": "application/json" },
  body: JSON.stringify({ matchMode: "visual", keywords: "", autoAdd: false }),
});
assert.equal(ruleRes.status, 200, "smart rule fixture");

async function cardNames(page) {
  return page.$$eval("#photo-albums-results .photo-album-card .photo-album-name", (els) => els.map((e) => e.textContent.trim()));
}

async function waitCardCount(page, n) {
  await page.waitForFunction((count) => document.querySelectorAll("#photo-albums-results .photo-album-card").length === count, n);
}

async function assertLayoutHealthy(page, label) {
  const issues = await page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const out = [];
    if (document.documentElement.scrollWidth > vw + 1) out.push(`horizontal_overflow ${document.documentElement.scrollWidth} > ${vw}`);
    const visible = (el) => {
      for (let cur = el; cur && cur !== document.documentElement; cur = cur.parentElement) {
        const cs = getComputedStyle(cur);
        if (cur.hasAttribute("hidden") || cs.display === "none" || cs.visibility === "hidden") return false;
      }
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const inHScroll = (el) => {
      for (let cur = el.parentElement; cur && cur !== document.body; cur = cur.parentElement) {
        const cs = getComputedStyle(cur);
        if ((cs.overflowX === "auto" || cs.overflowX === "scroll") && cur.scrollWidth > cur.clientWidth + 1) return true;
      }
      return false;
    };
    for (const el of document.querySelectorAll(".album-org-bar button, .album-org-bar select, .album-org-bar input, .photo-album-card-wrap button, .modal-card button, .modal-card input")) {
      if (!visible(el)) continue;
      const r = el.getBoundingClientRect();
      if (!inHScroll(el) && (r.left < -1.5 || r.right > vw + 1.5)) out.push(`out_of_viewport ${el.className || el.tagName} [${Math.round(r.left)},${Math.round(r.right)}]`);
      const cs = getComputedStyle(el);
      if (el.tagName === "BUTTON" && cs.whiteSpace === "nowrap" && el.scrollWidth > el.clientWidth + 2) {
        const ellipsis = Array.from(el.querySelectorAll("span")).some((sp) => getComputedStyle(sp).textOverflow === "ellipsis");
        if (!ellipsis) out.push(`clipped_text ${el.className} "${el.textContent.trim().slice(0, 20)}"`);
      }
      for (const svg of el.querySelectorAll("svg")) {
        const sr = svg.getBoundingClientRect();
        if (sr.width > 0 && !inHScroll(el) && (sr.left < r.left - 1.5 || sr.right > r.right + 1.5)) out.push(`clipped_icon in ${el.className}`);
      }
    }
    for (const row of document.querySelectorAll(".album-org-row")) {
      if (!visible(row)) continue;
      const h = row.getBoundingClientRect().height;
      if (h > 42) out.push(`toolbar_row_wrapped h=${Math.round(h)}`);
    }
    for (const el of document.querySelectorAll(".album-org-search, .album-org-select, .album-org-toggle, .album-org-chip")) {
      if (!visible(el)) continue;
      const h = el.getBoundingClientRect().height;
      if (Math.abs(h - 36) > 1) out.push(`control_height_${Math.round(h)} ${el.className}`);
    }
    for (const card of document.querySelectorAll(".photo-album-card-wrap")) {
      if (!visible(card)) continue;
      const c = card.getBoundingClientRect();
      if (c.left < -1 || c.right > vw + 1) out.push("card_out_of_viewport");
      const more = card.querySelector(".photo-album-more-btn");
      const cover = card.querySelector(".photo-album-cover");
      if (more && cover) {
        const m = more.getBoundingClientRect();
        const cv = cover.getBoundingClientRect();
        if (m.left < cv.left || m.right > cv.right + 0.5 || m.top < cv.top || m.bottom > cv.bottom) out.push("more_btn_outside_cover");
      }
      const name = card.querySelector(".photo-album-name");
      if (name && name.getBoundingClientRect().right > c.right + 0.5) out.push("album_name_overflows_card");
      const tags = card.querySelector(".photo-album-tags");
      if (tags && tags.getBoundingClientRect().right > c.right + 0.5) out.push("album_tags_overflow_card");
    }
    for (const el of document.querySelectorAll("[hidden]")) {
      if (getComputedStyle(el).display !== "none") out.push(`hidden_override ${el.className}`);
    }
    return out;
  });
  assert.deepEqual(issues, [], `[${label}] layout issues:\n  - ${issues.join("\n  - ")}`);
}

async function newPage(cookie, viewport) {
  const context = await browser.newContext({ viewport, serviceWorkers: "block" });
  await context.addCookies([{ name: "access_token", value: cookie.replace("access_token=", ""), url: ctx.baseUrl }]);
  const page = await context.newPage();
  activePage = page;
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));
  return { context, page, errors };
}

try {
  browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}) });
  const { context, page, errors } = await newPage(ctx.ownerCookie, { width: 390, height: 844 });

  await step("390px: compact toolbar, chips and first album row render above the fold with zero overflow", async () => {
    await page.goto(`${ctx.baseUrl}/#tab=photos&sub=albums`, { waitUntil: "networkidle" });
    await page.waitForSelector("#photo-albums-results .photo-album-card");
    await waitCardCount(page, 8);
    assert.ok(await page.isVisible("#album-org-search"));
    assert.equal(await page.inputValue("#album-org-sort"), "latest", "default sort = latest photo time");
    const chips = await page.$$eval("#album-org-chips .album-org-chip", (els) => els.map((e) => e.textContent.trim()));
    for (const label of ["全部", "我的", "共享", "旅拍", "宠物/人物"]) assert.ok(chips.includes(label), `chip ${label} present (${chips})`);
    assert.ok(!chips.includes("置顶"), "置顶 chip hidden until something is pinned");
    const firstCard = await page.$eval("#photo-albums-results .photo-album-card", (el) => el.getBoundingClientRect().bottom);
    assert.ok(firstCard < 844, `first album row visible on first screen (bottom=${firstCard})`);
    const years = await page.$$eval("#album-org-year option", (els) => els.map((e) => e.value).filter(Boolean));
    assert.deepEqual(years, ["2026", "2025", "2024", "2023", "2022", "2021"]);
    await assertLayoutHealthy(page, "390 albums initial");
    await shot(page, "album-org-390-initial.png");
  });

  await step("4 sort modes: latest photo time (default), recently updated, name A-Z, photo count", async () => {
    assert.deepEqual((await cardNames(page)).slice(0, 4), [SANYA, "猫咪日常", "海边风景", "2025-02 京都赏樱"]);
    await page.selectOption("#album-org-sort", "updated");
    await page.waitForFunction(() => document.querySelector("#photo-albums-results .photo-album-name").textContent.trim() === "猫咪日常");
    assert.deepEqual((await cardNames(page)).slice(0, 3), ["猫咪日常", SANYA, "海边风景"]);
    await page.selectOption("#album-org-sort", "count");
    await page.waitForFunction(() => document.querySelector("#photo-albums-results .photo-album-name").textContent.trim() === "猫咪日常");
    assert.deepEqual((await cardNames(page)).slice(0, 4), ["猫咪日常", "2024-07 青岛旅行", "2025-02 京都赏樱", "Birthday Party 2023"]);
    await page.selectOption("#album-org-sort", "name");
    await page.waitForTimeout(50);
    const names = await cardNames(page);
    const expected = await page.evaluate((list) => list.slice().sort(new Intl.Collator("zh-Hans-CN", { numeric: true, sensitivity: "base" }).compare), names);
    assert.deepEqual(names, expected, "name A-Z uses locale-aware collation");
    await page.selectOption("#album-org-sort", "latest");
    await page.waitForFunction((n) => document.querySelector("#photo-albums-results .photo-album-name").textContent.trim() === n, SANYA);
  });

  await step("live search over name / description / tag with one-tap clear", async () => {
    await page.fill("#album-org-search", "京都");
    await waitCardCount(page, 1);
    assert.deepEqual(await cardNames(page), ["2025-02 京都赏樱"]);
    assert.equal(await page.isVisible("#album-org-clear-btn"), true);
    assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.id), "album-org-search", "typing keeps focus");
    await page.fill("#album-org-search", "樱花");
    await waitCardCount(page, 1);
    await page.fill("#album-org-search", "没有这本相册");
    await page.waitForSelector(".album-org-empty");
    assert.ok((await page.textContent(".album-org-empty")).includes("没有符合条件的相册"));
    await page.click("#album-org-clear-btn");
    await waitCardCount(page, 8);
    assert.equal(await page.inputValue("#album-org-search"), "");
    assert.equal(await page.isVisible("#album-org-clear-btn"), false);
  });

  await step("auto category chips: 旅拍 / 宠物/人物 / 我的 / 共享 (+ scope) and toggling back to 全部", async () => {
    await page.click('[data-action="photo-albums-chip"][data-chip="trip"]');
    await waitCardCount(page, 4);
    assert.deepEqual((await cardNames(page)).sort(), [SANYA, "2024-07 青岛旅行", "2025-02 京都赏樱", LONG_NAME].sort());
    await page.click('[data-action="photo-albums-chip"][data-chip="subject"]');
    await waitCardCount(page, 3);
    assert.deepEqual((await cardNames(page)).sort(), ["猫咪日常", "狗狗日常", "海边风景"].sort());
    await page.click('[data-action="photo-albums-chip"][data-chip="shared"]');
    await waitCardCount(page, 1);
    assert.deepEqual(await cardNames(page), ["2025-02 京都赏樱"]);
    await page.click('[data-action="photo-albums-share-scope"][data-scope="others"]');
    await page.waitForSelector(".album-org-empty");
    await page.click('[data-action="photo-albums-share-scope"][data-scope="mine"]');
    await waitCardCount(page, 1);
    await assertLayoutHealthy(page, "390 shared scope");
    await page.click('[data-action="photo-albums-chip"][data-chip="shared"]');
    await waitCardCount(page, 8);
    assert.equal(await page.isVisible(".album-org-scope"), false);
    await page.click('[data-action="photo-albums-chip"][data-chip="mine"]');
    await waitCardCount(page, 8);
    await page.click('[data-action="photo-albums-chip"][data-chip="all"]');
    await waitCardCount(page, 8);
  });

  await step("year quick filter and 按年份分组 with collapsible year sections", async () => {
    await page.selectOption("#album-org-year", "2026");
    await waitCardCount(page, 3);
    assert.deepEqual((await cardNames(page)).sort(), [SANYA, "猫咪日常", "海边风景"].sort());
    assert.ok((await page.textContent(".album-org-result-line")).includes("3"));
    await page.selectOption("#album-org-year", "");
    await waitCardCount(page, 8);
    await page.click('[data-action="photo-albums-toggle-group"]');
    await page.waitForSelector(".album-year-group");
    const heads = await page.$$eval(".album-year-head .album-year-label", (els) => els.map((e) => e.textContent.trim()));
    assert.deepEqual(heads, ["2026 年", "2025 年", "2024 年", "2023 年", "2022 年", "2021 年"]);
    await page.click('[data-action="photo-albums-toggle-year"][data-year="2026"]');
    await waitCardCount(page, 5);
    assert.equal(await page.getAttribute('[data-action="photo-albums-toggle-year"][data-year="2026"]', "aria-expanded"), "false");
    await assertLayoutHealthy(page, "390 grouped");
    await shot(page, "album-org-390-grouped.png");
    await page.click('[data-action="photo-albums-toggle-year"][data-year="2026"]');
    await waitCardCount(page, 8);
    await page.click('[data-action="photo-albums-toggle-group"]');
    await page.waitForSelector(".album-year-group", { state: "detached" });
  });

  const cardWrap = (name) => page.locator(".photo-album-card-wrap", { has: page.locator(".photo-album-name", { hasText: name }) }).first();

  await step("card corner menu: one-tap pin moves album to the front with a pin badge; outside tap only closes the menu", async () => {
    await cardWrap("狗狗日常").locator(".photo-album-more-btn").click();
    await page.waitForSelector(".photo-album-menu");
    await assertLayoutHealthy(page, "390 card menu open");
    await shot(page, "album-org-390-menu.png");
    // Outside tap closes the menu without opening any album
    await page.click(".photo-gallery-count");
    await page.waitForSelector(".photo-album-menu", { state: "detached" });
    assert.equal(await page.isVisible(".photo-album-detail-head"), false);
    await cardWrap("狗狗日常").locator(".photo-album-more-btn").click();
    await page.click('.photo-album-menu [data-action="photo-album-toggle-pin"]');
    await page.waitForFunction(() => document.querySelector("#photo-albums-results .photo-album-name").textContent.trim() === "狗狗日常");
    assert.equal(await cardWrap("狗狗日常").locator(".photo-album-pin").count(), 1);
    await page.waitForFunction(() => (document.body.textContent || "").includes("已置顶"));
    const chips = await page.$$eval("#album-org-chips .album-org-chip", (els) => els.map((e) => e.textContent.trim()));
    assert.ok(chips.includes("置顶"));
    await page.click('[data-action="photo-albums-chip"][data-chip="pinned"]');
    await waitCardCount(page, 1);
    await page.click('[data-action="photo-albums-chip"][data-chip="all"]');
    await waitCardCount(page, 8);
    // Pinned albums stay first under every sort mode
    for (const sort of ["updated", "name", "count", "latest"]) {
      await page.selectOption("#album-org-sort", sort);
      await page.waitForTimeout(30);
      assert.equal((await cardNames(page))[0], "狗狗日常", `pinned first for sort=${sort}`);
    }
  });

  await step("tag dialog: Enter adds, invalid input rejected, click removes, save shows capsules and #tag chips", async () => {
    await cardWrap("2025-02 京都赏樱").locator(".photo-album-more-btn").click();
    await page.click('.photo-album-menu [data-action="photo-album-edit-tags"]');
    await page.waitForSelector("#photo-album-tag-input");
    await page.waitForFunction(() => document.activeElement && document.activeElement.id === "photo-album-tag-input");
    await page.keyboard.type("赏花");
    await page.keyboard.press("Enter");
    await page.waitForSelector('[data-action="photo-album-tag-remove"][data-tag="赏花"]');
    await page.fill("#photo-album-tag-input", "家人");
    await page.press("#photo-album-tag-input", "Enter");
    await page.waitForSelector('[data-action="photo-album-tag-remove"][data-tag="家人"]');
    await page.fill("#photo-album-tag-input", "临时");
    await page.press("#photo-album-tag-input", "Enter");
    await page.waitForSelector('[data-action="photo-album-tag-remove"][data-tag="临时"]');
    await page.fill("#photo-album-tag-input", "<b>x</b>");
    await page.press("#photo-album-tag-input", "Enter");
    await page.waitForSelector(".album-tag-error");
    assert.equal(await page.locator('[data-action="photo-album-tag-remove"]').count(), 3);
    await page.fill("#photo-album-tag-input", "家人");
    await page.press("#photo-album-tag-input", "Enter");
    assert.ok((await page.textContent(".album-tag-error")).includes("已添加"));
    await page.fill("#photo-album-tag-input", "");
    await page.click('[data-action="photo-album-tag-remove"][data-tag="临时"]');
    await page.waitForSelector('[data-action="photo-album-tag-remove"][data-tag="临时"]', { state: "detached" });
    await assertLayoutHealthy(page, "390 tag dialog");
    const footer = await page.$$eval(".album-tag-footer .btn", (els) => els.map((e) => Math.round(e.getBoundingClientRect().width)));
    assert.ok(footer.length === 2 && Math.abs(footer[0] - footer[1]) <= 3, `equal-width footer ${footer}`);
    await shot(page, "album-org-390-tag-dialog.png");
    await page.click('[data-action="photo-album-tags-save"]');
    await page.waitForSelector("#photo-album-tag-input", { state: "detached" });
    const capsules = await cardWrap("2025-02 京都赏樱").locator(".photo-album-tag").allTextContents();
    assert.deepEqual(capsules, ["#赏花", "#家人"]);
    await page.waitForSelector('[data-action="photo-albums-tag-chip"][data-tag="赏花"]');

    // Pick an existing tag for another album from the suggestions
    await cardWrap("2024-07 青岛旅行").locator(".photo-album-more-btn").click();
    await page.click('.photo-album-menu [data-action="photo-album-edit-tags"]');
    await page.click('[data-action="photo-album-tag-pick"][data-tag="家人"]');
    await page.waitForSelector('[data-action="photo-album-tag-remove"][data-tag="家人"]');
    await page.click('[data-action="photo-album-tags-save"]');
    await page.waitForSelector("#photo-album-tag-input", { state: "detached" });

    await page.click('[data-action="photo-albums-tag-chip"][data-tag="家人"]');
    await waitCardCount(page, 2);
    assert.deepEqual((await cardNames(page)).sort(), ["2024-07 青岛旅行", "2025-02 京都赏樱"].sort());
    await page.click('[data-action="photo-albums-tag-chip"][data-tag="家人"]');
    await waitCardCount(page, 8);
    await page.fill("#album-org-search", "#赏花");
    await waitCardCount(page, 1);
    await page.click("#album-org-clear-btn");
    await waitCardCount(page, 8);
  });

  await step("manage tags: rename and delete across albums via in-app dialogs", async () => {
    await page.click('[data-action="photo-albums-manage-tags"]');
    await page.waitForSelector(".album-tag-manage-row");
    const rows = await page.$$eval(".album-tag-manage-row .album-tag-manage-name", (els) => els.map((e) => e.textContent.trim()));
    assert.deepEqual(rows, ["#家人", "#赏花"]);
    await assertLayoutHealthy(page, "390 manage tags");
    await page.click('[data-action="photo-album-tag-rename"][data-tag="家人"]');
    await page.waitForSelector("#fh-dialog-input");
    await page.fill("#fh-dialog-input", "家庭");
    await page.click("#fh-dialog-ok");
    await page.waitForSelector('[data-action="photo-album-tag-rename"][data-tag="家庭"]');
    await page.click('[data-action="photo-album-tag-delete"][data-tag="赏花"]');
    await page.waitForSelector("#fh-dialog-ok");
    await page.click("#fh-dialog-ok");
    await page.waitForSelector('[data-action="photo-album-tag-delete"][data-tag="赏花"]', { state: "detached" });
    await page.click('[data-action="close-photo-album-tags"]');
    await page.waitForSelector(".album-tag-manage-row", { state: "detached" });
    assert.deepEqual(await cardWrap("2025-02 京都赏樱").locator(".photo-album-tag").allTextContents(), ["#家庭"]);
    assert.deepEqual(await cardWrap("2024-07 青岛旅行").locator(".photo-album-tag").allTextContents(), ["#家庭"]);
    assert.equal(await page.locator('[data-action="photo-albums-tag-chip"][data-tag="赏花"]').count(), 0);
  });

  await step("filters, sort and grouping survive a reload (sessionStorage); server keeps pins and tags", async () => {
    await page.selectOption("#album-org-sort", "count");
    await page.click('[data-action="photo-albums-chip"][data-chip="trip"]');
    await page.click('[data-action="photo-albums-toggle-group"]');
    await page.waitForSelector(".album-year-group");
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForSelector(".album-year-group");
    assert.equal(await page.inputValue("#album-org-sort"), "count");
    assert.equal(await page.getAttribute('[data-action="photo-albums-chip"][data-chip="trip"]', "aria-pressed"), "true");
    assert.equal(await page.getAttribute('[data-action="photo-albums-toggle-group"]', "aria-pressed"), "true");
    await waitCardCount(page, 4);
    await page.fill("#album-org-search", "不存在的相册");
    await page.waitForSelector(".album-org-empty");
    await page.click('.album-org-empty [data-action="photo-albums-reset-filter"]');
    await waitCardCount(page, 8);
    assert.equal(await page.inputValue("#album-org-search"), "");
    await page.click('[data-action="photo-albums-toggle-group"]');
    await page.selectOption("#album-org-sort", "latest");
    await page.waitForFunction(() => document.querySelector("#photo-albums-results .photo-album-name").textContent.trim() === "狗狗日常");
    assert.deepEqual(await cardWrap("2025-02 京都赏樱").locator(".photo-album-tag").allTextContents(), ["#家庭"]);
  });

  await step("Android/hardware Back closes the menu and the tag dialog before leaving the list", async () => {
    await cardWrap("海边风景").locator(".photo-album-more-btn").click();
    await page.waitForSelector(".photo-album-menu");
    await page.evaluate(() => window.__handleAndroidBack__());
    await page.waitForSelector(".photo-album-menu", { state: "detached" });
    await cardWrap("海边风景").locator(".photo-album-more-btn").click();
    await page.click('.photo-album-menu [data-action="photo-album-edit-tags"]');
    await page.waitForSelector("#photo-album-tag-input");
    await page.evaluate(() => window.__handleAndroidBack__());
    await page.waitForSelector("#photo-album-tag-input", { state: "detached" });
    assert.ok(await page.isVisible("#album-org-search"), "still on the album list");
  });

  await step("long album names and tags stay inside cards; opening an album still works", async () => {
    await cardWrap(LONG_NAME.slice(0, 10)).locator(".photo-album-more-btn").click();
    await page.click('.photo-album-menu [data-action="photo-album-edit-tags"]');
    await page.fill("#photo-album-tag-input", "超长标签".repeat(5));
    await page.press("#photo-album-tag-input", "Enter");
    await page.fill("#photo-album-tag-input", "第二个很长的标签名称呀");
    await page.press("#photo-album-tag-input", "Enter");
    await page.fill("#photo-album-tag-input", "三");
    await page.press("#photo-album-tag-input", "Enter");
    await assertLayoutHealthy(page, "390 long tags dialog");
    await page.click('[data-action="photo-album-tags-save"]');
    await page.waitForSelector("#photo-album-tag-input", { state: "detached" });
    assert.deepEqual(await cardWrap(LONG_NAME.slice(0, 10)).locator(".photo-album-tag").allTextContents(), ["#" + "超长标签".repeat(5), "#第二个很长的标签名称呀", "+1"]);
    await page.evaluate(() => document.getElementById("album-org-chips").scrollTo({ left: 9999 }));
    await page.waitForTimeout(80);
    assert.ok(await page.$eval("#album-org-chips", (el) => el.classList.contains("fade-left")), "edge fade while scrolled");
    await assertLayoutHealthy(page, "390 long names & tags");
    await shot(page, "album-org-390-long.png");
    await cardWrap("海边风景").locator(".photo-album-card").click();
    await page.waitForSelector(".photo-album-detail-head");
    await page.click('[data-action="photo-album-back"]');
    await page.waitForSelector("#album-org-search");
  });

  await step("390×844: 宠物相册的规则由所有者直接编辑，宠物卡复用人物圆头像与选中态，无图和坏图回落爪印", async () => {
    // 仅模拟图片字节；迁移后的宠物档案、规则和代表照 URL 全部来自真实 Hub API。
    A.cat.albumThumbnailAssetId = randomUUID();
    const url = `/api/family/photos/assets/${A.cat.albumThumbnailAssetId}/thumbnail?albumId=${A.cat.id}`;
    const portrait = `<svg xmlns="http://www.w3.org/2000/svg" width="180" height="120" viewBox="0 0 180 120">
      <rect width="180" height="120" fill="#d9e6da"/><path fill="#eaa254" d="M45 57L46 9L77 31Q90 28 103 31L134 9L135 57C155 131 25 131 45 57"/>
      <path fill="#fff7ea" d="M51 81Q90 50 129 81C119 118 61 118 51 81"/>
      <circle cx="68" cy="60" r="5"/><circle cx="112" cy="60" r="5"/><path fill="#96504c" d="M83 74h14l-7 7z"/>
      <path stroke="#78452d" fill="none" stroke-width="3" d="M90 80q-7 10-14 3m14-3q7 10 14 3"/></svg>`;
    await page.route(ctx.baseUrl + url, route => route.fulfill({ contentType: "image/svg+xml", body: portrait }));
    const selectedPet = () => page.locator(".rule-pick.is-selected");
    const openRule = async () => {
      await page.click('.photo-album-detail-head [data-action="action-more-toggle"]');
      await page.click('.photo-album-detail-head [data-action="photo-open-smart-rule"]');
      const badge = page.locator(".rule-pick.is-selected .pet-rule-avatar > .photo-person-avatar-btn.is-selected + .photo-select-check.checked");
      await badge.waitFor();
      assert.ok(await badge.evaluate(el => {
        const a = el.previousElementSibling.getBoundingClientRect();
        const b = el.getBoundingClientRect();
        const m = el.closest(".modal-card").getBoundingClientRect();
        return b.left >= a.left + a.width / 2 && b.top >= a.top + a.height / 2 &&
          b.left < a.right && b.top < a.bottom && b.right > a.right && b.bottom > a.bottom &&
          b.left >= m.left && b.top >= m.top && b.right <= m.right && b.bottom <= m.bottom &&
          getComputedStyle(el.parentElement).overflow === "visible";
      }), "勾选徽标应跨在头像右下外沿，不受圆形裁切且完整位于弹窗内");
      // 所有者看到的是可编辑的统一规则：按宠物、保存按钮可用，不再是只读卡片或 409。
      assert.equal(await page.locator('.rule-type-btn[aria-checked="true"]').innerText(), "按宠物");
      assert.equal(await page.locator('[data-action="photo-save-smart-rule"]').count(), 1);
      assert.doesNotMatch(await page.innerText(".modal-card"), /已暂停|云相册设置|绑定/);
      await assertLayoutHealthy(page, "390 pet rule");
    };
    const close = () => page.click('[data-action="close-photo-smart-rule"]');
    await cardWrap(A.cat.albumName).locator(".photo-album-card").click();
    await openRule();
    assert.equal(await selectedPet().locator(".photo-person-name-btn").textContent(), A.cat.albumName, "迁移来的宠物以参考相册命名");
    assert.equal(await page.locator(".rule-pick").count(), 2, "两本旧宠物相册迁移为两只宠物");
    const photo = selectedPet().locator(".pet-rule-photo");
    assert.equal(await photo.getAttribute("src"), url);
    await photo.evaluate(img => img.decode());
    assert.deepEqual(await photo.evaluate(img => {
      const avatar = img.parentElement;
      return [avatar.offsetWidth, avatar.offsetHeight, getComputedStyle(avatar).borderRadius,
        getComputedStyle(img).objectFit, getComputedStyle(img).objectPosition];
    }), [68, 68, "999px", "cover", "50% 50%"]);
    await page.waitForSelector(".toast", { state: "detached" });
    await shot(page, "pet-rule-zh-390.png");
    await close();
    A.cat.albumThumbnailAssetId = randomUUID();
    await page.route(`**/assets/${A.cat.albumThumbnailAssetId}/thumbnail*`, route => route.fulfill({ status: 403 }));
    await openRule();
    await page.waitForSelector(".rule-pick.is-selected .pet-rule-photo[hidden]", { state: "attached" });
    assert.ok(await page.isVisible(".rule-pick.is-selected .photo-person-avatar-btn > svg"));
    await close();
    await page.click('[data-action="photo-album-back"]');
    const original = A.dog.albumName;
    A.dog.albumName = "Pet album & <test> " + "W".repeat(90);
    await page.evaluate(() => { document.documentElement.lang = "en-US"; });
    await page.click(`[data-action="photo-open-album"][data-album-id="${A.dog.id}"]`);
    await openRule();
    assert.match(await page.innerText(".modal-card .modal-title"), /Smart rules/);
    assert.ok(await page.$eval(".rule-pick.is-selected .photo-person-avatar-btn > svg", paw => {
      const p = paw.getBoundingClientRect();
      const a = paw.parentElement.getBoundingClientRect();
      return p.width > 0 && p.height > 0 && Math.abs(p.left + p.right - a.left - a.right) < 1 &&
        Math.abs(p.top + p.bottom - a.top - a.bottom) < 1;
    }), "无图时爪印应在圆形头像正中心");
    assert.ok(await page.$eval(".modal-card", el => {
      const body = el.querySelector(":scope > .modal-body");
      return el.scrollWidth <= el.clientWidth && body.scrollWidth <= body.clientWidth && el.getBoundingClientRect().bottom <= innerHeight;
    }));
    await shot(page, "pet-rule-en-390.png");
    await close();
    A.dog.albumName = original;
    delete A.cat.albumThumbnailAssetId;
  });

  assert.deepEqual(errors, [], `no page errors: ${errors.join(" | ")}`);
  await context.close();

  await step("account isolation in the UI: another account never sees these pins or tags (fresh & same-tab switch)", async () => {
    const other = await newPage(ctx.restrictedCookie, { width: 390, height: 844 });
    await other.page.goto(`${ctx.baseUrl}/#tab=photos&sub=albums`, { waitUntil: "networkidle" });
    await other.page.waitForSelector("#photo-albums-results .photo-album-card");
    const text = await other.page.textContent("#app");
    assert.ok(!text.includes("#家庭") && !text.includes("超长标签"), "no tags from another account");
    assert.equal(await other.page.locator(".photo-album-pin").count(), 0);
    assert.equal(await other.page.locator('[data-action="photo-albums-tag-chip"]').count(), 0);
    assert.notEqual(await other.page.inputValue("#album-org-sort"), "count", "filter state is per account");
    await other.context.close();

    // Same-tab A -> B switch must purge A's album organizer filter/search from sessionStorage
    const sameTab = await newPage(ctx.ownerCookie, { width: 390, height: 844 });
    await sameTab.page.goto(`${ctx.baseUrl}/#tab=photos&sub=albums`, { waitUntil: "networkidle" });
    await sameTab.page.waitForSelector("#album-org-search");
    await sameTab.page.fill("#album-org-search", "A私密搜索词");
    await sameTab.page.waitForTimeout(80);
    const storedBefore = await sameTab.page.evaluate(() => window.sessionStorage.getItem("family_hub_album_org_v1"));
    assert.ok(storedBefore && storedBefore.includes("A私密搜索词"), "precondition: A's filter saved in sessionStorage");
    const bPairs = ctx.restrictedCookie.split(";").map((s) => s.trim()).filter(Boolean).map((kv) => {
      const i = kv.indexOf("=");
      return { name: kv.slice(0, i), value: kv.slice(i + 1), url: ctx.baseUrl };
    });
    await sameTab.context.clearCookies();
    await sameTab.context.addCookies(bPairs);
    await sameTab.page.reload({ waitUntil: "networkidle" });
    await sameTab.page.waitForSelector("#photo-albums-results .photo-album-card");
    assert.equal(await sameTab.page.inputValue("#album-org-search"), "", "B's search input is clean after same-tab switch");
    const storedAfter = await sameTab.page.evaluate(() => window.sessionStorage.getItem("family_hub_album_org_v1"));
    assert.ok(!storedAfter || !storedAfter.includes("A私密搜索词"), "A's search term purged from sessionStorage after same-tab switch");
    await sameTab.context.close();
  });

  await step("390px: 仅共享一本时成员只能查看该宠物，撤销后重新打开不复用旧头像", async () => {
    A.dog.shared = true;
    A.dog.albumUsers = [OWNER_USER, GUEST_USER];
    const guest = await newPage(ctx.restrictedCookie, { width: 390, height: 844 });
    const p = guest.page;
    await p.goto(`${ctx.baseUrl}/#tab=photos&sub=albums`, { waitUntil: "networkidle" });
    await p.click(`[data-action="photo-open-album"][data-album-id="${A.dog.id}"]`);
    const open = async () => {
      await p.click('.photo-album-detail-head [data-action="action-more-toggle"]');
      assert.equal(await p.locator(".photo-album-detail-head .action-more-item").count(), 1);
      await p.click('.photo-album-detail-head [data-action="photo-open-smart-rule"]');
    };
    await open();
    await p.waitForSelector(".pet-rule");
    assert.deepEqual(await p.locator(".pet-rule .photo-person-name-btn").allTextContents(), [A.dog.albumName]);
    assert.equal(await p.locator('[data-action="photo-save-smart-rule"]').count(), 0);
    await p.click('[data-action="close-photo-smart-rule"]');
    A.dog.albumUsers = [OWNER_USER];
    A.dog.shared = false;
    await open();
    await p.waitForSelector('.modal-card [data-action="photo-open-smart-rule"]');
    assert.equal(await p.locator(".modal-card .pet-rule, .modal-card img, .modal-card input").count(), 0);
    assert.deepEqual(guest.errors, []);
    await guest.context.close();
  });

  await step("1280px desktop: single-row toolbar, multi-column grid, zero overflow", async () => {
    const desk = await newPage(ctx.ownerCookie, { width: 1280, height: 800 });
    await desk.page.goto(`${ctx.baseUrl}/#tab=photos&sub=albums`, { waitUntil: "networkidle" });
    await desk.page.waitForSelector("#photo-albums-results .photo-album-card");
    await assertLayoutHealthy(desk.page, "1280 albums");
    const cols = await desk.page.$$eval("#photo-albums-results .photo-album-card-wrap", (els) => new Set(els.slice(0, 8).map((e) => Math.round(e.getBoundingClientRect().top))).size);
    assert.ok(cols <= 2, `desktop grid lays out several cards per row (rows=${cols})`);
    await desk.page.locator(".photo-album-more-btn").first().click();
    await desk.page.waitForSelector(".photo-album-menu");
    await assertLayoutHealthy(desk.page, "1280 menu");
    await shot(desk.page, "album-org-1280.png");
    await desk.page.click(".photo-gallery-count");
    await desk.page.click(`[data-action="photo-open-album"][data-album-id="${A.cat.id}"]`);
    await desk.page.click('.photo-album-detail-head [data-action="action-more-toggle"]');
    await desk.page.click('.photo-album-detail-head [data-action="photo-open-smart-rule"]');
    const petName = desk.page.locator(".rule-pick.is-selected .photo-person-name-btn.is-static");
    const color = await petName.evaluate(el => getComputedStyle(el).color);
    await petName.hover();
    assert.equal(await petName.evaluate(el => getComputedStyle(el).color), color, "选中的宠物名悬停不变灰");
    assert.deepEqual(desk.errors, []);
    await desk.context.close();
  });

  console.log("ALL album organizer UI tests passed!\n");
} finally {
  if (browser) await browser.close();
  await ctx.stop();
}
