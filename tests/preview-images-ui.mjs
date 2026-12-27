// Gate 4：分享预览图片的真实 Chromium E2E（1280×800 桌面 + 390×844 手机）。
// 前置一个 Caddy 式同源反向代理：/a/* 交给「受鉴权的模拟 artifact-host」（无 SameSite=Lax 登录 Cookie 即 401），
// /api/shares/:id/files/:fileId 先走 Hub 的 forward_auth（/_auth/api）再出文件，其余转发 Hub。
// 覆盖：① 网页卡片缩略图 iframe 里的相对路径图片带 Cookie 加载成功（并以旧 sandbox="allow-scripts" 对照复现 401 根因）；
// ② Markdown 预览外链 / 同分享相对图片 / 链接图片渲染、危险图片被拦；③ DOCX 预览内嵌 PNG 渲染、SVG 被丢弃。
// 截图写到 PREVIEW_UI_SHOT_DIR（默认系统临时目录，绝不写进仓库）。
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server.mjs";
import { makeDocx, makeScenePng } from "./preview-images-fixtures.mjs";

const SHOT_DIR = process.env.PREVIEW_UI_SHOT_DIR || fs.mkdtempSync(path.join(os.tmpdir(), "preview-images-ui-"));
fs.mkdirSync(SHOT_DIR, { recursive: true });
console.log("=== Gate 4: Preview images E2E (web card /a/* images, Markdown, DOCX) ===");

const SHARE_ID = "preview-images-pack";
const FILES = {
  md: { id: "file-md-img-1", name: "trip-notes.md" },
  docx: { id: "file-docx-img-1", name: "trip-plan.docx" },
  png: { id: "file-png-beach-1", name: "beach.png" },
  paren: { id: "file-png-paren-1", name: "photo(1).png" },
  dupA: { id: "file-png-dup-a", name: "Fig2.png" },
  dupB: { id: "file-png-dup-b", name: "FIG2.png" },
};
// 纯 JS 渲染的托管页：无脚本时只剩空挂载点，缩略图必须保留默认回退卡片而不是白屏。
const JS_APP_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>JS 应用</title></head><body><div id="app"></div><canvas id="stage" width="800" height="420"></canvas><script>document.getElementById("app").textContent = "只有执行脚本才会出现";</script></body></html>`;

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96" width="96" height="96"><rect width="96" height="96" rx="22" fill="#ea580c"/><circle cx="48" cy="50" r="24" fill="#fff7ed"/><path d="M48 20c6 0 10 4 10 8-4-2-7-2-10-2s-6 0-10 2c0-4 4-8 10-8z" fill="#059669"/></svg>`;
const QR_PNG = makeScenePng(240, 240, 1);
const ARTIFACT_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>三亚旅行手册</title>
<style>body{margin:0;padding:28px 32px;font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;background:#fffaf3;color:#0f172a}
h1{font-size:40px;margin:0 0 12px}.row{display:flex;gap:28px;align-items:center}p{font-size:22px;color:#475569}</style></head>
<body><h1>三亚旅行手册</h1><div class="row"><img id="icon" src="./files/icon.svg" width="180" height="180" alt="站点图标">
<img id="qr" src="./mikan-hub-qr.png" width="240" height="240" alt="二维码"></div><p>相对路径图片需带登录 Cookie 才能加载</p></body></html>`;

const MD_TEXT = [
  "# 海边旅行笔记",
  "",
  "外链图片：",
  "",
  "![海边日落](https://img.example.com/sunset.png)",
  "",
  "同一分享里的图片（相对路径）：",
  "",
  "![沙滩合照](./photos/beach.png)",
  "",
  "[![行程徽章](https://img.example.com/badge.png)](https://example.com/trip_(day1))",
  "",
  "带括号的文件名：![第一天](photo(1).png)",
  "",
  "含单引号的链接：[article](https://example.com/O'Reilly)",
  "",
  "外层括号未闭合，整段保留原文：[![map](beach.png)](https://example.com/trip_(day1)",
  "",
  "同名仅大小写不同、无法确定是哪张：![歧义](fig2.png)",
  "",
  "危险图片会被拦截：![伪装](data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+) ![追踪](//evil.example/p.png)",
  "",
].join("\n");

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const ctx = await startFixtureServer();
const hubUrl = new URL(ctx.baseUrl);
const ownerToken = ctx.ownerCookie.replace("access_token=", "");
const validTokens = new Set([ownerToken, ctx.familyCookie.replace("access_token=", "")]);

// ---- 种子：一个家庭可见分享，含 Markdown / DOCX / 大尺寸 PNG ----
const beachPng = makeScenePng(1600, 900, 2);
const docxBuf = makeDocx([
  { text: "三亚五日行程（DOCX 预览）" },
  { text: "下图应以栅格图片内嵌显示，宽度自适应不撑破手机屏幕：" },
  { image: makeScenePng(1400, 800, 1), ext: "png", alt: "行程路线图" },
  { text: "下面这张 SVG 应被安全丢弃：" },
  { image: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect width="10" height="10"/></svg>'), ext: "svg", alt: "svg" },
  { text: "下面这张超过 8 MB 的图片不内嵌，由顶部提示说明：" },
  { image: Buffer.concat([makeScenePng(64, 64), Buffer.alloc(6.5 * 1024 * 1024)]), ext: "png", alt: "超大原图" },
  { text: "完" },
]);
{
  const shareDir = path.join(ctx.uploadsDir, SHARE_ID);
  fs.mkdirSync(shareDir, { recursive: true });
  const contents = {
    md: Buffer.from(MD_TEXT, "utf8"),
    docx: docxBuf,
    png: beachPng,
    paren: makeScenePng(800, 450, 1),
    dupA: makeScenePng(320, 180),
    dupB: makeScenePng(320, 180, 2),
  };
  const pdb = new DatabaseSync(ctx.pingvinDbPath);
  const createdAt = Date.now() - 200;
  pdb.prepare("INSERT INTO Share (id, createdAt, name, description, creatorId, expiration, uploadLocked, isZipReady, views) VALUES (?, ?, ?, ?, ?, 0, 1, 0, 0)")
    .run(SHARE_ID, createdAt, "海边旅行资料", "Markdown / DOCX 图片预览", ctx.owner.id);
  const insFile = pdb.prepare("INSERT INTO File (id, name, size, shareId) VALUES (?, ?, ?, ?)");
  for (const [k, f] of Object.entries(FILES)) {
    fs.writeFileSync(path.join(shareDir, f.id), contents[k]);
    insFile.run(f.id, f.name, String(contents[k].length), SHARE_ID);
  }
  pdb.close();
  const hdb = new DatabaseSync(ctx.hubDbPath);
  hdb.prepare("INSERT INTO share_visibility VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(SHARE_ID, "family", "doc", 0, Date.now(), ctx.owner.id, String(createdAt), ctx.owner.id, "");
  hdb.close();
  // 第二个家庭可见托管网页：纯 JS 挂载点（夹具的 ARTIFACTS_DIR 与 Pingvin 数据库同在临时目录下）
  const siteDir = path.join(path.dirname(ctx.pingvinDbPath), "artifacts", "sites", "js-app");
  fs.mkdirSync(path.join(siteDir, "files"), { recursive: true });
  const now = new Date().toISOString();
  fs.writeFileSync(
    path.join(siteDir, "meta.json"),
    JSON.stringify({ slug: "js-app", kind: "html", title: "纯脚本小游戏", description: "无脚本时为空白挂载点", access: "family", owner: "",
      entrypoint: "index.html", raw: false, fileCount: 1, totalBytes: 512, revision: 1, createdAt: now, updatedAt: now })
  );
}

// ---- Caddy 式前置同源代理 ----
const artifactLog = [];
const shareFileLog = [];
function cookieToken(req) {
  const m = String(req.headers.cookie || "").match(/(?:^|;\s*)access_token=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : "";
}
function serveArtifact(req, res, pathname) {
  const authed = validTokens.has(cookieToken(req));
  const entry = { path: pathname, cookie: Boolean(cookieToken(req)), status: 0 };
  artifactLog.push(entry);
  const send = (status, type, body) => {
    entry.status = status;
    res.writeHead(status, { "Content-Type": type, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
    res.end(body);
  };
  if (!authed) return send(401, "application/json", JSON.stringify({ statusCode: 401, error: "auth_required" }));
  if (pathname === "/a/js-app/" || pathname === "/a/js-app/index.html") return send(200, "text/html; charset=utf-8", JS_APP_HTML);
  const m = pathname.match(/^\/a\/(sanya-guide|sanya-guide-control)\/(.*)$/);
  if (!m) return send(404, "text/plain", "not found");
  if (m[2] === "" || m[2] === "index.html") return send(200, "text/html; charset=utf-8", ARTIFACT_HTML);
  if (m[2] === "files/icon.svg") return send(200, "image/svg+xml", ICON_SVG);
  if (m[2] === "mikan-hub-qr.png") return send(200, "image/png", QR_PNG);
  return send(404, "text/plain", "not found");
}
async function serveShareFile(req, res, pathname, sid, fid) {
  const auth = await fetch(`${ctx.baseUrl}/_auth/api`, {
    headers: { cookie: String(req.headers.cookie || ""), "x-forwarded-uri": req.url, "x-forwarded-method": "GET" },
  });
  const entry = { path: pathname, status: auth.status };
  shareFileLog.push(entry);
  if (auth.status !== 200) {
    res.writeHead(auth.status, { "Content-Type": "application/json" });
    return res.end(await auth.text());
  }
  const pdb = new DatabaseSync(ctx.pingvinDbPath, { readOnly: true });
  const row = pdb.prepare("SELECT name FROM File WHERE id = ? AND shareId = ?").get(fid, sid);
  pdb.close();
  const disk = path.join(ctx.uploadsDir, sid, fid);
  if (!row || !fs.existsSync(disk)) {
    entry.status = 404;
    res.writeHead(404);
    return res.end();
  }
  const ext = path.extname(row.name).toLowerCase();
  const type = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg" }[ext] || "application/octet-stream";
  res.writeHead(200, { "Content-Type": type, "Cache-Control": "private, no-store" });
  res.end(fs.readFileSync(disk));
}
const proxy = http.createServer(async (req, res) => {
  const pathname = new URL(req.url, "http://proxy.local").pathname;
  try {
    if (pathname.startsWith("/a/")) return serveArtifact(req, res, pathname);
    if (pathname === "/__sandbox-control/") {
      // 对照组：复现修复前卡片的 sandbox="allow-scripts"（不透明源），同一受鉴权页面的相对图片拿不到 Cookie。
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(`<!doctype html><body><iframe id="old" sandbox="allow-scripts" src="/a/sanya-guide-control/" width="900" height="420"></iframe></body>`);
    }
    const sf = pathname.match(/^\/api\/shares\/([A-Za-z0-9_-]+)\/files\/([A-Za-z0-9_-]+)$/);
    if (sf && req.method === "GET") return await serveShareFile(req, res, pathname, sf[1], sf[2]);
    const upstream = http.request(
      { host: hubUrl.hostname, port: hubUrl.port, method: req.method, path: req.url, headers: { ...req.headers, host: hubUrl.host } },
      (up) => {
        res.writeHead(up.statusCode || 502, up.headers);
        up.pipe(res);
      }
    );
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  } catch (err) {
    if (!res.headersSent) res.writeHead(500);
    res.end(String(err && err.message));
  }
});
const proxyPort = await getFreePort();
await new Promise((resolve) => proxy.listen(proxyPort, "127.0.0.1", resolve));
const BASE = `http://127.0.0.1:${proxyPort}`;

const launchOpts = { headless: true };
if (process.env.PLAYWRIGHT_CHANNEL) launchOpts.channel = process.env.PLAYWRIGHT_CHANNEL;
const browser = await chromium.launch(launchOpts);
let passed = 0;
const ok = (name) => {
  passed += 1;
  console.log(`  [PASS] ${name}`);
};

async function newContext(viewport, label) {
  const bctx = await browser.newContext({ viewport, deviceScaleFactor: 2, locale: "zh-CN" });
  await bctx.addCookies([{ name: "access_token", value: ownerToken, domain: "127.0.0.1", path: "/", httpOnly: true, sameSite: "Lax" }]);
  const externalImgRequests = [];
  await bctx.route("https://img.example.com/**", (route) => {
    const req = route.request();
    externalImgRequests.push({ url: req.url(), referer: req.headers()["referer"] || "" });
    const isBadge = req.url().includes("badge");
    route.fulfill({ status: 200, contentType: "image/png", body: isBadge ? makeScenePng(220, 60, 1) : makeScenePng(1200, 675) });
  });
  await bctx.route("**/api/avatars/**", (route) =>
    route.fulfill({ status: 200, contentType: "image/png", body: makeScenePng(8, 8) })
  );
  const page = await bctx.newPage();
  const errors = [];
  const sandboxBlocked = [];
  const unauthorized = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    // 浏览器对缩略图沙箱拦截 /a/* 页内脚本的固定提示：这是预期行为（证明脚本没执行），单独记录并断言，不算应用报错。
    if (/^Blocked script execution in '[^']*\/a\/[^']*' because the document's frame is sandboxed and the 'allow-scripts' permission is not set\.$/.test(msg.text())) {
      sandboxBlocked.push(msg.text());
      return;
    }
    errors.push(`console.error: ${msg.text()}`);
  });
  page.on("response", (r) => {
    if (r.status() === 401) unauthorized.push(r.url());
  });
  return { bctx, page, errors, sandboxBlocked, unauthorized, externalImgRequests, label };
}

async function assertNoOverflow(page, label) {
  const m = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, vw: window.innerWidth }));
  assert.ok(m.sw <= m.vw + 1, `[${label}] horizontal overflow: scrollWidth=${m.sw} > innerWidth=${m.vw}`);
}

async function checkPreviewImages(page, label, expectedCount) {
  await page.waitForFunction(
    (n) => {
      const imgs = Array.from(document.querySelectorAll(".preview-doc img"));
      return imgs.length === n && imgs.every((i) => i.complete && i.naturalWidth > 0);
    },
    expectedCount,
    { timeout: 15000 }
  );
  const geo = await page.evaluate(() => {
    const doc = document.querySelector(".preview-doc");
    const d = doc.getBoundingClientRect();
    const cs = getComputedStyle(doc);
    const innerRight = d.right - parseFloat(cs.paddingRight) - parseFloat(cs.borderRightWidth);
    return {
      docScrollW: doc.scrollWidth,
      docClientW: doc.clientWidth,
      imgs: Array.from(doc.querySelectorAll("img")).map((i) => {
        const r = i.getBoundingClientRect();
        const s = getComputedStyle(i);
        return { src: i.getAttribute("src").slice(0, 60), nw: i.naturalWidth, w: Math.round(r.width), h: Math.round(r.height), right: r.right, innerRight, maxW: s.maxWidth, radius: s.borderTopLeftRadius };
      }),
    };
  });
  assert.ok(geo.docScrollW <= geo.docClientW + 1, `[${label}] preview-doc overflows horizontally: ${geo.docScrollW} > ${geo.docClientW}`);
  for (const img of geo.imgs) {
    assert.ok(img.nw > 0 && img.w > 0 && img.h > 0, `[${label}] image not rendered: ${JSON.stringify(img)}`);
    assert.ok(img.right <= img.innerRight + 1, `[${label}] image overflows preview box: ${JSON.stringify(img)}`);
    assert.equal(img.maxW, "100%", `[${label}] image must be max-width:100%`);
    assert.notEqual(img.radius, "0px", `[${label}] image should have rounded corners`);
  }
  return geo;
}

// 视口截图（含真实上下文）：先把预览卡片顶到粘性顶栏下方，再分别截预览开头与最后一张图片处。
async function shotPreview(page, file) {
  const doc = page.locator(".preview-doc");
  const alignStage = () =>
    page.evaluate(() => {
      const stage = document.querySelector(".detail-stage.rich-preview");
      const top = document.querySelector(".topbar, header");
      const offset = top ? top.getBoundingClientRect().bottom + 8 : 8;
      const scroller = stage.closest(".modal-card, .modal-body, .detail-card") || document.scrollingElement;
      const delta = stage.getBoundingClientRect().top - offset;
      if (scroller === document.scrollingElement) window.scrollBy(0, delta);
      else scroller.scrollTop += delta;
      if (Math.abs(stage.getBoundingClientRect().top - offset) > 2) window.scrollBy(0, stage.getBoundingClientRect().top - offset);
    });
  await doc.evaluate((el) => (el.scrollTop = 0));
  await alignStage();
  await page.waitForTimeout(250);
  await page.screenshot({ path: path.join(SHOT_DIR, `${file}-top.png`) });
  await doc.evaluate((el) => {
    const imgs = el.querySelectorAll("img");
    const last = imgs[imgs.length - 1];
    if (last) el.scrollTop = Math.max(0, last.offsetTop - el.clientHeight / 3);
  });
  await alignStage();
  await page.waitForTimeout(250);
  await page.screenshot({ path: path.join(SHOT_DIR, `${file}-images.png`) });
}

const VIEWPORTS = [
  { label: "desktop", viewport: { width: 1280, height: 800 } },
  { label: "mobile", viewport: { width: 390, height: 844 } },
];

for (const { label, viewport } of VIEWPORTS) {
  const s = await newContext(viewport, label);
  const { page } = s;

  // ① 网页卡片缩略图：受鉴权 /a/* 相对路径图片
  artifactLog.length = 0;
  await page.goto(BASE + "/", { waitUntil: "networkidle" });
  const card = page.locator('.card-stage.is-web[data-id="artifact:sanya-guide"]');
  await card.scrollIntoViewIfNeeded();
  await page.waitForSelector('.card-stage.is-web[data-id="artifact:sanya-guide"] .stage-web-thumb.loaded .stage-web-iframe', { timeout: 15000 });
  const thumb = await page.waitForFunction(
    () => {
      const iframe = document.querySelector('.card-stage.is-web[data-id="artifact:sanya-guide"] .stage-web-iframe');
      const doc = iframe && iframe.contentDocument;
      if (!doc) return null;
      const imgs = Array.from(doc.querySelectorAll("img"));
      if (imgs.length !== 2 || !imgs.every((i) => i.complete)) return null;
      return {
        sandbox: iframe.getAttribute("sandbox"),
        origin: iframe.contentWindow.location.origin,
        imgs: imgs.map((i) => ({ id: i.id, nw: i.naturalWidth, nh: i.naturalHeight })),
        title: doc.querySelector("h1") && doc.querySelector("h1").textContent,
      };
    },
    null,
    { timeout: 15000 }
  );
  const t = await thumb.jsonValue();
  assert.equal(t.sandbox, "allow-same-origin", `[${label}] card iframe sandbox`);
  assert.equal(t.origin, BASE, `[${label}] card iframe must keep the Hub origin`);
  assert.equal(t.title, "三亚旅行手册");
  for (const img of t.imgs) assert.ok(img.nw > 0 && img.nh > 0, `[${label}] /a/* relative image ${img.id} failed to load: ${JSON.stringify(t.imgs)}`);
  const cardImgReqs = artifactLog.filter((e) => /\/a\/sanya-guide\/(files\/icon\.svg|mikan-hub-qr\.png)$/.test(e.path));
  assert.ok(cardImgReqs.length >= 2, `[${label}] expected both /a/* image requests, got ${JSON.stringify(artifactLog)}`);
  assert.ok(cardImgReqs.every((e) => e.status === 200 && e.cookie), `[${label}] /a/* image requests must carry the login cookie and return 200: ${JSON.stringify(cardImgReqs)}`);
  assert.equal(artifactLog.filter((e) => e.status === 401).length, 0, `[${label}] zero 401 from /a/*: ${JSON.stringify(artifactLog)}`);
  await page.waitForTimeout(300);
  await card.screenshot({ path: path.join(SHOT_DIR, `${label}-web-card.png`) });
  ok(`[${label}] Web card thumbnail: sandbox=allow-same-origin, /a/* relative images ${t.imgs.map((i) => `${i.id} ${i.nw}×${i.nh}`).join(", ")} loaded with cookie (0×401)`);

  // ①b 纯 JS 挂载点页面：无脚本时空白 → 保留默认回退卡片（图标 + 类型文案），不出现白屏缩略图
  const jsCard = page.locator('.card-stage.is-web[data-id="artifact:js-app"]');
  await jsCard.scrollIntoViewIfNeeded();
  await page.waitForSelector('.card-stage.is-web[data-id="artifact:js-app"] .stage-web-thumb.is-blank', { timeout: 15000 });
  const blank = await jsCard.evaluate((el) => {
    const wrap = el.querySelector(".stage-web-thumb");
    const fb = el.querySelector(".stage-web-fallback");
    const frame = el.querySelector(".stage-web-frame");
    const iframe = el.querySelector(".stage-web-iframe");
    const doc = iframe.contentDocument;
    return {
      loaded: wrap.classList.contains("loaded"),
      fallbackOpacity: getComputedStyle(fb).opacity,
      fallbackText: fb.textContent.trim(),
      fallbackIcon: Boolean(fb.querySelector("svg")),
      frameVisibility: getComputedStyle(frame).visibility,
      sandbox: iframe.getAttribute("sandbox"),
      scriptRan: doc.getElementById("app").textContent,
      hasCanvas: Boolean(doc.getElementById("stage")),
      openLink: Boolean(el.closest(".store-card, .card")?.querySelector('a[href="/a/js-app/"]')),
    };
  });
  assert.equal(blank.loaded, false, `[${label}] blank JS page must not be marked loaded`);
  assert.equal(blank.fallbackOpacity, "1", `[${label}] fallback card must stay fully visible`);
  assert.ok(blank.fallbackIcon && /交互 HTML 网页/.test(blank.fallbackText), `[${label}] fallback keeps icon + kind label: ${blank.fallbackText}`);
  assert.equal(blank.frameVisibility, "hidden", `[${label}] blank iframe frame must stay hidden`);
  assert.equal(blank.sandbox, "allow-same-origin");
  assert.equal(blank.scriptRan, "", `[${label}] scripts must never run in the thumbnail sandbox`);
  assert.ok(blank.hasCanvas, `[${label}] the blank page contains an (empty, never-drawn) <canvas> that must not count as content`);
  assert.ok(blank.openLink, `[${label}] the standalone open link for the JS page must remain`);
  await page.waitForTimeout(300);
  await jsCard.screenshot({ path: path.join(SHOT_DIR, `${label}-web-card-js-blank-fallback.png`) });
  ok(`[${label}] Pure-JS mount point page: thumbnail keeps the fallback card (no white screen), scripts not executed, open link intact`);

  // ② Markdown 预览
  await page.goto(`${BASE}/s/${SHARE_ID}`, { waitUntil: "networkidle" });
  await page.waitForSelector(`[data-action="preview-file"][data-file="${FILES.md.id}"]`);
  await page.click(`[data-action="preview-file"][data-file="${FILES.md.id}"]`);
  await page.waitForSelector(".preview-doc h1");
  const mdGeo = await checkPreviewImages(page, `${label} markdown`, 4);
  const mdInfo = await page.evaluate(() => {
    const doc = document.querySelector(".preview-doc");
    return {
      srcs: Array.from(doc.querySelectorAll("img")).map((i) => i.getAttribute("src")),
      lazy: Array.from(doc.querySelectorAll("img")).every((i) => i.loading === "lazy" && i.referrerPolicy === "no-referrer"),
      linked: Boolean(doc.querySelector('a[href="https://example.com/trip_(day1)"] > img')),
      blocked: Array.from(doc.querySelectorAll(".preview-md-img-blocked")).map((e) => e.textContent),
      text: doc.textContent,
      html: doc.innerHTML,
    };
  });
  assert.deepEqual(mdInfo.srcs, [
    "https://img.example.com/sunset.png",
    `/api/shares/${SHARE_ID}/files/${FILES.png.id}?download=false`,
    "https://img.example.com/badge.png",
    `/api/shares/${SHARE_ID}/files/${FILES.paren.id}?download=false`,
  ]);
  assert.ok(mdInfo.lazy, "markdown images must be lazy + no-referrer");
  assert.ok(mdInfo.linked, "linked image with a parenthesised link target must nest inside <a>");
  assert.ok(mdInfo.html.includes('<a href="https://example.com/O\'Reilly" target="_blank" rel="noopener noreferrer">article</a>'), "single-quote link must stay clickable");
  assert.ok(mdInfo.text.includes("外层括号未闭合，整段保留原文：[![map](beach.png)](https://example.com/trip_(day1)"), "unclosed outer link must be kept verbatim");
  assert.deepEqual(mdInfo.blocked, ["[图片：歧义]", "[图片：伪装]", "[图片：追踪]"]);
  assert.ok(!mdInfo.srcs.some((src) => src.includes(FILES.dupA.id) || src.includes(FILES.dupB.id)), "ambiguous Fig2.png / FIG2.png must not be guessed");
  assert.ok(!/\)\)|photo\(1\)\.png\)/.test(mdInfo.text), `no stray parenthesis left in the rendered text: ${mdInfo.text}`);
  assert.ok(!/evil\.example|svg\+xml/.test(mdInfo.html), "blocked image URLs must not reach the DOM");
  assert.ok(s.externalImgRequests.length >= 2 && s.externalImgRequests.every((r) => r.referer === ""), `external images must be requested without Referer: ${JSON.stringify(s.externalImgRequests)}`);
  assert.ok(shareFileLog.some((e) => e.path.endsWith(`/${FILES.png.id}`) && e.status === 200), "relative share image must pass forward_auth with the login cookie");
  await assertNoOverflow(page, `${label} markdown`);
  await shotPreview(page, `${label}-markdown`);
  ok(`[${label}] Markdown preview: 4 images rendered incl. photo(1).png & trip_(day1) link (${mdGeo.imgs.map((i) => `${i.w}×${i.h}`).join(", ")}), ambiguous + 2 dangerous images blocked, no overflow`);

  // ③ DOCX 预览
  await page.click(`[data-action="preview-file"][data-file="${FILES.docx.id}"]`);
  await page.waitForFunction(() => (document.querySelector(".preview-doc")?.textContent || "").includes("三亚五日行程"));
  const docxGeo = await checkPreviewImages(page, `${label} docx`, 1);
  const docxInfo = await page.evaluate(() => {
    const doc = document.querySelector(".preview-doc");
    const img = doc.querySelector("img");
    return { src: img.getAttribute("src").slice(0, 22), alt: img.alt, attrs: img.getAttributeNames().sort(), html: doc.innerHTML };
  });
  assert.equal(docxInfo.src, "data:image/png;base64,");
  assert.equal(docxInfo.alt, "行程路线图");
  assert.deepEqual(docxInfo.attrs, ["alt", "decoding", "loading", "src"]);
  assert.ok(!/svg\+xml|<svg|onload/i.test(docxInfo.html), "DOCX SVG must be dropped");
  const notice = await page.evaluate(() => {
    const n = document.querySelector(".detail-stage.rich-preview .preview-img-notice");
    const doc = document.querySelector(".preview-doc");
    if (!n) return null;
    const nr = n.getBoundingClientRect();
    return { text: n.textContent.trim(), role: n.getAttribute("role"), above: nr.bottom <= doc.getBoundingClientRect().top + 1, w: nr.width, h: nr.height, right: nr.right, vw: window.innerWidth };
  });
  assert.ok(notice, `[${label}] DOCX omitted-image notice missing`);
  assert.equal(notice.role, "status");
  assert.ok(notice.text.includes("另有 1 张图片过大或超出数量上限，未内嵌预览，可下载原文件查看"), notice.text);
  assert.ok(notice.text.includes("1 张图片格式不支持在线预览"), notice.text);
  assert.ok(notice.above && notice.w > 0 && notice.h > 0 && notice.right <= notice.vw, `[${label}] notice must sit above the preview body without overflow: ${JSON.stringify(notice)}`);
  await assertNoOverflow(page, `${label} docx`);
  await shotPreview(page, `${label}-docx`);
  ok(`[${label}] DOCX preview: embedded PNG rendered (${docxGeo.imgs.map((i) => `${i.nw}px → ${i.w}×${i.h}`).join(", ")}), SVG dropped, 8 MB+ image reported by notice "${notice.text}", no overflow`);

  assert.deepEqual(s.unauthorized, [], `[${label}] unexpected 401 responses: ${s.unauthorized.join(", ")}`);
  assert.deepEqual(s.errors, [], `[${label}] console/page errors: ${s.errors.join("; ")}`);
  assert.ok(s.sandboxBlocked.length >= 1 && s.sandboxBlocked.every((m) => m.includes("/a/js-app/")), `[${label}] only the JS page's script should be blocked by the sandbox: ${s.sandboxBlocked.join("; ")}`);
  ok(`[${label}] zero 401 responses and zero console errors`);
  await s.bctx.close();
}

// ④ 根因对照：旧 sandbox="allow-scripts"（不透明源）下，同一受鉴权页面的相对图片请求不带 SameSite=Lax Cookie → 401
{
  const s = await newContext({ width: 1280, height: 800 }, "control");
  artifactLog.length = 0;
  await s.page.goto(`${BASE}/__sandbox-control/`, { waitUntil: "networkidle" });
  await s.page.waitForTimeout(500);
  const doc = artifactLog.find((e) => e.path === "/a/sanya-guide-control/");
  const imgs = artifactLog.filter((e) => /\/a\/sanya-guide-control\/(files\/icon\.svg|mikan-hub-qr\.png)$/.test(e.path));
  assert.ok(doc && doc.status === 200 && doc.cookie, `control document navigation should carry the cookie: ${JSON.stringify(artifactLog)}`);
  assert.equal(imgs.length, 2, `control iframe should request both images: ${JSON.stringify(artifactLog)}`);
  assert.ok(imgs.every((e) => e.status === 401 && !e.cookie), `old allow-scripts sandbox should drop the Lax cookie on subresources: ${JSON.stringify(imgs)}`);
  await s.page.screenshot({ path: path.join(SHOT_DIR, "control-old-sandbox-allow-scripts.png") });
  ok("Root-cause control: old sandbox=\"allow-scripts\" iframe loads the page but its /a/* relative images go out without the cookie → 2×401");
  await s.bctx.close();
}

await browser.close();
proxy.close();
await ctx.stop();
console.log(`=== Preview images E2E: ${passed} passed (screenshots: ${SHOT_DIR}) ===`);
