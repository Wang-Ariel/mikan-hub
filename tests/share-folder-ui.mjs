// 文件夹上传端到端（真实浏览器 + Caddy 等价代理 + Pingvin 模拟上游）：选择文件夹 / 拖入文件夹、
// 系统垃圾文件过滤、目录树展开收起、单文件下载、整包 ZIP 目录还原；桌面 1280 与手机 390×844 无溢出；
// 平铺分享与 Android App 壳零回归。截图写到 SHARE_FOLDER_SCREENSHOT_DIR（默认系统临时目录，不进仓库）。
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { startFixtureServer, startCaddyEquivalentProxy, readZipArchive, makeScenePng } from "./fixture-server.mjs";

const shotDir = process.env.SHARE_FOLDER_SCREENSHOT_DIR || path.join(os.tmpdir(), "mikan-share-folder-shots");
fs.mkdirSync(shotDir, { recursive: true });
const sampleRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mikan-share-folder-sample-"));
let passed = 0;
const ok = (label) => {
  passed++;
  console.log(`  [PASS] ${label}`);
};

// 真实的多级嵌套样本：中文目录、三层子目录、文本 / Markdown / 图片，外加系统垃圾文件与空目录。
const SAMPLE = {
  "旅行相册/行程安排.md": Buffer.from("# 三日行程\n\n- 第一天：海边日出\n- 第二天：古镇\n- 第三天：返程\n"),
  "旅行相册/照片/海边日出.png": makeScenePng(160, 110, [255, 196, 140], [60, 120, 170], [255, 240, 200]),
  "旅行相册/照片/古镇小巷.png": makeScenePng(160, 110, [200, 220, 240], [110, 90, 70], [250, 250, 210]),
  "旅行相册/照片/夜景/灯塔.png": makeScenePng(120, 120, [20, 30, 70], [10, 20, 40], [255, 220, 120]),
  "旅行相册/票据/2026/高铁车票.txt": Buffer.from("G1234 北京南 -> 上海虹桥 08:00"),
  "旅行相册/票据/2026/酒店确认单.txt": Buffer.from("海景房 · 两晚 · 含早"),
  "旅行相册/票据/说明.txt": Buffer.from("报销用票据，按年份归档"),
};
const JUNK = ["旅行相册/.DS_Store", "旅行相册/照片/Thumbs.db", "旅行相册/desktop.ini"];
for (const [rel, data] of Object.entries(SAMPLE)) {
  const abs = path.join(sampleRoot, ...rel.split("/"));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, data);
}
for (const rel of JUNK) fs.writeFileSync(path.join(sampleRoot, ...rel.split("/")), "junk");
fs.mkdirSync(path.join(sampleRoot, "旅行相册", "空文件夹"), { recursive: true });
const folderPath = path.join(sampleRoot, "旅行相册");
const SID = `trip-folder-${Date.now().toString(36)}`;

async function assertNoOverflow(page, label) {
  const r = await page.evaluate(() => {
    const doc = document.scrollingElement || document.documentElement;
    const bad = [];
    document.querySelectorAll(".file-row, .file-folder-row, .dropzone, .detail-primary-btn").forEach((el) => {
      const b = el.getBoundingClientRect();
      if (b.width && (b.left < -1 || b.right > window.innerWidth + 1)) bad.push(`${el.className}:${Math.round(b.left)}-${Math.round(b.right)}`);
    });
    document.querySelectorAll(".file-folder-row .file-name, .file-tree-row .file-name").forEach((el) => {
      const row = el.closest(".file-row").getBoundingClientRect();
      const b = el.getBoundingClientRect();
      if (b.right > row.right + 1) bad.push(`name-overflow:${el.textContent}`);
    });
    return { sw: doc.scrollWidth, vw: window.innerWidth, bad };
  });
  assert.ok(r.sw <= r.vw + 1, `${label}: horizontal overflow ${r.sw} > ${r.vw}`);
  assert.deepEqual(r.bad, [], `${label}: elements outside viewport/row`);
}

const ctx = await startFixtureServer();
const proxy = await startCaddyEquivalentProxy(ctx);
let browser;
try {
  browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}) });
  const token = ctx.ownerCookie.replace("access_token=", "");

  // ---------- 桌面：选择文件夹上传 ----------
  const desk = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block", acceptDownloads: true });
  await desk.addCookies([{ name: "access_token", value: token, url: proxy.url }]);
  const page = await desk.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));
  const uploadNames = [];
  page.on("request", (req) => {
    const u = new URL(req.url());
    if (req.method() === "POST" && /\/api\/shares\/[^/]+\/files$/.test(u.pathname)) uploadNames.push(u.searchParams.get("name"));
  });

  await page.goto(`${proxy.url}/#tab=store`);
  await page.click('.topbar .topbar-upload-btn[data-action="open-upload"]');
  await page.waitForSelector("#upload-dropzone");
  assert.equal(await page.locator('#upload-dropzone [data-action="pick-upload-folder"]').count(), 1, "dropzone offers 选择文件夹");
  assert.equal(await page.locator("#upload-folder-input").getAttribute("webkitdirectory"), "");
  assert.equal(await page.locator("#upload-file-input").getAttribute("webkitdirectory"), null, "plain file input unchanged");

  const chooser = page.waitForEvent("filechooser");
  await page.click('[data-action="pick-upload-folder"]');
  const fc = await chooser;
  assert.equal(fc.isMultiple(), true);
  await fc.setFiles(folderPath);
  await page.waitForSelector(".upload-folder-row");
  const folderRow = (await page.locator(".upload-folder-row").innerText()).replace(/\s+/g, " ");
  assert.match(folderRow, /旅行相册/);
  assert.match(folderRow, new RegExp(`${Object.keys(SAMPLE).length} 个文件`));
  await page.waitForFunction(() => (document.querySelector(".toast")?.textContent || "").includes("已跳过 3 个系统文件"));
  await page.screenshot({ path: path.join(shotDir, "01-desktop-upload-folder-draft.png") });
  ok("桌面：点击「选择文件夹」弹出目录选择器，草稿聚合为一行「旅行相册 · 7 个文件」，自动跳过 3 个系统文件");

  // 拖入同一个文件夹（模拟 webkitGetAsEntry 目录项，readEntries 分批返回）-> 自动改名「旅行相册 (2)」
  await page.evaluate(async (sample) => {
    const dz = document.getElementById("upload-dropzone");
    const mkFile = (rel) => new File([sample[rel] || "x"], rel.split("/").pop());
    const fileEntry = (rel) => ({ isFile: true, isDirectory: false, name: rel.split("/").pop(), fullPath: "/" + rel, file: (cb) => cb(mkFile(rel)) });
    const dirEntry = (rel, children) => {
      return {
        isFile: false,
        isDirectory: true,
        name: rel.split("/").pop(),
        fullPath: "/" + rel,
        createReader: () => {
          let pos = 0;
          return { readEntries: (cb) => { const batch = children.slice(pos, pos + 2); pos += 2; setTimeout(() => cb(batch), 0); } };
        },
      };
    };
    const tree = dirEntry("旅行相册", [
      fileEntry("旅行相册/行程安排.md"),
      fileEntry("旅行相册/.DS_Store"),
      dirEntry("旅行相册/照片", [fileEntry("旅行相册/照片/海边日出.png"), dirEntry("旅行相册/照片/夜景", [fileEntry("旅行相册/照片/夜景/灯塔.png")])]),
      dirEntry("旅行相册/空文件夹", []),
      dirEntry("旅行相册/__MACOSX", [fileEntry("旅行相册/__MACOSX/._x")]),
    ]);
    const dt = { items: [{ kind: "file", webkitGetAsEntry: () => tree }], files: [] };
    const ev = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "dataTransfer", { value: dt });
    dz.dispatchEvent(ev);
  }, Object.fromEntries(Object.entries(SAMPLE).map(([k, v]) => [k, v.toString("latin1")])));
  await page.waitForFunction(() => document.querySelectorAll(".upload-folder-row").length === 2);
  const rows = await page.locator(".upload-folder-row .file-name").allInnerTexts();
  assert.deepEqual(rows, ["旅行相册", "旅行相册 (2)"]);
  assert.match(await page.locator(".upload-folder-row").nth(1).innerText(), /3 个文件/);
  ok("拖拽文件夹：递归遍历嵌套目录（readEntries 分批读取），跳过 .DS_Store / __MACOSX / 空目录，同名文件夹改名「旅行相册 (2)」");

  await page.click('.upload-folder-row:nth-of-type(2) [data-action="remove-upload-folder"]');
  await page.waitForFunction(() => document.querySelectorAll(".upload-folder-row").length === 1);
  ok("草稿中整组移除文件夹");

  await page.click('[data-action="pick-upload-vis"][data-vis="family"]');
  await page.click('[data-action="toggle-upload-more"]');
  await page.fill("#up-id", SID);
  await page.click('[data-action="submit-upload"]');
  await page.waitForSelector('[data-action="finish-upload"]', { timeout: 20000 });
  assert.deepEqual(uploadNames.slice().sort(), Object.keys(SAMPLE).sort(), "each file is sent with its relative path");
  await page.click('[data-action="finish-upload"]');
  await page.waitForSelector(`.card-title[data-id="${SID}"]`);
  assert.equal((await page.locator(`.card-title[data-id="${SID}"]`).innerText()).trim(), "旅行相册", "untitled single-folder share is named after the folder");
  ok("提交：7 个文件以相对路径上传（3 路并发），未填名称时分享自动命名为文件夹名");

  // ---------- 桌面：详情目录树 ----------
  await page.click(`.card-title[data-id="${SID}"]`);
  await page.waitForSelector(".file-folder-row");
  const topNames = await page.locator(".file-folder-row .file-name").allInnerTexts();
  assert.deepEqual(topNames, ["旅行相册", "票据", "照片"], "top level open, children folders collapsed");
  assert.equal(await page.locator('.file-folder-row[data-folder="旅行相册"]').getAttribute("aria-expanded"), "true");
  assert.equal(await page.locator('.file-folder-row[data-folder="旅行相册/照片"]').getAttribute("aria-expanded"), "false");
  assert.match(await page.locator(".detail-primary-meta").innerText(), /文件夹「旅行相册」 · 7 个文件 .*ZIP 保留目录/);
  await page.screenshot({ path: path.join(shotDir, "02-desktop-detail-tree.png") });
  await page.click('.file-folder-row[data-folder="旅行相册/照片"]');
  await page.click('.file-folder-row[data-folder="旅行相册/照片/夜景"]');
  await page.click('.file-folder-row[data-folder="旅行相册/票据"]');
  await page.click('.file-folder-row[data-folder="旅行相册/票据/2026"]');
  await page.waitForSelector('.file-tree-row .file-name[title="旅行相册/照片/夜景/灯塔.png"]');
  await assertNoOverflow(page, "desktop detail");
  await page.screenshot({ path: path.join(shotDir, "03-desktop-detail-expanded.png") });
  const depthOf = (title) => page.locator(`.file-tree-row:has(.file-name[title="${title}"])`).evaluate((el) => getComputedStyle(el).paddingLeft);
  assert.ok(parseFloat(await depthOf("旅行相册/照片/夜景/灯塔.png")) > parseFloat(await depthOf("旅行相册/行程安排.md")), "deeper files are indented further");
  await page.click('.file-folder-row[data-folder="旅行相册/照片/夜景"]');
  await page.waitForFunction(() => !document.querySelector('.file-name[title="旅行相册/照片/夜景/灯塔.png"]'));
  ok("详情：可折叠目录树（顶层默认展开、子目录收起、逐级展开/收起、层级缩进），主按钮为整包 ZIP");

  // 单文件下载：叶子文件名、字节一致
  const dl1 = page.waitForEvent("download");
  await page.locator('.file-tree-row:has(.file-name[title="旅行相册/票据/2026/高铁车票.txt"]) a[download]').click();
  const d1 = await dl1;
  assert.equal(d1.suggestedFilename(), "高铁车票.txt");
  assert.ok(fs.readFileSync(await d1.path()).equals(SAMPLE["旅行相册/票据/2026/高铁车票.txt"]));
  // 整包 ZIP：目录层级 100% 还原
  const dl2 = page.waitForEvent("download");
  await page.click(".detail-primary-btn");
  const d2 = await dl2;
  const zipEntries = readZipArchive(fs.readFileSync(await d2.path()));
  assert.deepEqual(zipEntries.map((e) => e.name).sort(), Object.keys(SAMPLE).sort());
  for (const e of zipEntries) assert.ok(e.data.equals(SAMPLE[e.name]), `zip bytes ${e.name}`);
  const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), "mikan-share-folder-unzip-"));
  for (const e of zipEntries) {
    const out = path.join(extractDir, ...e.name.split("/"));
    assert.ok(out.startsWith(extractDir + path.sep));
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, e.data);
  }
  for (const rel of Object.keys(SAMPLE)) {
    assert.ok(fs.readFileSync(path.join(extractDir, ...rel.split("/"))).equals(fs.readFileSync(path.join(sampleRoot, ...rel.split("/")))), `extracted ${rel}`);
  }
  fs.rmSync(extractDir, { recursive: true, force: true });
  ok("下载：单文件取叶子名且字节一致；整包 ZIP 解压后目录层级与原始文件夹 100% 一致（不含系统垃圾文件）");

  // 平铺分享零回归：没有目录行
  await page.goto(`${proxy.url}/s/sample-pack`);
  await page.waitForSelector(".file-list .file-row");
  assert.equal(await page.locator(".file-folder-row, .file-tree-row").count(), 0, "flat share keeps the classic list");
  ok("平铺分享：独立页仍为原文件列表，无目录行");

  // ---------- 手机 390×844：独立页 + 首页卡片 ----------
  const mob = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, serviceWorkers: "block" });
  await mob.addCookies([{ name: "access_token", value: token, url: proxy.url }]);
  const m = await mob.newPage();
  m.setDefaultTimeout(8000);
  m.on("pageerror", (err) => errors.push(err.message));
  await m.goto(`${proxy.url}/s/${SID}`);
  await m.waitForSelector(".file-folder-row");
  await assertNoOverflow(m, "mobile share page collapsed");
  await m.screenshot({ path: path.join(shotDir, "04-mobile-share-page-tree.png"), fullPage: true });
  await m.click('.file-folder-row[data-folder="旅行相册/照片"]');
  await m.click('.file-folder-row[data-folder="旅行相册/照片/夜景"]');
  await m.click('.file-folder-row[data-folder="旅行相册/票据"]');
  await m.click('.file-folder-row[data-folder="旅行相册/票据/2026"]');
  await m.waitForSelector('.file-name[title="旅行相册/票据/2026/酒店确认单.txt"]');
  await assertNoOverflow(m, "mobile share page expanded");
  const btnH = await m.locator('.file-tree-row:has(.file-name[title="旅行相册/照片/夜景/灯塔.png"]) .btn').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height));
  assert.ok(btnH.every((h) => h >= 34), `row buttons keep the 36px tier: ${btnH}`);
  // Deepest rows must still leave room for a readable name and a single-line size.
  const deep = await m.locator(".file-tree-row").evaluateAll((els) =>
    els.map((el) => ({
      name: el.lastElementChild.getBoundingClientRect().left - el.querySelector(".file-name").getBoundingClientRect().left,
      sizeH: el.querySelector(".file-size").getBoundingClientRect().height,
    }))
  );
  assert.ok(deep.length >= 7 && deep.every((d) => d.name >= 64 && d.sizeH <= 20), `deep tree rows stay readable: ${JSON.stringify(deep)}`);
  const folderH = await m.locator(".file-folder-row").first().evaluate((e) => e.getBoundingClientRect().height);
  assert.ok(folderH >= 44, `folder rows are comfortable touch targets (${folderH})`);
  await m.locator('.file-folder-row[data-folder="旅行相册/照片/夜景"]').scrollIntoViewIfNeeded();
  await m.screenshot({ path: path.join(shotDir, "05-mobile-share-page-expanded.png"), fullPage: true });
  ok("手机 390×844：独立页目录树展开四级后零横向溢出，文件名省略不撑破行，按钮 36px 档、目录行触控高度充足");

  await m.goto(`${proxy.url}/#tab=store`);
  await m.waitForSelector(`.card-title[data-id="${SID}"]`);
  await m.click(`.card-title[data-id="${SID}"]`);
  await m.waitForSelector('.modal-card[data-modal-id="detail"] .file-folder-row');
  await m.click('.modal-card[data-modal-id="detail"] .file-folder-row[data-folder="旅行相册/照片"]');
  await m.waitForSelector('.modal-card[data-modal-id="detail"] .file-name[title="旅行相册/照片/海边日出.png"]');
  await assertNoOverflow(m, "mobile detail modal");
  await m.screenshot({ path: path.join(shotDir, "06-mobile-detail-modal-tree.png") });
  ok("手机：首页卡片打开详情弹窗，目录树可展开且无溢出");

  // 手机网页上传弹窗（非 App 壳）：拖入文件夹的提示文案在 390px 下不换行溢出
  await m.goto(`${proxy.url}/#tab=store`);
  await m.click('.topbar .topbar-upload-btn[data-action="open-upload"]');
  await m.waitForSelector("#upload-dropzone");
  await assertNoOverflow(m, "mobile upload modal");
  await m.screenshot({ path: path.join(shotDir, "07-mobile-upload-modal.png") });
  ok("手机网页上传弹窗：「也可拖入文件夹，或选择文件夹」一行提示，无溢出");

  // ---------- Android App 壳：不提供目录选择（WebView 文件选择器不支持），原有上传不受影响 ----------
  const andr = await browser.newContext({ viewport: { width: 390, height: 844 }, userAgent: "Mozilla/5.0 (Linux; Android 14) MikanHubAndroid/0.1.4", serviceWorkers: "block" });
  await andr.addCookies([{ name: "access_token", value: token, url: proxy.url }]);
  const a = await andr.newPage();
  a.on("pageerror", (err) => errors.push(err.message));
  await a.goto(`${proxy.url}/#tab=store`);
  await a.click('.topbar .topbar-upload-btn[data-action="open-upload"]');
  await a.waitForSelector("#upload-dropzone");
  assert.equal(await a.locator('[data-action="pick-upload-folder"], #upload-folder-input').count(), 0);
  await a.setInputFiles("#upload-file-input", { name: "清单.txt", mimeType: "text/plain", buffer: Buffer.from("a") });
  await a.waitForSelector('[data-action="remove-upload-file"]');
  assert.equal(await a.locator(".upload-folder-row").count(), 0);
  await a.goto(`${proxy.url}/s/${SID}`);
  await a.waitForSelector(".file-folder-row");
  ok("Android App 壳：隐藏「选择文件夹」，单文件上传不变，且可正常浏览文件夹分享目录树");

  assert.deepEqual(errors, [], `page errors: ${errors.join(" | ")}`);
  console.log(`  screenshots: ${shotDir}`);
} finally {
  if (browser) await browser.close();
  await proxy.close();
  await ctx.stop();
  fs.rmSync(sampleRoot, { recursive: true, force: true });
}

console.log(`share-folder-ui: ${passed} passed`);
