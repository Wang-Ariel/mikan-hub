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

await check("DOCX image limits: oversize single image and per-document count are capped", () => {
  const big = "A".repeat(8 * 1024 * 1024 + 4);
  const bigHtml = sanitizeDocxHtml(`<img src="data:image/png;base64,iVBORw0KGgo${big}">`);
  assert.equal(imgTags(bigHtml).length, 0, "oversize image must be dropped");
  const many = sanitizeDocxHtml(Array.from({ length: 320 }, () => `<img src="${VALID}">`).join(""));
  assert.equal(imgTags(many).length, 300, "image count must be capped at 300");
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
