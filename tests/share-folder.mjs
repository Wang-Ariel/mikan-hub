// 文件共享上传文件夹并保留目录：路径规范化（前后端一致）、草稿去重/垃圾文件过滤、forward_auth 拦截非法路径、
// 真实上传链路（Caddy 等价代理 -> Pingvin 模拟上游）、ZIP 目录还原、可见性隔离与平铺分享向后兼容。
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { startFixtureServer, startCaddyEquivalentProxy, readZipArchive, buildZipArchive } from "./fixture-server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);
const sharePaths = require("../family-hub/share-paths.js");
let passed = 0;
const ok = (label) => {
  passed++;
  console.log(`  [PASS] ${label}`);
};

// ---------- app.js 中的同名纯函数（vm 抽取） ----------
function loadAppFolderHelpers() {
  const src = fs.readFileSync(path.join(ROOT, "family-hub/public/app.js"), "utf8");
  const slice = (from, to) => {
    const a = src.indexOf(from);
    const b = src.indexOf(to, a);
    assert.ok(a > 0 && b > a, `app.js marker missing: ${from}`);
    return src.slice(a, b);
  };
  const code =
    slice("  // === Folder uploads: keep each file's relative path", "  function readFileEntry(") +
    slice("  // Groups the draft into top-level folders", "  function isShareFolderOpen(") +
    "\n({ normalizeShareRelPath, planUploadEntries, groupUploadDraft, buildShareFileTree, shareFolderSummary, uploadRelPaths, getUploadRelPath, sanitizeUploadLeafName, isJunkUploadPath });";
  return vm.runInNewContext(code, {
    IS_ANDROID_APP: false,
    document: { createElement: () => ({}) },
    Date,
  });
}
const app = loadAppFolderHelpers();
// vm results live in another realm: compare them as plain JSON.
const J = (x) => JSON.parse(JSON.stringify(x));

const VALID = [
  "a.txt",
  "旅行/照片/海边.jpg",
  "Trip 2026/Day 1/notes (final).md",
  "a..b/c...d.txt",
  ".env",
  "folder/.hidden/x",
  "x".repeat(255),
  Array.from({ length: 32 }, (_, i) => `d${i}`).join("/"),
  "C:file.txt",
  "dir/C:",
  "名字 带 空格/文件.txt",
];
const INVALID = [
  ["", "empty"],
  ["../etc/passwd", "dot_segment"],
  ["a/../b", "dot_segment"],
  ["./a", "dot_segment"],
  ["a/.", "dot_segment"],
  ["..", "dot_segment"],
  ["/foo", "absolute"],
  ["//server/share/x", "absolute"],
  ["a//b", "empty_segment"],
  ["a/", "empty_segment"],
  ["C:/Windows/x", "drive_letter"],
  ["a\\b.txt", "backslash"],
  ["..\\..\\x", "backslash"],
  ["a\u0000b", "control_char"],
  ["a/b\nc", "control_char"],
  ["a\u007f", "control_char"],
  [Array.from({ length: 33 }, (_, i) => `d${i}`).join("/"), "too_deep"],
  ["x".repeat(256), "segment_too_long"],
  [Array(5).fill("x".repeat(250)).join("/"), "too_long"],
];

{
  for (const v of VALID) {
    const r = sharePaths.normalizeShareRelPath(v);
    assert.equal(r.ok, true, `should accept ${JSON.stringify(v)}: ${r.error}`);
    assert.equal(r.path, v);
  }
  const nested = sharePaths.normalizeShareRelPath("旅行/照片/海边.jpg");
  assert.deepEqual([nested.dir, nested.base, nested.segments.length], ["旅行/照片", "海边.jpg", 3]);
  for (const [v, err] of INVALID) {
    const r = sharePaths.normalizeShareRelPath(v);
    assert.equal(r.ok, false, `should reject ${JSON.stringify(v)}`);
    assert.equal(r.error, err, `reject reason for ${JSON.stringify(v)}`);
  }
  assert.equal(sharePaths.normalizeShareRelPath(null).ok, false);
  assert.equal(sharePaths.normalizeShareRelPath(42).ok, false);
  ok("share-paths：合法相对路径原样保留；穿越、绝对路径、空段、反斜杠、盘符、控制字符、超深超长全部拒绝");
}

{
  for (const v of [...VALID, ...INVALID.map((x) => x[0]), null, 7, "a/b/./c", "a/\u0001"]) {
    const s = sharePaths.normalizeShareRelPath(v);
    const c = app.normalizeShareRelPath(v);
    assert.deepEqual(JSON.parse(JSON.stringify(c)), JSON.parse(JSON.stringify(s)), `client/server parity for ${JSON.stringify(v)}`);
  }
  ok("前后端双重校验：app.js normalizeShareRelPath 与 share-paths.js 对同一语料结果完全一致");
}

{
  const enc = (n) => `/api/shares/sid/files?name=${encodeURIComponent(n)}&chunkIndex=0&totalChunks=1`;
  assert.deepEqual(sharePaths.validateShareUploadUri(enc("旅行/照片/a.jpg")), { ok: true, name: "旅行/照片/a.jpg" });
  assert.deepEqual(sharePaths.validateShareUploadUri("/api/shares/sid/files?name=a+b.txt&chunkIndex=0"), { ok: true, name: "a b.txt" });
  assert.deepEqual(sharePaths.validateShareUploadUri("/api/shares/sid/files"), { ok: true, name: null });
  assert.equal(sharePaths.validateShareUploadUri(enc("../etc/passwd")).error, "dot_segment");
  assert.equal(sharePaths.validateShareUploadUri("/api/shares/sid/files?name=..%2Fetc%2Fpasswd").error, "dot_segment");
  assert.equal(sharePaths.validateShareUploadUri("/api/shares/sid/files?name=%2Ffoo").error, "absolute");
  assert.equal(sharePaths.validateShareUploadUri("/api/shares/sid/files?name=a%00b").error, "control_char");
  assert.equal(sharePaths.validateShareUploadUri("/api/shares/sid/files?name=").error, "empty");
  assert.equal(sharePaths.validateShareUploadUri("/api/shares/sid/files?name=a&name=b").error, "duplicate_name");
  ok("forward_auth URI 解析：编码后的 ../、/、%00、空名与重复 name 参数一律拒绝，合法中文路径解码通过");
}

// ---------- 草稿规划：垃圾文件、重名、根目录冲突、展平 ----------
{
  const mk = (name, size = 3) => ({ name, size });
  const entries = [
    { file: mk("a.txt"), relPath: "旅行/a.txt" },
    { file: mk(".DS_Store"), relPath: "旅行/.DS_Store" },
    { file: mk("Thumbs.db"), relPath: "旅行/照片/Thumbs.db" },
    { file: mk("desktop.ini"), relPath: "旅行/desktop.ini" },
    { file: mk("._海边.jpg"), relPath: "旅行/照片/._海边.jpg" },
    { file: mk("x.jpg"), relPath: "旅行/__MACOSX/x.jpg" },
    { file: mk("海边.jpg"), relPath: "旅行/照片/海边.jpg" },
    { file: mk("evil"), relPath: "旅行/../evil" },
  ];
  const plan = app.planUploadEntries(entries, [], {});
  assert.deepEqual(J(plan.accepted.map((e) => e.path)), ["旅行/a.txt", "旅行/照片/海边.jpg"]);
  assert.equal(plan.junk, 5);
  assert.equal(plan.invalid, 1);
  ok("草稿规划：过滤 .DS_Store / Thumbs.db / desktop.ini / ._* / __MACOSX，含 .. 的路径直接丢弃");

  const existing = [mk("旅行"), mk("Readme.md")];
  const plan2 = app.planUploadEntries(
    [
      { file: mk("a.txt"), relPath: "旅行/a.txt" },
      { file: mk("b.txt"), relPath: "旅行/sub/b.txt" },
      { file: mk("README.md"), relPath: "" },
      { file: mk("README.md"), relPath: "" },
    ],
    existing,
    {}
  );
  assert.deepEqual(J(plan2.accepted.map((e) => e.path)), ["旅行 (2)/a.txt", "旅行 (2)/sub/b.txt", "README (2).md", "README (3).md"]);
  ok("重名处理：与已有文件同名的文件夹整体改名「旅行 (2)」，同名文件（大小写不敏感）依次改名 (2)/(3)");

  const dupFolder = app.planUploadEntries([{ file: mk("a.txt"), relPath: "A/a.txt" }, { file: mk("A.TXT"), relPath: "A/A.TXT" }], [], {});
  assert.deepEqual(J(dupFolder.accepted.map((e) => e.path)), ["A/a.txt", "A/A (2).TXT"]);
  const flat = app.planUploadEntries([{ file: mk("p.jpg"), relPath: "相册/2026/p.jpg" }, { file: mk("p.jpg"), relPath: "相册/2025/p.jpg" }], [], { flatten: true });
  assert.deepEqual(J(flat.accepted.map((e) => e.path)), ["p.jpg", "p (2).jpg"]);
  assert.equal(app.sanitizeUploadLeafName("a\\b/c\u0001.txt"), "a_b_c_.txt");
  assert.equal(app.sanitizeUploadLeafName(".."), "file");
  assert.equal(app.sanitizeUploadLeafName("x".repeat(300) + ".pdf").length, 255);
  ok("ZIP 解压大小写冲突改名、云相册展平目录去重、平铺文件名清洗（反斜杠/控制字符/超长）不再被拒");

  const files = [mk("1"), mk("2"), mk("3"), mk("4")];
  app.uploadRelPaths.set(files[0], "旅行/a.txt");
  app.uploadRelPaths.set(files[1], "旅行/照片/b.jpg");
  app.uploadRelPaths.set(files[3], "工作/c.md");
  const rows = app.groupUploadDraft(files);
  assert.deepEqual(
    JSON.parse(JSON.stringify(rows.map((r) => (r.kind === "folder" ? [r.kind, r.name, r.count] : [r.kind, r.name, r.idx])))),
    [["folder", "旅行", 2], ["file", "3", 2], ["folder", "工作", 1]]
  );
  ok("上传草稿按顶层文件夹聚合为一行（文件数 / 大小），平铺文件保持逐个展示");
}

// ---------- 目录树 ----------
{
  assert.equal(app.buildShareFileTree([{ id: "1", name: "a.txt", size: 1 }, { id: "2", name: "b.txt", size: 2 }]), null);
  assert.equal(app.buildShareFileTree([{ id: "1", name: "../x", size: 1 }]), null, "非法旧文件名按平铺展示");
  const tree = app.buildShareFileTree([
    { id: "1", name: "旅行/照片/海边.jpg", size: 10 },
    { id: "2", name: "旅行/行程.md", size: 5 },
    { id: "3", name: "旅行/照片/夜景/灯塔.png", size: 7 },
    { id: "4", name: "说明.txt", size: 1 },
  ]);
  const trip = tree.dirs.get("旅行");
  assert.equal(trip.count, 3);
  assert.equal(trip.size, 22);
  assert.equal(trip.dirs.get("照片").dirs.get("夜景").files[0].baseName, "灯塔.png");
  assert.deepEqual(J(tree.files.map((f) => f.baseName)), ["说明.txt"]);
  const sum = app.shareFolderSummary({ itemType: "share", files: [{ id: "1", name: "旅行/a", size: 1 }] });
  assert.equal(sum.rootName, "旅行");
  assert.equal(app.shareFolderSummary({ itemType: "share", files: [{ id: "1", name: "a", size: 1 }] }), null);
  ok("目录树：按层级聚合文件数与大小，根目录散文件保留，平铺 / 非法旧名分享返回 null 走原列表");
}

// ---------- ZIP 读写工具自检（与 archiver 的条目名清洗一致） ----------
{
  const zip = buildZipArchive([
    { name: "旅行/照片/海边.jpg", data: Buffer.from([1, 2, 3]) },
    { name: "../../escape.txt", data: Buffer.from("x") },
  ]);
  const back = readZipArchive(zip);
  assert.deepEqual(back.map((e) => e.name), ["旅行/照片/海边.jpg", "escape.txt"]);
  assert.deepEqual([...back[0].data], [1, 2, 3]);
  ok("模拟上游 ZIP：UTF-8 条目名、deflate 往返一致，前导 ../ 按 archiver 规则剥离");
}

// ---------- 真实链路：Caddy 等价代理 -> forward_auth -> Pingvin 模拟上游 ----------
const ctx = await startFixtureServer();
const proxy = await startCaddyEquivalentProxy(ctx);
try {
  const attempt = () => `u_${crypto.randomBytes(12).toString("hex")}`;
  async function createDraft(sid, cookie, name) {
    const attemptId = attempt();
    const r = await fetch(`${proxy.url}/api/family/shares/${sid}/draft`, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json", "X-Upload-Attempt-Id": attemptId },
      body: JSON.stringify({ attemptId, expiration: "never", recipients: [], security: {}, name }),
    });
    assert.equal(r.status, 201, `draft ${sid}: ${await r.clone().text()}`);
    return attemptId;
  }
  async function uploadFile(sid, cookie, name, data) {
    const q = new URLSearchParams({ name, chunkIndex: "0", totalChunks: "1" });
    return fetch(`${proxy.url}/api/shares/${sid}/files?${q}`, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/octet-stream" },
      body: data,
    });
  }
  async function finish(sid, cookie, attemptId, visibility) {
    const c = await fetch(`${proxy.url}/api/shares/${sid}/complete`, { method: "POST", headers: { Cookie: cookie } });
    assert.ok(c.ok, `complete ${sid}: ${c.status}`);
    const s = await fetch(`${proxy.url}/api/family/shares/${sid}/settings`, {
      method: "PUT",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ visibility, attemptId }),
    });
    assert.equal(s.status, 200, `settings ${sid}: ${await s.clone().text()}`);
  }

  // 1. 非法路径在 forward_auth 就被拒，Pingvin 一个字节都收不到
  const badSid = `fold-bad-${Date.now().toString(36)}`;
  await createDraft(badSid, ctx.ownerCookie);
  const before = ctx.mockPingvin.uploadedFiles.length;
  for (const bad of ["../etc/passwd", "/foo", "a//b.txt", "a/./b.txt", "C:/x.txt", "a\\b.txt", "a\u0000b", "旅行/../../x"]) {
    const r = await uploadFile(badSid, ctx.ownerCookie, bad, Buffer.from("x"));
    assert.equal(r.status, 400, `forward_auth must reject ${JSON.stringify(bad)}`);
    assert.equal((await r.json()).error, "invalid_file_path");
  }
  const dup = await fetch(`${proxy.url}/api/shares/${badSid}/files?name=ok.txt&name=..%2Fx&chunkIndex=0&totalChunks=1`, {
    method: "POST",
    headers: { Cookie: ctx.ownerCookie, "Content-Type": "application/octet-stream" },
    body: Buffer.from("x"),
  });
  assert.equal(dup.status, 400, "duplicate name params must be rejected (parser confusion)");
  assert.equal(ctx.mockPingvin.uploadedFiles.length, before, "Pingvin must not receive any rejected upload");
  const anon = await uploadFile(badSid, "", "a/b.txt", Buffer.from("x"));
  assert.equal(anon.status, 401, "anonymous uploads stay unauthorized");
  ok("forward_auth：../etc/passwd、/foo、a//b、./、盘符、反斜杠、%00、重复 name 参数均 400 invalid_file_path，上游零写入");

  // 2. 多级嵌套中文文件夹真实上传 -> 详情返回 path -> ZIP 还原层级
  const sid = `fold-${Date.now().toString(36)}`;
  const sample = {
    "旅行相册/行程.md": Buffer.from("# 三日行程\n- 第一天：海边\n"),
    "旅行相册/照片/海边.jpg": crypto.randomBytes(2048),
    "旅行相册/照片/夜景/灯塔.png": crypto.randomBytes(1024),
    "旅行相册/票据/2026/车票.txt": Buffer.from("G1234 北京-上海"),
    "旅行相册/票据/2026/酒店.txt": Buffer.from("两晚"),
  };
  const attemptId = await createDraft(sid, ctx.ownerCookie, "旅行相册");
  for (const [name, data] of Object.entries(sample)) {
    const r = await uploadFile(sid, ctx.ownerCookie, name, data);
    assert.equal(r.status, 201, `upload ${name}: ${r.status}`);
  }
  await finish(sid, ctx.ownerCookie, attemptId, "private");
  const det = await (await fetch(`${proxy.url}/api/family/shares/${sid}`, { headers: { Cookie: ctx.ownerCookie } })).json();
  assert.equal(det.item.fileCount, 5);
  assert.deepEqual(det.item.files.map((f) => f.path).sort(), Object.keys(sample).sort());
  assert.ok(det.item.files.every((f) => f.path === f.name), "path mirrors the stored relative name");
  assert.equal(det.item.isZipReady, true);
  const zipRes = await fetch(`${proxy.url}/api/shares/${sid}/files/zip`, { headers: { Cookie: ctx.ownerCookie } });
  assert.equal(zipRes.status, 200);
  const entries = readZipArchive(Buffer.from(await zipRes.arrayBuffer()));
  assert.deepEqual(entries.map((e) => e.name).sort(), Object.keys(sample).sort());
  for (const e of entries) assert.ok(e.data.equals(sample[e.name]), `zip bytes for ${e.name}`);
  const one = det.item.files.find((f) => f.path === "旅行相册/票据/2026/车票.txt");
  const fileRes = await fetch(`${proxy.url}/api/shares/${sid}/files/${one.id}?download=true`, { headers: { Cookie: ctx.ownerCookie } });
  assert.equal(fileRes.status, 200);
  assert.equal(Buffer.from(await fileRes.arrayBuffer()).toString("utf8"), "G1234 北京-上海");
  assert.match(fileRes.headers.get("content-disposition") || "", /%E8%BD%A6%E7%A5%A8\.txt$/, "single download keeps only the leaf name");
  ok("真实链路：多级中文目录逐个上传 -> 详情 path 完整 -> 整包 ZIP 目录与字节 100% 还原，单文件下载取叶子名");

  // 3. 可见性隔离：private 仅本人；family 需登录；public 匿名可读
  const memberDetail = await fetch(`${proxy.url}/api/family/shares/${sid}`, { headers: { Cookie: ctx.familyCookie } });
  assert.equal(memberDetail.status, 403);
  for (const p of [`/api/shares/${sid}/files/zip`, `/api/shares/${sid}/files/${one.id}?download=true`, `/api/shares/${sid}`]) {
    const m = await fetch(`${proxy.url}${p}`, { headers: { Cookie: ctx.familyCookie } });
    assert.equal(m.status, 403, `private folder share must be 403 for another member: ${p}`);
    const a = await fetch(`${proxy.url}${p}`);
    assert.equal(a.status, 401, `private folder share must be 401 anonymously: ${p}`);
  }
  const otherUp = await uploadFile(sid, ctx.familyCookie, "旅行相册/注入.txt", Buffer.from("x"));
  assert.notEqual(otherUp.status, 201, "another member must not add files into someone else's folder share");
  const setFamily = await fetch(`${proxy.url}/api/family/shares/${sid}/settings`, {
    method: "PUT",
    headers: { Cookie: ctx.ownerCookie, "Content-Type": "application/json" },
    body: JSON.stringify({ visibility: "family" }),
  });
  assert.equal(setFamily.status, 200);
  const famZip = await fetch(`${proxy.url}/api/shares/${sid}/files/zip`, { headers: { Cookie: ctx.familyCookie } });
  assert.equal(famZip.status, 200, "family visibility opens the ZIP to signed-in members");
  assert.equal((await fetch(`${proxy.url}/api/shares/${sid}/files/zip`)).status, 401, "family visibility still needs sign-in");
  ok("权限边界：private 文件夹分享对他人 403、匿名 401（详情/单文件/ZIP 一致），他人无法往别人的分享追加文件；family 登录可读");

  // 4. 向后兼容：既有平铺分享不变
  const flatRes = await fetch(`${proxy.url}/api/family/shares/sample-pack`, { headers: { Cookie: ctx.ownerCookie } });
  if (flatRes.status === 200) {
    const flat = (await flatRes.json()).item;
    assert.ok(flat.files.length > 0);
    assert.ok(flat.files.every((f) => f.path === f.name && !f.name.includes("/")), "flat share files keep path === name");
  }
  const flatSid = `flat-${Date.now().toString(36)}`;
  const flatAttempt = await createDraft(flatSid, ctx.ownerCookie);
  assert.equal((await uploadFile(flatSid, ctx.ownerCookie, "报告 v2 (final).pdf", Buffer.from("%PDF-1.4"))).status, 201);
  assert.equal((await uploadFile(flatSid, ctx.ownerCookie, "清单.txt", Buffer.from("a"))).status, 201);
  await finish(flatSid, ctx.ownerCookie, flatAttempt, "family");
  const flatDet = (await (await fetch(`${proxy.url}/api/family/shares/${flatSid}`, { headers: { Cookie: ctx.ownerCookie } })).json()).item;
  assert.deepEqual(flatDet.files.map((f) => f.path).sort(), ["报告 v2 (final).pdf", "清单.txt"].sort());
  const flatZip = readZipArchive(Buffer.from(await (await fetch(`${proxy.url}/api/shares/${flatSid}/files/zip`, { headers: { Cookie: ctx.ownerCookie } })).arrayBuffer()));
  assert.deepEqual(flatZip.map((e) => e.name).sort(), ["报告 v2 (final).pdf", "清单.txt"].sort());
  ok("向后兼容：既有平铺分享与新建多文件平铺分享 path===name、ZIP 仍为平铺，上传/下载链路不变");

  // 5. 旧数据里不合法的文件名：详情 path=null，前端按平铺展示，不抛错
  const { DatabaseSync } = await import("node:sqlite");
  const pdb = new DatabaseSync(ctx.pingvinDbPath);
  try {
    pdb.prepare("INSERT INTO File (id, name, size, shareId) VALUES (?, ?, ?, ?)").run(crypto.randomUUID(), "旧\\数据.txt", "1", flatSid);
  } finally {
    pdb.close();
  }
  const legacy = (await (await fetch(`${proxy.url}/api/family/shares/${flatSid}`, { headers: { Cookie: ctx.ownerCookie } })).json()).item;
  assert.equal(legacy.files.find((f) => f.name === "旧\\数据.txt").path, null);
  assert.equal(app.buildShareFileTree(legacy.files), null);
  ok("存量异常文件名：服务端 path=null，客户端目录树退回平铺，零报错");
} finally {
  await proxy.close();
  await ctx.stop();
}

console.log(`share-folder: ${passed} passed`);
