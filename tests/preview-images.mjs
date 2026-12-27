// Gate 3：分享预览里的图片 —— 网页卡片缩略图沙箱、Markdown 安全图片、DOCX 安全内嵌图片。
// 直接从 family-hub/server.js 与 family-hub/public/app.js 抽取真实函数在 vm 中执行：
// 正向能力（外链/同分享相对图片/栅格 data URI）+ 全部负向红线（XSS、SVG、外链追踪、畸形 data URI、沙箱逃逸）。
// PREVIEW_IMAGES_SRC_ROOT 可指向另一份源码根目录（例如修复前的 origin/main），用于复现修前必败。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { makeDocx, makeScenePng } from "./preview-images-fixtures.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC_ROOT = path.resolve(process.env.PREVIEW_IMAGES_SRC_ROOT || REPO_ROOT);
const readSrc = (...p) => fs.readFileSync(path.join(SRC_ROOT, ...p), "utf8").replace(/\r\n/g, "\n");
const serverJs = readSrc("family-hub", "server.js");
const appJs = readSrc("family-hub", "public", "app.js");
const stylesCss = readSrc("family-hub", "public", "styles.css");
const mammoth = createRequire(path.join(REPO_ROOT, "family-hub", "package.json"))("mammoth");

console.log("=== Gate 3: Preview images (web card sandbox / Markdown / DOCX) ===");

let passed = 0;
const failures = [];
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failures.push(name);
    console.log(`  [FAIL] ${name}\n         ${String(err && err.message).split("\n").join("\n         ")}`);
  }
}

function sliceBetween(src, startMarkers, endMarker, label) {
  const start = startMarkers.map((m) => src.indexOf(m)).filter((i) => i >= 0).sort((a, b) => a - b)[0];
  assert.ok(start !== undefined, `Could not find ${label} start`);
  const end = src.indexOf(endMarker, start);
  assert.ok(end > start, `Could not find ${label} end`);
  return src.slice(start, end);
}

function loadSanitizeDocxHtml() {
  const snippet = sliceBetween(serverJs, ["const DOCX_IMG_MAX_B64_CHARS", "function sanitizeDocxHtml("], "function parseCsvRows(", "sanitizeDocxHtml");
  const sandbox = { Buffer, module: { exports: {} } };
  vm.runInNewContext(`${snippet}\nmodule.exports = { sanitizeDocxHtml };`, sandbox, { filename: "server-sanitize-docx.vm.js" });
  return sandbox.module.exports.sanitizeDocxHtml;
}

function loadRenderSafeMarkdown() {
  const escFn = sliceBetween(appJs, ["function esc(str) {"], "\n  }\n", "esc") + "\n  }\n";
  const fileUrlFn = sliceBetween(appJs, ["function fileUrl(shareId, fileId, download) {"], "\n  }\n", "fileUrl") + "\n  }\n";
  const md = sliceBetween(appJs, ["const MD_RASTER_IMAGE_EXT_RE", "function renderSafeMarkdown("], "function renderTablePreviewHtml(", "renderSafeMarkdown");
  const sandbox = { URL, module: { exports: {} } };
  vm.runInNewContext(`${escFn}\n${fileUrlFn}\n${md}\nmodule.exports = { renderSafeMarkdown };`, sandbox, { filename: "app-render-md.vm.js" });
  return sandbox.module.exports.renderSafeMarkdown;
}

const sanitizeDocxHtml = loadSanitizeDocxHtml();
const renderSafeMarkdown = loadRenderSafeMarkdown();

// ---- 通用 XSS 结构断言：逐个解析输出里的标签与属性 ----
const ALLOWED_IMG_ATTRS = new Set(["class", "src", "alt", "loading", "decoding", "referrerpolicy"]);
function parseTags(html) {
  const tags = [];
  const re = /<([a-zA-Z][a-zA-Z0-9]*)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  let m;
  while ((m = re.exec(html))) {
    const attrs = [];
    const ar = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let a;
    while ((a = ar.exec(m[2]))) attrs.push({ name: a[1].toLowerCase(), value: a[2] ?? a[3] ?? a[4] ?? "" });
    tags.push({ tag: m[1].toLowerCase(), attrs, raw: m[0] });
  }
  return tags;
}
const decodeAttr = (v) => v.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
function assertNoXss(html, { allowDataImages = false } = {}) {
  assert.ok(!/<\s*(script|iframe|object|embed|svg|style|link|meta|base|form)\b/i.test(html), `dangerous tag in: ${html}`);
  for (const t of parseTags(html)) {
    for (const { name, value } of t.attrs) {
      assert.ok(!/^on/.test(name), `event handler attribute ${name} in ${t.raw}`);
      assert.notEqual(name, "style", `style attribute in ${t.raw}`);
      assert.notEqual(name, "srcset", `srcset attribute in ${t.raw}`);
      const v = decodeAttr(value).replace(/[\u0000- ]+/g, "").toLowerCase();
      if (name === "src" || name === "href") {
        assert.ok(!/^(javascript|vbscript):/.test(v), `script URL in ${t.raw}`);
        assert.ok(!v.startsWith("data:text/html") && !v.startsWith("data:image/svg"), `dangerous data URI in ${t.raw}`);
        assert.ok(!v.includes("<") && !v.includes(">"), `markup smuggled into ${name}: ${t.raw}`);
      }
    }
    if (t.tag === "img") {
      for (const { name } of t.attrs) assert.ok(ALLOWED_IMG_ATTRS.has(name), `unexpected img attribute ${name} in ${t.raw}`);
      const src = decodeAttr((t.attrs.find((a) => a.name === "src") || { value: "" }).value);
      const ok =
        /^https?:\/\/[^\s"'<>]+$/.test(src) ||
        /^\/api\/shares\/[A-Za-z0-9_-]+\/files\/[A-Za-z0-9_-]+\?download=false$/.test(src) ||
        (allowDataImages && /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(src));
      assert.ok(ok, `img src not allowlisted: ${src.slice(0, 120)}`);
    }
  }
}
const imgTags = (html) => parseTags(html).filter((t) => t.tag === "img");
const attrOf = (t, n) => decodeAttr((t.attrs.find((a) => a.name === n) || { value: "" }).value);

// 真实栅格图片样本
const PNG = makeScenePng(24, 16);
const PNG_B64 = PNG.toString("base64");
const JPEG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]).toString("base64");
const GIF_B64 = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const WEBP_B64 = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x1a, 0, 0, 0]), Buffer.from("WEBPVP8L"), Buffer.from([0x0d, 0, 0, 0, 0x2f, 0, 0, 0, 0x10, 0x07, 0x10, 0x11, 0x11, 0x88, 0x88, 0xfe, 0x07, 0])]).toString("base64");
const SVG_B64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(1)</script></svg>').toString("base64");

// ========== 1. 网页卡片缩略图 iframe 沙箱 ==========
await check("Web card thumbnail iframe uses sandbox=\"allow-same-origin\" only (keeps SameSite=Lax cookies for /a/* relative images)", () => {
  const m = appJs.match(/<iframe class="stage-web-iframe"[^>]*>/);
  assert.ok(m, "stage-web-iframe template missing");
  const sb = m[0].match(/\bsandbox="([^"]*)"/);
  assert.ok(sb, "stage-web-iframe must keep a sandbox attribute");
  const tokens = sb[1].trim().split(/\s+/).filter(Boolean).sort();
  assert.deepEqual(tokens, ["allow-same-origin"], `stage-web-iframe sandbox must be exactly allow-same-origin, got "${sb[1]}"`);
});

await check("No iframe anywhere combines allow-scripts with allow-same-origin (sandbox escape red line)", () => {
  for (const src of [appJs, serverJs]) {
    for (const m of src.matchAll(/sandbox\s*=\s*["'`]([^"'`]*)["'`]/g)) {
      const t = m[1];
      assert.ok(!(t.includes("allow-scripts") && t.includes("allow-same-origin")), `sandbox="${t}" can remove its own sandbox`);
    }
  }
});

await check("Web card thumbnail keeps the fallback card when the no-script page renders nothing (pure JS mount point)", () => {
  const mount = sliceBetween(appJs, ["function mountWebCardThumb("], "\n  }\n", "mountWebCardThumb");
  assert.match(mount, /if \(webThumbHasVisibleContent\(iframe\)\) wrap\.classList\.add\("loaded"\);\s*else wrap\.classList\.add\("is-blank"\);/, "load handler must gate .loaded on real content");
  const fn = sliceBetween(appJs, ["function webThumbHasVisibleContent("], "\n  }\n", "webThumbHasVisibleContent") + "\n  }\n";
  const sandbox = { module: { exports: {} } };
  vm.runInNewContext(`${fn}\nmodule.exports = { webThumbHasVisibleContent };`, sandbox);
  const has = sandbox.module.exports.webThumbHasVisibleContent;
  const rect = (w, h) => () => ({ width: w, height: h });
  const el = (tagName, extra = {}) => ({ tagName, getBoundingClientRect: rect(200, 120), ...extra });
  const frame = (doc) => ({ contentDocument: doc });
  // 假 DOM 的 querySelectorAll 只按被测代码传入的标签选择器过滤，确保选择器本身（如是否包含 canvas）也被验证
  const htmlDoc = (innerText, media = []) => ({
    contentType: "text/html",
    body: {
      innerText,
      querySelectorAll: (sel) => {
        const tags = new Set(sel.split(",").map((s) => s.trim().toUpperCase()));
        return media.filter((m) => tags.has(m.tagName));
      },
    },
  });
  assert.equal(has(frame(htmlDoc("三亚旅行手册"))), true, "visible text");
  assert.equal(has(frame(htmlDoc(" \n\t ", [el("IMG", { complete: true, naturalWidth: 96 })]))), true, "loaded image");
  assert.equal(has(frame(htmlDoc("", [el("CANVAS")]))), false, "a canvas can never be drawn without scripts: keep the fallback");
  assert.equal(has(frame(htmlDoc("", [el("CANVAS"), el("SVG")]))), true, "canvas next to real static media still counts the media");
  assert.equal(has(frame(htmlDoc("  \n "))), false, "empty <div id=app> mount point");
  assert.equal(has(frame(htmlDoc("", [el("IMG", { complete: true, naturalWidth: 0 })]))), false, "broken image only");
  assert.equal(has(frame(htmlDoc("", [{ tagName: "SVG", getBoundingClientRect: rect(0, 0) }]))), false, "zero-size svg");
  assert.equal(has(frame({ contentType: "application/json", body: { innerText: '{"error":"auth_required"}', querySelectorAll: () => [] } })), false, "non-HTML (auth error JSON)");
  assert.equal(has(frame(null)), false, "inaccessible document");
  assert.equal(has({ get contentDocument() { throw new Error("SecurityError"); } }), false, "cross-origin access throws");
  const css = stylesCss.match(/\.stage-web-thumb\.is-blank \.stage-web-frame\s*\{([^}]*)\}/);
  assert.ok(css && /visibility:\s*hidden/.test(css[1]), "blank thumbnail frame must stay hidden");
});

// ========== 2. Markdown 预览图片 ==========
const shareCtx = {
  shareId: "share-md-1",
  files: [
    { id: "file-png-1", name: "cat.png", previewType: "image" },
    { id: "file-jpg-2", name: "my cat.JPG", previewType: "image" },
    { id: "file-svg-3", name: "logo.svg", previewType: "image" },
    { id: "file-md-4", name: "notes.md", previewType: "markdown" },
  ],
};

await check("Markdown ![alt](https://…) renders a lazy, no-referrer, responsive <img>", () => {
  const html = renderSafeMarkdown("# 封面\n\n![家庭照片](https://cdn.example.com/a/b.png)", shareCtx);
  const imgs = imgTags(html);
  assert.equal(imgs.length, 1, html);
  assert.equal(attrOf(imgs[0], "src"), "https://cdn.example.com/a/b.png");
  assert.equal(attrOf(imgs[0], "alt"), "家庭照片");
  assert.equal(attrOf(imgs[0], "loading"), "lazy");
  assert.equal(attrOf(imgs[0], "referrerpolicy"), "no-referrer");
  assertNoXss(html);
});

await check("Markdown http:// image and title syntax are supported", () => {
  const html = renderSafeMarkdown('![a](http://img.example.org/x.jpg "标题")', shareCtx);
  const imgs = imgTags(html);
  assert.equal(imgs.length, 1, html);
  assert.equal(attrOf(imgs[0], "src"), "http://img.example.org/x.jpg");
  assertNoXss(html);
});

await check("Markdown linked image [![alt](img)](link) nests <img> inside <a>", () => {
  const html = renderSafeMarkdown("[![徽章](https://img.example.com/badge.png)](https://example.com/docs)", shareCtx);
  assert.match(html, /<a href="https:\/\/example\.com\/docs" target="_blank" rel="noopener noreferrer"><img class="preview-md-img" src="https:\/\/img\.example\.com\/badge\.png"[^>]*><\/a>/, html);
  assertNoXss(html);
});

await check("Markdown relative image maps to the same share's authenticated same-origin file URL", () => {
  const html = renderSafeMarkdown("![猫](./photos/cat.png)\n\n![编码](my%20cat.jpg?v=2#x)", shareCtx);
  const srcs = imgTags(html).map((t) => attrOf(t, "src"));
  assert.deepEqual(srcs, ["/api/shares/share-md-1/files/file-png-1?download=false", "/api/shares/share-md-1/files/file-jpg-2?download=false"], html);
  assertNoXss(html);
});

await check("Markdown keeps code spans literal and ordinary links / bold working", () => {
  const html = renderSafeMarkdown("用 `![x](https://a.example.com/x.png)` 写图片，**加粗** [链接](https://example.com)", shareCtx);
  assert.equal(imgTags(html).length, 0, html);
  assert.ok(html.includes("<code>![x](https://a.example.com/x.png)</code>"), html);
  assert.ok(html.includes("<strong>加粗</strong>") && html.includes('<a href="https://example.com"'), html);
});

const MD_ATTACKS = [
  "![x](javascript:alert(1))",
  "![x](JaVaScRiPt:alert(document.cookie))",
  "![x](vbscript:msgbox(1))",
  "![x](data:text/html,<script>alert(1)</script>)",
  "![x](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)",
  `![x](data:image/svg+xml;base64,${SVG_B64})`,
  `![x](data:image/png;base64,${PNG_B64})`,
  "![x](//evil.example/track.png)",
  "![x](https://user:pw@evil.example/a.png)",
  '![x](https://a.example.com/x.png"onerror="alert(1))',
  "![x](https://a.example.com/x.png'onerror='alert(1))",
  '![" onerror="alert(1)](https://a.example.com/x.png)',
  "![<img src=x onerror=alert(1)>](https://a.example.com/x.png)",
  "![x](&#106;avascript:alert(1))",
  "![x](java&#x09;script:alert(1))",
  "![x](../../etc/passwd.png)",
  "![x](./logo.svg)",
  "![x](notes.md)",
  "![x](missing.png)",
  "[a](https://x.example.com/![b](https://y.example.com/y.png))",
  "[![x](javascript:alert(1))](javascript:alert(2))",
  "![x](https://a.example.com/\\u0000.png)",
  "\u00000\u0000 forged slot",
];
await check(`Markdown rejects ${MD_ATTACKS.length} XSS / scheme / SVG / tracking / traversal payloads`, () => {
  for (const md of MD_ATTACKS) {
    const html = renderSafeMarkdown(md, shareCtx);
    assertNoXss(html);
    assert.ok(!html.includes("\u0000"), `placeholder leaked: ${md}`);
    for (const t of imgTags(html)) {
      const src = attrOf(t, "src");
      assert.ok(!/evil|javascript|data:/i.test(src), `unsafe src survived for ${md}: ${src}`);
      if (src.startsWith("/api/shares/")) assert.ok(/file-png-1|file-jpg-2/.test(src), `non-image share file mapped for ${md}`);
    }
  }
});

await check("Markdown relative images need a share context (no context => not rendered)", () => {
  const html = renderSafeMarkdown("![猫](cat.png)");
  assert.equal(imgTags(html).length, 0, html);
  assert.ok(html.includes("preview-md-img-blocked"), html);
});

await check("Markdown relative images never guess between ambiguous same-name / case-only candidates", () => {
  const ctx = {
    shareId: "share-amb-1",
    files: [
      { id: "f-a-fig", name: "a/fig.png", previewType: "image" },
      { id: "f-b-fig", name: "b/fig.png", previewType: "image" },
      { id: "f-Up", name: "Fig2.png", previewType: "image" },
      { id: "f-UP", name: "FIG2.png", previewType: "image" },
      { id: "f-solo", name: "photos/Beach.PNG", previewType: "image" },
    ],
  };
  const srcOf = (md) => imgTags(renderSafeMarkdown(md, ctx)).map((t) => attrOf(t, "src"));
  // 精确路径优先，即使文件名有重名
  assert.deepEqual(srcOf("![a](a/fig.png)"), ["/api/shares/share-amb-1/files/f-a-fig?download=false"]);
  assert.deepEqual(srcOf("![b](./b/fig.png)"), ["/api/shares/share-amb-1/files/f-b-fig?download=false"]);
  assert.deepEqual(srcOf("![x](Fig2.png)"), ["/api/shares/share-amb-1/files/f-Up?download=false"]);
  // 仅文件名 / 仅大小写不同且候选不唯一：未解析，绝不取第一个
  assert.deepEqual(srcOf("![x](fig.png)"), [], "basename fallback with 2 candidates must not resolve");
  assert.deepEqual(srcOf("![x](c/fig.png)"), [], "different folder + ambiguous basename must not resolve");
  assert.deepEqual(srcOf("![x](fig2.png)"), [], "case-insensitive fallback with 2 candidates must not resolve");
  assert.ok(renderSafeMarkdown("![歧义](fig.png)", ctx).includes("[图片：歧义]"));
  // 唯一候选时回退仍然可用
  assert.deepEqual(srcOf("![x](beach.png)"), ["/api/shares/share-amb-1/files/f-solo?download=false"]);
  assert.deepEqual(srcOf("![x](PHOTOS/beach.png)"), ["/api/shares/share-amb-1/files/f-solo?download=false"]);
});

await check("Markdown image/link targets support balanced (nested) parentheses", () => {
  const ctx = {
    shareId: "share-paren-1",
    files: [
      { id: "f-p1", name: "photo(1).jpg", previewType: "image" },
      { id: "f-p2", name: "fig.png", previewType: "image" },
      { id: "f-p3", name: "plan (v2) (final).png", previewType: "image" },
    ],
  };
  let html = renderSafeMarkdown("![照片](photo(1).jpg) 之后", ctx);
  assert.deepEqual(imgTags(html).map((t) => attrOf(t, "src")), ["/api/shares/share-paren-1/files/f-p1?download=false"], html);
  assert.ok(html.endsWith(" 之后</p>"), html);
  html = renderSafeMarkdown("[![地图](fig.png)](https://example.com/trip_(day1)) 完", ctx);
  assert.match(html, /<a href="https:\/\/example\.com\/trip_\(day1\)" target="_blank" rel="noopener noreferrer"><img class="preview-md-img" src="\/api\/shares\/share-paren-1\/files\/f-p2\?download=false"[^>]*><\/a> 完<\/p>$/, html);
  html = renderSafeMarkdown("![v](plan%20(v2)%20(final).png) [w](https://en.example.org/wiki/A_(b_(c)))", ctx);
  assert.equal(attrOf(imgTags(html)[0], "src"), "/api/shares/share-paren-1/files/f-p3?download=false", html);
  assert.ok(html.includes('<a href="https://en.example.org/wiki/A_(b_(c))"'), html);
  html = renderSafeMarkdown('![t](https://img.example.com/x_(1).png "标题 (说明)")', ctx);
  assert.equal(attrOf(imgTags(html)[0], "src"), "https://img.example.com/x_(1).png", html);
  assertNoXss(html);
});

await check("Markdown keeps the full original text when brackets / parentheses do not pair up", () => {
  const ctx = { shareId: "s", files: [{ id: "f1", name: "photo(1).jpg", previewType: "image" }] };
  const cases = [
    ["![照片](photo(1).jpg", "![照片](photo(1).jpg"],
    ["![照片](photo(1.jpg)", "![照片](photo(1.jpg)"],
    ["[链接](https://example.com/a_(b", "[链接](https://example.com/a_(b"],
    ["[未闭合 ![x](photo(1).jpg) 尾巴", "[未闭合 "],
    ["(see [a](https://example.com/x)) 末尾)", "(see "],
  ];
  for (const [md, prefix] of cases) {
    const html = renderSafeMarkdown(md, ctx);
    const text = html.replace(/<img[^>]*>/g, "").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&");
    assert.ok(text.startsWith(prefix), `prefix lost for ${md}: ${html}`);
    assert.ok(text.endsWith(md.slice(-2)), `trailing characters lost for ${md}: ${html}`);
    assertNoXss(html);
  }
  assert.equal(renderSafeMarkdown("![照片](photo(1).jpg", ctx), "<p>![照片](photo(1).jpg</p>");
  assert.ok(renderSafeMarkdown("(see [a](https://example.com/x)) 末尾)", ctx).endsWith('<a href="https://example.com/x" target="_blank" rel="noopener noreferrer">a</a>) 末尾)</p>'));
});

await check("Markdown linked image whose outer link target does not close is kept verbatim (no half-rendered <img>)", () => {
  const ctx = { shareId: "s", files: [{ id: "f-fig", name: "fig.png", previewType: "image" }] };
  const md = "[![map](fig.png)](https://example.com/trip_(day1)";
  assert.equal(renderSafeMarkdown(md, ctx), "<p>[![map](fig.png)](https://example.com/trip_(day1)</p>");
  // 外层地址不安全时同样整段保留原文，不渲染内层图片
  assert.equal(
    renderSafeMarkdown("[![map](fig.png)](javascript:alert(1)) 后文", ctx),
    "<p>[![map](fig.png)](javascript:alert(1)) 后文</p>"
  );
  // 非链接语法的方括号（后面没有括号）不受影响：内部图片照常渲染
  assert.equal(imgTags(renderSafeMarkdown("[见图 ![map](fig.png)] 说明", ctx)).length, 1);
});

await check("Markdown links whose http(s) URL contains a single quote render (O'Reilly) with strict attribute escaping", () => {
  const html = renderSafeMarkdown("[article](https://example.com/O'Reilly) 与 **[书](https://books.example.com/it's-new?q='x')**");
  assert.ok(html.includes(`<a href="https://example.com/O&#39;Reilly" target="_blank" rel="noopener noreferrer">article</a>`), html);
  assert.ok(html.includes(`<strong><a href="https://books.example.com/it&#39;s-new?q=&#39;x&#39;" target="_blank" rel="noopener noreferrer">书</a></strong>`), html);
  for (const t of parseTags(html).filter((x) => x.tag === "a")) {
    assert.deepEqual(t.attrs.map((a) => a.name), ["href", "target", "rel"], `quote must not break out of href: ${t.raw}`);
  }
  // 双引号、尖括号、空白仍然拒绝，不能借链接地址逃逸属性
  for (const md of [`[x](https://e.example.com/a"onmouseover="alert(1))`, "[x](https://e.example.com/<script>)", "[x](https://e.example.com/a b)"]) {
    const out = renderSafeMarkdown(md);
    assert.equal(parseTags(out).filter((x) => x.tag === "a").length, 0, out);
    assertNoXss(out);
  }
  assertNoXss(html);
});

// ========== 3. DOCX 预览内嵌图片 ==========
await check("DOCX keeps png/jpeg/gif/webp base64 images with only src/alt (+lazy) attributes", () => {
  const html = sanitizeDocxHtml(
    `<p>图1</p><img src="data:image/png;base64,${PNG_B64}" alt="封面" />` +
      `<p><img alt="J" src="data:image/jpeg;base64,${JPEG_B64}"><img src="data:image/gif;base64,${GIF_B64}"><img src='data:image/webp;base64,${WEBP_B64}'></p>`
  );
  const imgs = imgTags(html);
  assert.deepEqual(imgs.map((t) => attrOf(t, "src").slice(0, 22)), ["data:image/png;base64,", "data:image/jpeg;base64", "data:image/gif;base64,", "data:image/webp;base64"], html.slice(0, 400));
  assert.equal(attrOf(imgs[0], "src"), `data:image/png;base64,${PNG_B64}`);
  assert.equal(attrOf(imgs[0], "alt"), "封面");
  assertNoXss(html, { allowDataImages: true });
});

await check("DOCX image MIME is re-derived from magic bytes (jpg label on PNG bytes -> png)", () => {
  const html = sanitizeDocxHtml(`<img src="data:image/jpg;base64,${PNG_B64}">`);
  assert.equal(attrOf(imgTags(html)[0] || { attrs: [] }, "src"), `data:image/png;base64,${PNG_B64}`, html);
});

await check("DOCX real mammoth conversion keeps the embedded PNG and drops the embedded SVG", async () => {
  const docx = makeDocx([
    { text: "家庭旅行计划" },
    { image: PNG, ext: "png", alt: "海边合照 \"<b>\"" },
    { image: Buffer.from(Buffer.from(SVG_B64, "base64")), ext: "svg", alt: "svg" },
  ]);
  const result = await mammoth.convertToHtml({ buffer: docx });
  assert.ok(/data:image\/png;base64/.test(result.value), `mammoth did not inline the PNG: ${result.value.slice(0, 200)}`);
  const html = sanitizeDocxHtml(result.value);
  const imgs = imgTags(html);
  assert.equal(imgs.length, 1, html.slice(0, 400));
  assert.equal(attrOf(imgs[0], "src"), `data:image/png;base64,${PNG_B64}`);
  assert.equal(attrOf(imgs[0], "alt"), '海边合照 "<b>"');
  assert.ok(html.includes("家庭旅行计划"));
  assertNoXss(html, { allowDataImages: true });
});

const VALID = `data:image/png;base64,${PNG_B64}`;
const DOCX_ATTACKS = [
  `<img src="data:image/svg+xml;base64,${SVG_B64}">`,
  `<img src="data:image/svg+xml,<svg onload=alert(1)>">`,
  `<img src="https://tracker.example/pixel.png">`,
  `<img src="http://metadata.internal.example/latest/meta-data">`,
  `<img src="//evil.example/p.png">`,
  `<img src="javascript:alert(1)">`,
  `<img src="data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==">`,
  `<img src="data:image/png;base64,@@@notbase64@@@">`,
  `<img src="data:image/png;base64,${PNG_B64.slice(0, -1)}">`,
  `<img src="data:image/png;base64, ${PNG_B64}">`,
  `<img src="data:image/png;base64,${Buffer.from("<svg onload=alert(1)></svg>....").toString("base64")}">`,
  `<img src="data:image/bmp;base64,Qk0eAAAAAAAAABoAAAAMAAAAAQABAAEAGAAAAP8A">`,
  `<img src=${VALID}>`,
  `<img src="${VALID}" onerror="alert(1)" style="position:fixed;inset:0" width="9999">`,
  `<img src="${VALID}"/onerror=alert(1)>`,
  `<img alt="x src='${VALID}'" src="https://evil.example/p.png">`,
  `<img src="${VALID}" alt="&quot; onerror=&quot;alert(1)" >`,
  `<img src="${VALID}" alt='"><script>alert(1)</script>'>`,
  `<IMG SRC="JaVaScRiPt:alert(1)">`,
  `<img srcset="https://evil.example/a.png 1x" src="${VALID}">`,
  `<p>\u0000DOCXIMG0\u0000</p><img src="https://evil.example/a.png">`,
  `<a href="javascript:alert(1)">x</a><a href="data:text/html,hi">y</a>`,
  `<svg><image href="https://evil.example/a.png"/></svg><script>alert(1)</script>`,
  `<object data="${VALID}"></object><iframe src="${VALID}"></iframe>`,
];
await check(`DOCX rejects ${DOCX_ATTACKS.length} SVG / external / malformed / handler / attribute-escape payloads`, () => {
  for (const raw of DOCX_ATTACKS) {
    const html = sanitizeDocxHtml(raw);
    assertNoXss(html, { allowDataImages: true });
    assert.ok(!/evil|tracker|metadata\.internal|svg\+xml|javascript:/i.test(html), `unsafe URL survived: ${raw.slice(0, 120)} => ${html.slice(0, 160)}`);
    for (const t of imgTags(html)) assert.equal(attrOf(t, "src"), VALID, `only the exact validated PNG may survive: ${raw.slice(0, 120)}`);
    assert.ok(!html.includes("\u0000"), "placeholder leaked");
  }
});

// 合法、4 字节对齐的大图样本：PNG 文件头 + 填充，确保只会被大小上限拦截，而不是被对齐 / 魔数检查拦截。
const bigPngB64 = (decodedBytes) => Buffer.concat([PNG, Buffer.alloc(decodedBytes - PNG.length)]).toString("base64");
const MB = 1024 * 1024;

await check("DOCX single-image cap: an aligned, valid 8 MB+ PNG is omitted by the size limit and counted (not silently dropped)", () => {
  const b64 = bigPngB64(Math.ceil((8 * MB) / 4) * 3 + 3);
  assert.equal(b64.length % 4, 0, "oversize sample must be 4-char aligned");
  assert.ok(b64.length > 8 * MB, `oversize sample must exceed 8 MB of base64 (${b64.length})`);
  assert.match(`data:image/png;base64,${b64}`, /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/, "oversize sample must be well-formed base64");
  const stats = {};
  const html = sanitizeDocxHtml(`<p>前</p><img src="data:image/png;base64,${b64}"><img src="${VALID}"><p>后</p>`, stats);
  assert.equal(imgTags(html).length, 1, "only the small image is kept");
  assert.deepEqual({ ...stats }, { keptImages: 1, omittedImages: 1, blockedImages: 0 });
  // 恰好 8 MB 的图片仍可内嵌（上限是 >8 MB 才省略）
  const edge = bigPngB64((8 * MB) / 4 * 3);
  assert.equal(edge.length, 8 * MB);
  const edgeStats = {};
  assert.equal(imgTags(sanitizeDocxHtml(`<img src="data:image/png;base64,${edge}">`, edgeStats)).length, 1, "an exactly-8 MB image is kept");
  assert.equal(edgeStats.omittedImages, 0);
});

await check("DOCX cumulative cap: images beyond 32 MB total are omitted and counted, smaller later images still fit", () => {
  const seven = bigPngB64(Math.floor((7 * MB) / 4) * 3);
  assert.ok(seven.length <= 8 * MB && seven.length % 4 === 0);
  const stats = {};
  const html = sanitizeDocxHtml(
    Array.from({ length: 5 }, () => `<img src="data:image/png;base64,${seven}">`).join("") + `<img src="${VALID}">`,
    stats
  );
  assert.equal(imgTags(html).length, 5, "4 × 7 MB fit under 32 MB, the 5th is omitted, the small one still fits");
  assert.deepEqual({ ...stats }, { keptImages: 5, omittedImages: 1, blockedImages: 0 });
});

await check("DOCX count cap: at most 300 images are inlined and the other 20 are reported as omitted", () => {
  const stats = {};
  const many = sanitizeDocxHtml(Array.from({ length: 320 }, () => `<img src="${VALID}">`).join(""), stats);
  assert.equal(imgTags(many).length, 300, "image count must be capped at 300");
  assert.deepEqual({ ...stats }, { keptImages: 300, omittedImages: 20, blockedImages: 0 });
});

await check("DOCX unsupported/unsafe images are counted as blocked (SVG, external, malformed)", () => {
  const stats = {};
  sanitizeDocxHtml(
    `<img src="data:image/svg+xml;base64,${SVG_B64}"><img src="https://tracker.example/p.png"><img src="data:image/png;base64,@@"><img src="data:image/x-emf;base64,AQAAAA=="><img src="${VALID}">`,
    stats
  );
  assert.deepEqual({ ...stats }, { keptImages: 1, omittedImages: 0, blockedImages: 4 });
});

await check("DOCX preview API returns omittedImages / blockedImages next to the sanitized html", () => {
  const route = serverJs.slice(serverJs.indexOf('if (previewType === "docx") {'), serverJs.indexOf('if (previewType === "xlsx") {'));
  assert.match(route, /sanitizeDocxHtml\(result\.value \|\| "", imageStats\)/);
  assert.match(route, /omittedImages: imageStats\.omittedImages/);
  assert.match(route, /blockedImages: imageStats\.blockedImages/);
});

await check("DOCX preview shows a clear notice when images were omitted or blocked (never silently blank)", () => {
  const fn = sliceBetween(appJs, ["function renderDocxImageNotice("], "\n  }\n", "renderDocxImageNotice") + "\n  }\n";
  const escFn = sliceBetween(appJs, ["function esc(str) {"], "\n  }\n", "esc") + "\n  }\n";
  const sandbox = { module: { exports: {} }, icon: () => "<svg></svg>" };
  vm.runInNewContext(`${escFn}\n${fn}\nmodule.exports = { renderDocxImageNotice };`, sandbox);
  const notice = sandbox.module.exports.renderDocxImageNotice;
  assert.equal(notice({ html: "<p>x</p>" }), "");
  assert.equal(notice({ omittedImages: 0, blockedImages: 0 }), "");
  const both = notice({ omittedImages: 3, blockedImages: 2 });
  assert.match(both, /class="preview-img-notice" role="status"/);
  assert.ok(both.includes("另有 3 张图片过大或超出数量上限，未内嵌预览，可下载原文件查看"), both);
  assert.ok(both.includes("2 张图片格式不支持在线预览"), both);
  assert.ok(!notice({ omittedImages: "<img src=x onerror=alert(1)>" }).includes("<img"), "notice must not echo untrusted markup");
  assert.match(appJs, /\$\{renderDocxImageNotice\(dp\.data\)\}\s*<div class="preview-doc">/, "notice must render above the DOCX preview body");
});

await check("DOCX legacy sanitizer behaviour preserved (scripts removed, unsafe hrefs neutralised, tables kept)", () => {
  const html = sanitizeDocxHtml(`<p onclick="x()">hi<script>alert(1)</script></p><a href="javascript:alert(1)">a</a><a href="https://example.com/x">b</a><table><tr><td colspan="2">c</td></tr></table>`);
  assert.equal(html, `<p>hi</p><a href="#" target="_blank" rel="noopener noreferrer">a</a><a href="https://example.com/x" target="_blank" rel="noopener noreferrer">b</a><table><tr><td colspan="2">c</td></tr></table>`);
});

// ========== 4. 样式：预览图片自适应，手机端不撑破 ==========
await check("Preview images are responsive in .preview-doc (max-width:100%; height:auto)", () => {
  const m = stylesCss.match(/\.preview-doc img\s*\{([^}]*)\}/);
  assert.ok(m, ".preview-doc img rule missing");
  assert.match(m[1], /max-width:\s*100%/);
  assert.match(m[1], /height:\s*auto/);
  assert.match(m[1], /border-radius:/);
});

console.log(`=== Preview images: ${passed} passed, ${failures.length} failed ===`);
if (failures.length) {
  process.exitCode = 1;
}
