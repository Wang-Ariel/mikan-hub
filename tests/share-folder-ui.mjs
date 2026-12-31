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

  // ---------- 复审 P1 回归（桌面） ----------
  // Fake webkitGetAsEntry trees: { dir: true, path, children, delay, failRead } / { path, fail }.
  const dropTree = (pg, spec) =>
    pg.evaluate((roots) => {
      const mkFile = (p) => new File([`content of ${p}`], p.split("/").pop());
      const build = (n) =>
        n.dir
          ? {
              isFile: false,
              isDirectory: true,
              name: n.path.split("/").pop(),
              fullPath: "/" + n.path,
              createReader: () => {
                let pos = 0;
                const kids = n.children.map(build);
                return {
                  readEntries: (okCb, failCb) => {
                    if (n.failRead && pos > 0) return setTimeout(() => failCb(new Error("SecurityError")), n.delay || 0);
                    const batch = kids.slice(pos, pos + 2);
                    pos += 2;
                    setTimeout(() => okCb(batch), n.delay || 0);
                  },
                };
              },
            }
          : {
              isFile: true,
              isDirectory: false,
              name: n.path.split("/").pop(),
              fullPath: "/" + n.path,
              file: (okCb, failCb) => (n.fail ? failCb(new Error("NotReadableError")) : okCb(mkFile(n.path))),
            };
      const built = roots.map(build);
      const dt = { items: built.map((r) => ({ kind: "file", webkitGetAsEntry: () => r })), files: [] };
      const ev = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(ev, "dataTransfer", { value: dt });
      document.getElementById("upload-dropzone").dispatchEvent(ev);
    }, spec);
  const folderRowNames = () => page.locator(".upload-folder-row .file-name").allInnerTexts();
  const openUpload = async () => {
    // Full reload so a previous draft (and its leave-draft prompt) never carries over.
    await page.goto("about:blank");
    await page.goto(`${proxy.url}/#tab=store`);
    await page.click('.topbar .topbar-upload-btn[data-action="open-upload"]');
    await page.waitForSelector("#upload-dropzone");
  };

  // P1-5：同一次拖入两个不同位置、同名的根目录 -> 两行，不合并
  await openUpload();
  await dropTree(page, [
    { dir: true, path: "资料", children: [{ path: "资料/甲.txt" }, { dir: true, path: "资料/子", children: [{ path: "资料/子/乙.txt" }] }] },
    { dir: true, path: "资料", children: [{ path: "资料/甲.txt" }] },
  ]);
  await page.waitForFunction(() => document.querySelectorAll(".upload-folder-row").length === 2);
  assert.deepEqual(await folderRowNames(), ["资料", "资料 (2)"]);
  assert.match(await page.locator(".upload-folder-row").nth(0).innerText(), /2 个文件/);
  assert.match(await page.locator(".upload-folder-row").nth(1).innerText(), /1 个文件/);
  ok("P1-5（E2E）：同一次拖入两个同名根目录分别成行「资料」「资料 (2)」，不再静默合并");

  // P1-1：读取失败 -> 明确提示并需确认，取消则一个都不加
  const brokenSpec = [
    {
      dir: true,
      path: "相机导出",
      children: [{ path: "相机导出/a.jpg" }, { path: "相机导出/b.jpg", fail: true }, { dir: true, path: "相机导出/受限", failRead: true, children: [{ path: "相机导出/受限/c.jpg" }, { path: "相机导出/受限/d.jpg" }, { path: "相机导出/受限/e.jpg" }] }],
    },
  ];
  await dropTree(page, brokenSpec);
  await page.waitForSelector('.modal-card[data-modal-id="confirm"]');
  const dlgText = await page.locator('.modal-card[data-modal-id="confirm"]').innerText();
  assert.match(dlgText, /部分文件读取失败/);
  assert.match(dlgText, /有 2 项无法读取/);
  assert.match(dlgText, /其余 3 个文件/);
  await page.screenshot({ path: path.join(shotDir, "08-desktop-partial-read-confirm.png") });
  await page.click('.modal-card[data-modal-id="confirm"] [data-action="confirm-dialog-cancel"]');
  await page.waitForSelector('.modal-card[data-modal-id="confirm"]', { state: "detached" });
  assert.deepEqual(await folderRowNames(), ["资料", "资料 (2)"], "cancel adds nothing");
  await dropTree(page, brokenSpec);
  await page.waitForSelector('.modal-card[data-modal-id="confirm"]');
  await page.click('.modal-card[data-modal-id="confirm"] [data-action="confirm-dialog-ok"]');
  await page.waitForFunction(() => document.querySelectorAll(".upload-folder-row").length === 3);
  assert.match(await page.locator(".upload-folder-row").nth(2).innerText(), /相机导出[\s\S]*3 个文件/);
  await dropTree(page, [{ dir: true, path: "全坏", children: [{ path: "全坏/x.txt", fail: true }] }]);
  await page.waitForFunction(() => (document.querySelector(".toast")?.textContent || "").includes("未添加任何文件"));
  assert.equal(await page.locator(".upload-folder-row").count(), 3);
  ok("P1-1（E2E）：读取失败的文件 / 目录弹窗列明数量，取消则零入队，确认才只加可读文件；全部失败时明确报错不入队");

  // P1-2：扫描中禁用提交并显示状态；关闭草稿后旧扫描结果不得混入新草稿
  const slowSpec = [{ dir: true, path: "慢速文件夹", delay: 700, children: Array.from({ length: 6 }, (_, i) => ({ path: `慢速文件夹/f${i}.txt` })) }];
  await dropTree(page, slowSpec);
  await page.waitForFunction(() => (document.getElementById("upload-dropzone")?.textContent || "").includes("正在读取文件夹"));
  assert.equal(await page.locator('[data-action="submit-upload"]').isDisabled(), true, "submit is disabled while scanning");
  assert.match(await page.locator('[data-action="submit-upload"]').innerText(), /读取中/);
  await page.screenshot({ path: path.join(shotDir, "09-desktop-scanning-submit-disabled.png") });
  await page.evaluate(() => document.querySelector('[data-action="submit-upload"]').removeAttribute("disabled"));
  await page.click('[data-action="submit-upload"]');
  await page.waitForFunction(() => (document.querySelector(".toast")?.textContent || "").includes("正在读取文件夹，请稍候"));
  await page.click('[data-action="close-upload"]');
  await page.waitForSelector('.modal-card[data-modal-id="confirm"]');
  await page.click('.modal-card[data-modal-id="confirm"] [data-action="confirm-dialog-ok"]');
  await page.waitForSelector("#upload-dropzone", { state: "detached" });
  await page.click('.topbar .topbar-upload-btn[data-action="open-upload"]');
  await page.waitForSelector("#upload-dropzone");
  await page.waitForTimeout(4500);
  assert.equal(await page.locator(".upload-folder-row, [data-action=\"remove-upload-file\"]").count(), 0, "stale scan must not leak into the new draft");
  assert.equal(await page.locator('[data-action="submit-upload"]').isDisabled(), true);
  assert.doesNotMatch(await page.locator("#upload-dropzone").innerText(), /正在读取/);
  ok("P1-2（E2E）：扫描中提交按钮禁用并显示「正在读取文件夹…」（强行点击也被拦截）；关闭草稿后旧扫描结果被丢弃，不会混入新草稿");

  // P1-3：ZIP 异步生成 -> 「打包准备中…」禁用按钮 -> 自动轮询变为可下载
  ctx.mockPingvin.setZipDelay(8000);
  const SID_WAIT = `zip-wait-${Date.now().toString(36)}`;
  const chooser2 = page.waitForEvent("filechooser");
  await page.click('[data-action="pick-upload-folder"]');
  await (await chooser2).setFiles(folderPath);
  await page.waitForSelector(".upload-folder-row");
  await page.click('[data-action="toggle-upload-more"]');
  await page.fill("#up-id", SID_WAIT);
  await page.click('[data-action="submit-upload"]');
  await page.waitForSelector('[data-action="finish-upload"]', { timeout: 20000 });
  await page.click('[data-action="finish-upload"]');
  await page.waitForSelector(`.card-title[data-id="${SID_WAIT}"]`);
  await page.click(`.card-title[data-id="${SID_WAIT}"]`);
  await page.waitForSelector("button.detail-primary-btn[disabled]");
  assert.match(await page.locator("button.detail-primary-btn").innerText(), /打包准备中/);
  assert.equal(await page.locator(`a.detail-primary-btn[href$="/files/zip"]`).count(), 0, "no ZIP link before isZipReady");
  await page.screenshot({ path: path.join(shotDir, "10-desktop-zip-preparing.png") });
  await page.waitForSelector(`a.detail-primary-btn[href$="/files/zip"]`, { timeout: 25000 });
  const dlWait = page.waitForEvent("download");
  await page.click(".detail-primary-btn");
  const waitedZip = readZipArchive(fs.readFileSync(await (await dlWait).path()));
  assert.deepEqual(waitedZip.map((e) => e.name).sort(), Object.keys(SAMPLE).sort());
  ctx.mockPingvin.setZipDelay(0);
  ok("P1-3（E2E）：ZIP 未就绪时主按钮为禁用的「打包准备中…」，轮询到 isZipReady 后自动变为「打包下载」并下载到完整目录");

  // P1-3：始终不就绪 -> 超时提示「重新检查」；就绪后重试恢复下载
  ctx.mockPingvin.setZipDelay(null);
  const SID_STUCK = `zip-stuck-${Date.now().toString(36)}`;
  {
    const attemptId = `u_${crypto.randomBytes(12).toString("hex")}`;
    const H = { Cookie: ctx.ownerCookie };
    const d = await fetch(`${proxy.url}/api/family/shares/${SID_STUCK}/draft`, {
      method: "POST",
      headers: { ...H, "Content-Type": "application/json", "X-Upload-Attempt-Id": attemptId },
      body: JSON.stringify({ attemptId, expiration: "never", recipients: [], security: {} }),
    });
    assert.equal(d.status, 201);
    for (const n of ["卡住/一.txt", "卡住/二.txt"]) {
      const q = new URLSearchParams({ name: n, chunkIndex: "0", totalChunks: "1" });
      assert.equal((await fetch(`${proxy.url}/api/shares/${SID_STUCK}/files?${q}`, { method: "POST", headers: { ...H, "Content-Type": "application/octet-stream" }, body: Buffer.from(n) })).status, 201);
    }
    assert.ok((await fetch(`${proxy.url}/api/shares/${SID_STUCK}/complete`, { method: "POST", headers: H })).ok);
    assert.equal((await fetch(`${proxy.url}/api/family/shares/${SID_STUCK}/settings`, { method: "PUT", headers: { ...H, "Content-Type": "application/json" }, body: JSON.stringify({ visibility: "private", attemptId }) })).status, 200);
  }
  ctx.mockPingvin.setZipDelay(0);
  const clockCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
  await clockCtx.addCookies([{ name: "access_token", value: token, url: proxy.url }]);
  const cp = await clockCtx.newPage();
  cp.on("pageerror", (err) => errors.push(err.message));
  await cp.clock.install();
  await cp.goto(`${proxy.url}/s/${SID_STUCK}`);
  await cp.waitForSelector("button.detail-primary-btn[disabled]");
  await cp.clock.fastForward(95000);
  await cp.clock.runFor(2000);
  await cp.waitForSelector('[data-action="retry-zip-ready"]', { timeout: 15000 });
  assert.match(await cp.locator(".zip-wait-meta").innerText(), /打包超时/);
  await cp.screenshot({ path: path.join(shotDir, "11-desktop-zip-timeout.png") });
  {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(ctx.pingvinDbPath);
    try {
      db.prepare("UPDATE Share SET isZipReady = 1 WHERE id = ?").run(SID_STUCK);
    } finally {
      db.close();
    }
  }
  await cp.click('[data-action="retry-zip-ready"]');
  await cp.waitForSelector("button.detail-primary-btn[disabled]");
  await cp.clock.runFor(3000);
  await cp.waitForSelector(`a.detail-primary-btn[href$="/files/zip"]`, { timeout: 15000 });
  await clockCtx.close();
  ok("P1-3（E2E）：ZIP 一直未就绪时 90 秒后显示「打包超时」与「重新检查」，重试后轮询到就绪即恢复「打包下载」");

  // ---------- 二轮复审回归（桌面） ----------
  // P1-B：扫描进行中 / 部分读取确认框未关闭时，新的拖入与选目录被拦截，不覆盖上一批的确认回调
  await openUpload();
  await dropTree(page, [{ dir: true, path: "第一批", delay: 500, children: Array.from({ length: 4 }, (_, i) => ({ path: `第一批/a${i}.txt` })) }]);
  await page.waitForFunction(() => (document.getElementById("upload-dropzone")?.textContent || "").includes("正在读取文件夹"));
  await dropTree(page, [{ dir: true, path: "第二批", children: [{ path: "第二批/b.txt" }] }]);
  await page.waitForFunction(() => (document.querySelector(".toast")?.textContent || "").includes("正在读取或确认上一批文件夹，请稍候"));
  await page.waitForFunction(() => document.querySelectorAll(".upload-folder-row").length === 1, null, { timeout: 15000 });
  assert.deepEqual(await folderRowNames(), ["第一批"], "the blocked second drop is not merged in");
  await dropTree(page, [
    { dir: true, path: "第三批", children: [{ path: "第三批/ok.txt" }, { path: "第三批/坏.txt", fail: true }] },
  ]);
  await page.waitForSelector('.modal-card[data-modal-id="confirm"]');
  await dropTree(page, [{ dir: true, path: "第四批", children: [{ path: "第四批/c.txt" }, { path: "第四批/坏.txt", fail: true }] }]);
  await page.waitForFunction(() => (document.querySelector(".toast")?.textContent || "").includes("正在读取或确认上一批文件夹"));
  assert.match(await page.locator('.modal-card[data-modal-id="confirm"]').innerText(), /第三批\/坏\.txt/, "the open dialog still belongs to the first batch");
  const pickBlocked = await page.locator('[data-action="pick-upload-folder"]').count();
  if (pickBlocked) {
    await page.evaluate(() => document.querySelector('[data-action="pick-upload-folder"]').click());
    await page.waitForFunction(() => (document.querySelector(".toast")?.textContent || "").includes("正在读取或确认上一批文件夹"));
  }
  await page.click('.modal-card[data-modal-id="confirm"] [data-action="confirm-dialog-ok"]');
  await page.waitForFunction(() => document.querySelectorAll(".upload-folder-row").length === 2);
  assert.deepEqual(await folderRowNames(), ["第一批", "第三批"]);
  ok("P1-B（E2E）：读取中或部分失败确认框打开时，新的拖入 / 选目录被拦截并提示「正在读取或确认上一批文件夹，请稍候」，确认框回调不被覆盖");

  // P1-A：混拖（文件夹 + 无 entry 的条目）——无 entry 时回退 getAsFile，二者皆空计入失败确认
  await openUpload();
  await page.evaluate(() => {
    const kids = [{ isFile: true, isDirectory: false, name: "a.txt", fullPath: "/混拖/a.txt", file: (ok) => ok(new File(["a"], "a.txt")) }];
    const dir = { isFile: false, isDirectory: true, name: "混拖", fullPath: "/混拖", createReader: () => { let p = 0; return { readEntries: (ok) => { const b = kids.slice(p, p + 5); p += 5; setTimeout(() => ok(b), 0); } }; } };
    const items = [
      { kind: "file", webkitGetAsEntry: () => dir },
      { kind: "file", type: "text/plain", webkitGetAsEntry: () => null, getAsFile: () => new File(["n"], "便签.txt") },
      { kind: "file", type: "application/x-virtual", webkitGetAsEntry: () => null, getAsFile: () => null },
    ];
    const ev = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "dataTransfer", { value: { items, files: [] } });
    document.getElementById("upload-dropzone").dispatchEvent(ev);
  });
  await page.waitForSelector('.modal-card[data-modal-id="confirm"]');
  assert.match(await page.locator('.modal-card[data-modal-id="confirm"]').innerText(), /有 1 项无法读取[\s\S]*其余 2 个文件/);
  await page.click('.modal-card[data-modal-id="confirm"] [data-action="confirm-dialog-ok"]');
  await page.waitForFunction(() => document.querySelectorAll('.upload-folder-row').length === 1 && document.querySelectorAll('[data-action="remove-upload-file"]').length === 1);
  ok("P1-A（E2E）：文件夹与无 entry 条目混拖时，便签.txt 经 getAsFile 回退入列，取不到的条目进入失败确认，零静默漏项");

  // P2：网络异常 / 超时的失败提示同样带完整相对路径
  await page.route("**/api/shares/*/files?*", (route) => {
    const name = new URL(route.request().url()).searchParams.get("name") || "";
    if (name.includes("坏")) return route.abort("failed");
    return route.continue();
  });
  await openUpload();
  await dropTree(page, [{ dir: true, path: "网络测试", children: [{ path: "网络测试/子/坏.txt" }] }]);
  await page.waitForSelector(".upload-folder-row");
  await page.click('[data-action="submit-upload"]');
  await page.waitForFunction(() => (document.querySelector("#upload-progress-slot")?.textContent || "").includes("上传 网络测试/子/坏.txt 失败（网络异常）"), null, { timeout: 20000 });
  await page.unroute("**/api/shares/*/files?*");
  ok("P2（E2E）：分块上传遇到网络异常时，错误提示显示完整相对路径「网络测试/子/坏.txt」");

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

  // ---------- 旧版 Android App 壳（未声明 nativeFolderPicker）：不提供目录选择，原有上传不受影响 ----------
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
  ok("旧版 Android App 壳：隐藏「选择文件夹」，单文件上传不变，且可正常浏览文件夹分享目录树");

  // ---------- 新版 Android App（桥接声明 nativeFolderPicker）：系统目录选择器 + 原生清单逐项核对，保留目录结构上传 ----------
  const NATIVE_SID = `native-folder-${Date.now().toString(36)}`;
  const nativeOrder = Object.keys(SAMPLE);
  let nativeSeq = 0;
  const nativeManifest = (overrides = {}) => ({
    v: 1,
    ok: true,
    token: "native-tok",
    requestId: `native-req-${++nativeSeq}`,
    rootName: "旅行相册",
    files: nativeOrder.map((rel) => ({ path: rel, name: rel.split("/").pop(), size: SAMPLE[rel].length })),
    junk: 3,
    emptyFolders: 1,
    problems: [],
    ...overrides,
  });
  const nativePayload = nativeOrder.map((rel) => ({ name: rel.split("/").pop(), mimeType: rel.endsWith(".png") ? "image/png" : "text/plain", buffer: SAMPLE[rel] }));
  const andNew = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    userAgent: "Mozilla/5.0 (Linux; Android 14) FamilyHubAndroid/0.1.5",
    serviceWorkers: "block",
  });
  await andNew.addCookies([{ name: "access_token", value: token, url: proxy.url }]);
  // 模拟 APK 的 WebMessage 桥：能力协商声明 nativeFolderPicker，takePickedFolder 交回测试放入的清单（只取一次）
  await andNew.addInitScript(() => {
    const listeners = [];
    window.__nativeCalls = [];
    window.__nativeManifest = null;
    const ch = {
      postMessage(raw) {
        const req = JSON.parse(raw);
        window.__nativeCalls.push(req.method);
        let msg;
        if (req.method === "getBridgeCapabilities") {
          msg = { id: req.id, ok: true, result: JSON.stringify({ protocolVersion: 2, nativeFolderPicker: true, sharedFileBatchId: true, sharedFileClearReceipt: true, strictNotifClearBasis: true, accountSwitchIsolation: true }) };
        } else if (req.method === "takePickedFolder") {
          const m = window.__nativeManifest;
          window.__nativeManifest = null;
          msg = { id: req.id, ok: true, result: m ? JSON.stringify(m) : null };
        } else if (req.method === "getPendingSharedFiles") {
          msg = { id: req.id, ok: true, result: "[]" };
        } else {
          msg = { id: req.id, ok: false, error: "unknown_method" };
        }
        const data = JSON.stringify(msg);
        // takePickedFolder 可模拟慢速交回（原生遍历 / 摘要核对耗时），用于验证配对期间的锁与草稿失效
        const delay = req.method === "takePickedFolder" ? Number(window.__nativeTakeDelay || 0) : 0;
        setTimeout(() => listeners.forEach((fn) => fn({ data })), delay);
      },
      addEventListener(type, fn) {
        if (type === "message") listeners.push(fn);
      },
    };
    window.FamilyHubNativeChannel = ch;
  });
  const an = await andNew.newPage();
  an.setDefaultTimeout(8000);
  an.on("pageerror", (err) => errors.push(err.message));
  const nativeUploads = [];
  an.on("request", (req) => {
    const u = new URL(req.url());
    if (req.method() === "POST" && /\/api\/shares\/[^/]+\/files$/.test(u.pathname)) nativeUploads.push(u.searchParams.get("name"));
  });
  await an.goto(`${proxy.url}/#tab=store`);
  await an.click('.topbar .topbar-upload-btn[data-action="open-upload"]');
  await an.waitForSelector('#upload-dropzone [data-action="pick-upload-folder"]');
  const nativeInput = an.locator("#upload-folder-input");
  assert.equal(await nativeInput.getAttribute("accept"), "application/x-mikanhub-folder", "native folder marker for the APK file chooser");
  assert.equal(await nativeInput.getAttribute("webkitdirectory"), null, "WebView cannot pick directories itself");
  assert.equal((await an.locator("#upload-dropzone .dropzone-sub").innerText()).trim(), "也可选择文件夹", "no drag hint inside the app");
  await assertNoOverflow(an, "android native upload modal");
  await an.screenshot({ path: path.join(shotDir, "13-android-app-upload-folder-entry.png") });

  const pickNative = async (manifest, files) => {
    await an.evaluate((m) => {
      window.__nativeManifest = m;
    }, manifest);
    const chooser = an.waitForEvent("filechooser");
    await an.click('[data-action="pick-upload-folder"]');
    await (await chooser).setFiles(files);
  };
  const lastToast = () => an.evaluate(() => (document.querySelector(".toast")?.textContent || "").trim());

  // 负向 1：WebView 交回的文件比清单少（如中途被系统回收）-> 整批拒绝，草稿里一个也不加
  await pickNative(nativeManifest(), nativePayload.slice(0, 5));
  await an.waitForFunction(() => (document.querySelector(".toast")?.textContent || "").includes("文件夹读取不完整"));
  assert.equal(await an.locator(".upload-folder-row, [data-action=\"remove-upload-file\"]").count(), 0);
  // 负向 2：文件名与清单不一致（顺序错位）-> 整批拒绝
  await pickNative(nativeManifest(), [nativePayload[1], nativePayload[0], ...nativePayload.slice(2)]);
  await an.waitForFunction(() => (document.querySelector(".toast")?.textContent || "").includes("与清单不一致"));
  assert.equal(await an.locator(".upload-folder-row").count(), 0);
  // 负向 3：原生已判定不能上传（如超过 5000 个文件）-> 网页如实提示
  await an.evaluate(() => window.__onNativeFolderPicked__({ v: 1, ok: false, message: "文件夹最多上传 5000 个文件（不含系统文件），请分批上传" }));
  assert.match(await lastToast(), /最多上传 5000 个文件/);
  await an.locator(".toast").waitFor({ state: "hidden", timeout: 8000 }).catch(() => {});
  // 一次只允许一个原生选择：选择器还开着时再点「选择文件夹」被拦下；原生回报取消后恢复
  const firstChooser = an.waitForEvent("filechooser");
  await an.click('[data-action="pick-upload-folder"]');
  await firstChooser;
  await an.click('[data-action="pick-upload-folder"]');
  await an.waitForFunction(() => (document.querySelector(".toast")?.textContent || "").includes("正在读取上一个文件夹"));
  await an.evaluate(() => window.__onNativeFolderPicked__({ v: 1, ok: false, message: "", cancelled: true, requestId: "native-cancelled" }));
  await an.locator(".toast").waitFor({ state: "hidden", timeout: 8000 }).catch(() => {});
  ok("新版 Android App：「选择文件夹」改走原生目录选择器（accept 标记、无 webkitdirectory）；数量或文件名与原生清单不一致整批拒绝，超限原因如实提示；同一时间只允许一次选择，取消后恢复");

  // 配对 / 摘要核对期间：提交与切换上传目标都被拦下（与读取文件夹同一把锁）
  await an.evaluate(() => {
    window.__nativeTakeDelay = 4000;
  });
  await pickNative(nativeManifest(), nativePayload);
  // 配对期间与读取文件夹同一状态：拖放区显示「正在读取文件夹…」，提交按钮禁用
  await an.waitForFunction(() => (document.querySelector("#upload-dropzone")?.textContent || "").includes("正在读取文件夹"));
  assert.equal(await an.locator('[data-action="submit-upload"]').isDisabled(), true, "submit is locked while pairing");
  await an.click('[data-action="pick-upload-target"][data-target="photos"]', { force: true });
  await an.waitForFunction(() => (document.querySelector(".toast")?.textContent || "").includes("正在读取文件夹，请稍候"));
  assert.match(await an.locator('[data-action="pick-upload-target"][data-target="relay"]').getAttribute("class"), /(^|\s)active(\s|$)/, "upload target did not switch");
  await an.waitForSelector(".upload-folder-row", { timeout: 10000 });
  await an.click('[data-action="remove-upload-folder"]');
  await an.waitForFunction(() => !document.querySelector(".upload-folder-row"));
  // 摘要核对完成前关掉草稿再新开：旧结果绝不写进新草稿
  await pickNative(nativeManifest(), nativePayload);
  await an.click('[data-action="close-upload"]');
  await an.click('.topbar .topbar-upload-btn[data-action="open-upload"]');
  await an.waitForSelector("#upload-dropzone");
  await an.waitForFunction(() => (document.querySelector(".toast")?.textContent || "").includes("上传草稿已变化，未添加文件"), null, { timeout: 10000 });
  assert.equal(await an.locator(".upload-folder-row").count(), 0, "a stale native pick never lands in the new draft");
  await an.evaluate(() => {
    window.__nativeTakeDelay = 0;
  });
  await an.locator(".toast").waitFor({ state: "hidden", timeout: 8000 }).catch(() => {});
  ok("新版 Android App：原生配对与摘要核对期间提交和切换上传目标都被拦下；核对完成前换了草稿，旧结果不会写进新草稿");

  // 旧 change 迟到：选择器打开后、change 交回之前关闭并重开空草稿，随后交付旧 change——新草稿仍是 0 个文件
  await an.evaluate((m) => {
    window.__nativeManifest = m;
  }, nativeManifest());
  const lateChooser = an.waitForEvent("filechooser");
  await an.click('[data-action="pick-upload-folder"]');
  await lateChooser;
  await an.evaluate(() => {
    window.__oldFolderInput = document.getElementById("upload-folder-input");
  });
  await an.click('[data-action="close-upload"]');
  await an.click('.topbar .topbar-upload-btn[data-action="open-upload"]');
  await an.waitForSelector("#upload-dropzone");
  const lateCalls = await an.evaluate(() => window.__nativeCalls.filter((c) => c === "takePickedFolder").length);
  await an.evaluate((rows) => {
    const dt = new DataTransfer();
    for (const r of rows) dt.items.add(new File([new Uint8Array(r.size)], r.name));
    const old = window.__oldFolderInput;
    old.files = dt.files;
    old.dispatchEvent(new Event("change", { bubbles: true }));
  }, nativeOrder.map((rel) => ({ name: rel.split("/").pop(), size: SAMPLE[rel].length })));
  await an.waitForFunction(() => (document.querySelector(".toast")?.textContent || "").includes("上传草稿已变化，未添加文件"));
  await an.waitForTimeout(300);
  assert.equal(await an.locator(".upload-folder-row, [data-action=\"remove-upload-file\"]").count(), 0, "the new draft still has 0 files");
  assert.equal(await an.evaluate(() => window.__nativeCalls.filter((c) => c === "takePickedFolder").length), lateCalls, "a late change never takes the manifest for the new draft");
  // 旧选择的 pending 锁已释放：新草稿可以立刻再选文件夹
  const nextChooser = an.waitForEvent("filechooser");
  await an.click('[data-action="pick-upload-folder"]');
  await nextChooser;
  await an.evaluate(() => window.__onNativeFolderPicked__({ v: 1, ok: false, message: "", cancelled: true, requestId: "late-cancel" }));
  await an.evaluate(() => {
    window.__nativeManifest = null;
  });
  await an.locator(".toast").waitFor({ state: "hidden", timeout: 8000 }).catch(() => {});
  ok("新版 Android App：旧选择的 change 在草稿关闭重开后才交回，整批丢弃（新草稿 0 个文件、不读取新清单），只释放旧选择自己的锁");

  // 部分读不到：确认后只添加可读文件，目录结构与跳过计数如实
  await pickNative(nativeManifest({ problems: [{ path: "旅行相册/加密保险箱", reason: "无法读取" }] }), nativePayload);
  await an.waitForSelector('.modal-card[data-modal-id="confirm"]');
  assert.match(await an.locator('.modal-card[data-modal-id="confirm"]').innerText(), /有 1 项无法读取[\s\S]*旅行相册\/加密保险箱[\s\S]*其余 7 个文件/);
  await an.screenshot({ path: path.join(shotDir, "14-android-app-folder-partial-confirm.png") });
  await an.click('.modal-card[data-modal-id="confirm"] [data-action="confirm-dialog-ok"]');
  await an.waitForSelector(".upload-folder-row");
  const nativeRow = (await an.locator(".upload-folder-row").innerText()).replace(/\s+/g, " ");
  assert.match(nativeRow, /旅行相册/);
  assert.match(nativeRow, new RegExp(`${nativeOrder.length} 个文件`));
  await an.waitForFunction(() => /已跳过 3 个系统文件、1 个空文件夹/.test(document.querySelector(".toast")?.textContent || ""));
  await assertNoOverflow(an, "android native folder draft");
  await an.screenshot({ path: path.join(shotDir, "15-android-app-folder-draft.png") });
  await an.click('[data-action="toggle-upload-more"]');
  await an.fill("#up-id", NATIVE_SID);
  await an.click('[data-action="submit-upload"]');
  await an.waitForSelector('[data-action="finish-upload"]', { timeout: 20000 });
  assert.deepEqual(nativeUploads.slice().sort(), nativeOrder.slice().sort(), "native picks are uploaded with their relative paths");
  await an.click('[data-action="finish-upload"]');
  await an.waitForSelector(`.card-title[data-id="${NATIVE_SID}"]`);
  await an.click(`.card-title[data-id="${NATIVE_SID}"]`);
  await an.waitForSelector('.modal-card[data-modal-id="detail"] .file-folder-row[data-folder="旅行相册"]');
  await an.screenshot({ path: path.join(shotDir, "16-android-app-folder-detail-tree.png") });
  let zr = null;
  for (let i = 0; i < 40; i++) {
    zr = await fetch(`${proxy.url}/api/shares/${NATIVE_SID}/files/zip`, { headers: { Cookie: ctx.ownerCookie } });
    if (zr.status === 200) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(zr.status, 200, "folder ZIP becomes downloadable");
  assert.deepEqual(readZipArchive(Buffer.from(await zr.arrayBuffer())).map((e) => e.name).sort(), nativeOrder.slice().sort());
  const calls = await an.evaluate(() => window.__nativeCalls.slice());
  assert.ok(calls.includes("getBridgeCapabilities") && calls.filter((c) => c === "takePickedFolder").length === 5, `bridge calls: ${calls.join(",")}`);
  ok("新版 Android App：部分读不到先确认「仅添加可读文件」；7 个文件按原生清单的相对路径上传，详情显示目录树，整包 ZIP 目录完整");

  assert.deepEqual(errors, [], `page errors: ${errors.join(" | ")}`);
  console.log(`  screenshots: ${shotDir}`);
} finally {
  if (browser) await browser.close();
  await proxy.close();
  await ctx.stop();
  fs.rmSync(sampleRoot, { recursive: true, force: true });
}

console.log(`share-folder-ui: ${passed} passed`);
