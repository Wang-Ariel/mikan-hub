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
// SHARE_FOLDER_APP_JS lets the same suite run against an older app.js (red-before-fix evidence).
const APP_JS = process.env.SHARE_FOLDER_APP_JS || path.join(ROOT, "family-hub/public/app.js");
const appSandbox = {
  IS_ANDROID_APP: false,
  crypto: globalThis.crypto,
  document: { createElement: () => ({}) },
  Date,
  state: { uploadBusy: false, uploadTarget: "relay", uploadFiles: [], uploadStatus: "", uploadProgress: 0 },
  toasts: [],
  showToast(msg) {
    appSandbox.toasts.push(msg);
  },
  render() {},
  isMediaUploadFile: (f) => /\.(jpe?g|png|mp4)$/i.test(String((f && f.name) || "")),
  getMaxUploadBytes: () => 0,
  formatBytes: (n) => `${n} B`,
};
function loadAppFolderHelpers() {
  const src = fs.readFileSync(APP_JS, "utf8");
  const slice = (from, to) => {
    const a = src.indexOf(from);
    const b = src.indexOf(to, a);
    assert.ok(a > 0 && b > a, `app.js marker missing: ${from}`);
    return src.slice(a, b);
  };
  const code =
    slice("  // === Folder uploads: keep each file's relative path", "  async function addDroppedUploadItems(") +
    slice("  // Groups the draft into top-level folders", "  function isShareFolderOpen(") +
    (src.includes("  async function pairNativeFolderFiles(") ? slice("  const consumedNativePickIds", "  async function addNativeFolderFiles(") : "") +
    "\n({ normalizeShareRelPath, planUploadEntries, groupUploadDraft, buildShareFileTree, shareFolderSummary, uploadRelPaths, getUploadRelPath, sanitizeUploadLeafName, isJunkUploadPath," +
    " scanDropRoots: typeof scanDropRoots === 'function' ? scanDropRoots : null, captureDropRoots: typeof captureDropRoots === 'function' ? captureDropRoots : null, addUploadEntries, MAX_FOLDER_UPLOAD_FILES," +
    " pairNativeFolderFiles: typeof pairNativeFolderFiles === 'function' ? pairNativeFolderFiles : null });";
  return vm.runInNewContext(code, appSandbox);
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
  assert.deepEqual(J(plan2.accepted.map((e) => e.path)).sort(), ["README (2).md", "README (3).md", "旅行 (2)/a.txt", "旅行 (2)/sub/b.txt"]);
  ok("重名处理：与已有文件同名的文件夹整体改名「旅行 (2)」，同名文件（大小写不敏感）依次改名 (2)/(3)");

  const dupFolder = app.planUploadEntries([{ file: mk("a.txt"), relPath: "A/a.txt" }, { file: mk("A.TXT"), relPath: "A/A.TXT" }], [], {});
  assert.deepEqual(J(dupFolder.accepted.map((e) => e.path)).sort(), ["A/A.TXT", "A/a (2).txt"]);
  const flat = app.planUploadEntries([{ file: mk("p.jpg"), relPath: "相册/2026/p.jpg" }, { file: mk("p.jpg"), relPath: "相册/2025/p.jpg" }], [], { flatten: true });
  assert.deepEqual(J(flat.accepted.map((e) => e.path)).sort(), ["p (2).jpg", "p.jpg"]);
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

// ---------- 复审 P1 回归：长度上限、同名根目录、大小写冲突、读取失败、上限隔离 ----------
{
  const mk = (name, size = 3) => ({ name, size });
  const paths = (plan) => J(plan.accepted.map((e) => e.path));
  const serverOk = (p) => sharePaths.normalizeShareRelPath(p).ok;

  // P1-4：重命名后缀不得把文件名 / 全路径顶出上限
  const long255 = "名".repeat(251) + ".txt";
  const p4a = app.planUploadEntries([{ file: mk(long255) }, { file: mk(long255) }], [], {});
  const p4aPaths = paths(p4a);
  assert.equal(p4aPaths.length, 2, "both long-named files are kept");
  assert.ok(p4aPaths.every((p) => p.length <= 255 && serverOk(p)), `renamed leaf stays within 255: ${p4aPaths.map((p) => p.length)}`);
  assert.ok(p4aPaths.some((p) => p.endsWith(" (2).txt")), "suffix keeps the extension");
  const deepDir = Array.from({ length: 4 }, (_, i) => `${i}`.repeat(250)).join("/");
  const nearLimit = `${deepDir}/${"f".repeat(1024 - deepDir.length - 1 - 4)}.txt`;
  assert.equal(nearLimit.length, 1024);
  const p4b = app.planUploadEntries(
    [{ file: mk("x.txt"), relPath: nearLimit, sourceId: 0 }],
    [Object.assign(mk("y.txt"))],
    {}
  );
  assert.ok(paths(p4b).every(serverOk));
  const existingNear = mk("near.txt");
  app.uploadRelPaths.set(existingNear, nearLimit);
  const p4c = app.planUploadEntries([{ file: mk("x.txt"), relPath: nearLimit, sourceId: 0 }], [existingNear], {});
  const p4cPaths = paths(p4c);
  assert.ok(p4cPaths.every((p) => p.length <= 1024 && serverOk(p)), `path at the 1024 limit renames without overflow: ${p4cPaths.map((p) => p.length)}`);
  ok("P1-4：255 字符文件名与 1024 字符全路径追加「 (2)」后仍不超限（截断主体、保留扩展名），且全部通过服务端校验");

  // P1-5：同批两个不同位置的同名根目录不得合并；文件 / 目录大小写冲突确定性消解
  const twoRoots = app.planUploadEntries(
    [
      { file: mk("a.txt"), relPath: "资料/a.txt", sourceId: 0 },
      { file: mk("a.txt"), relPath: "资料/a.txt", sourceId: 1 },
      { file: mk("b.txt"), relPath: "资料/sub/b.txt", sourceId: 1 },
    ],
    [],
    {}
  );
  assert.deepEqual(paths(twoRoots).sort(), ["资料 (2)/a.txt", "资料 (2)/sub/b.txt", "资料/a.txt"]);
  const caseEntries = [
    { file: mk("Report"), relPath: "Root/Report", sourceId: 0 },
    { file: mk("x.txt"), relPath: "Root/report/x.txt", sourceId: 0 },
    { file: mk("y.txt"), relPath: "Root/REPORT/y.txt", sourceId: 0 },
  ];
  const fwd = paths(app.planUploadEntries(caseEntries, [], {})).sort();
  const rev = paths(app.planUploadEntries(caseEntries.slice().reverse(), [], {})).sort();
  assert.deepEqual(fwd, rev, "result must not depend on traversal order");
  const lowerFiles = new Set(fwd.map((p) => p.toLowerCase()));
  for (const p of fwd) {
    const segs = p.split("/");
    for (let i = 1; i < segs.length; i++) {
      assert.ok(!lowerFiles.has(segs.slice(0, i).join("/").toLowerCase()), `file/dir clash survives: ${p}`);
    }
  }
  assert.equal(new Set(fwd.map((p) => p.toLowerCase())).size, fwd.length, "no case-insensitive duplicates");
  assert.ok(!fwd.includes("Root/Report") && fwd.some((x) => /^Root\/Report \(\d\)$/.test(x)), `file yields to the directories: ${fwd}`);
  assert.deepEqual(
    paths(app.planUploadEntries([{ file: mk("ok.jpg") }, { file: mk("fail.jpg") }, { file: mk("b.txt"), relPath: "D/b.txt" }, { file: mk("a.txt"), relPath: "D/a.txt" }], [], {})),
    ["ok.jpg", "fail.jpg", "D/b.txt", "D/a.txt"],
    "accepted entries keep the caller's order (selection / native share order)"
  );
  ok("P1-5：同批两个同名根目录分别保留（「资料」「资料 (2)」）；Root/Report 文件与 Root/report/ 目录大小写冲突按确定规则消解，与遍历顺序无关");

  // P1-1：readEntries / entry.file 失败必须显式上报，不能当作正常结束静默漏文件
  assert.equal(typeof app.scanDropRoots, "function", "scanDropRoots reports read failures (missing before the fix)");
  const F = (name, size = 1) => ({ name, size });
  const fileEntry = (full, opts = {}) => ({
    isFile: true, isDirectory: false, name: full.split("/").pop(), fullPath: "/" + full,
    file: (ok, fail) => (opts.fail ? fail(new Error("NotReadableError")) : ok(F(full.split("/").pop()))),
  });
  const dirEntry = (full, children, opts = {}) => ({
    isFile: false, isDirectory: true, name: full.split("/").pop(), fullPath: "/" + full,
    createReader: () => {
      let pos = 0;
      return {
        readEntries: (ok, fail) => {
          if (opts.failAt !== undefined && pos >= opts.failAt) return fail(new Error("SecurityError"));
          const batch = children.slice(pos, pos + 2);
          pos += 2;
          setTimeout(() => ok(batch), 0);
        },
      };
    },
  });
  const brokenTree = dirEntry("旅行", [
    fileEntry("旅行/a.txt"),
    fileEntry("旅行/b.txt", { fail: true }),
    dirEntry("旅行/坏目录", [fileEntry("旅行/坏目录/x.txt"), fileEntry("旅行/坏目录/y.txt"), fileEntry("旅行/坏目录/z.txt")], { failAt: 2 }),
    dirEntry("旅行/空", []),
    fileEntry("旅行/.DS_Store"),
  ]);
  const scanned = await app.scanDropRoots({ roots: [brokenTree], plainFiles: [], hasFolder: true }, { budget: 100 });
  assert.deepEqual(J(scanned.failures).sort(), ["旅行/b.txt", "旅行/坏目录"].sort());
  assert.deepEqual(J(scanned.entries.map((e) => e.relPath)).sort(), ["旅行/a.txt", "旅行/坏目录/x.txt", "旅行/坏目录/y.txt"]);
  assert.equal(scanned.junk, 1);
  assert.equal(scanned.emptyFolders, 1);
  ok("P1-1：readEntries 报错与 entry.file 报错分别记录失败路径（不再当作「读完」），可读文件、垃圾文件、空目录计数准确");

  // P1-6：5000 上限只约束文件夹文件，且按有效文件计数；平铺上传与云相册不受影响
  const S = appSandbox.state;
  const reset = (target) => {
    S.uploadFiles = [];
    S.uploadTarget = target;
    appSandbox.toasts.length = 0;
  };
  const MAX = app.MAX_FOLDER_UPLOAD_FILES;
  reset("relay");
  assert.equal(app.addUploadEntries(Array.from({ length: MAX + 200 }, (_, i) => ({ file: mk(`f${i}.txt`), relPath: "" })), {}), true);
  assert.equal(S.uploadFiles.length, MAX + 200, "plain multi-select is not capped");
  reset("photos");
  assert.equal(app.addUploadEntries(Array.from({ length: MAX + 200 }, (_, i) => ({ file: mk(`p${i}.jpg`), relPath: "" })), {}), true);
  assert.equal(S.uploadFiles.length, MAX + 200, "Cloud Photos picks are not capped");
  reset("relay");
  S.uploadFiles = Array.from({ length: 30 }, (_, i) => mk(`x${i}.txt`));
  const folderOk = Array.from({ length: MAX }, (_, i) => ({ file: mk(`a${i}.txt`), relPath: `大文件夹/a${i}.txt` }));
  const junkMix = Array.from({ length: 50 }, (_, i) => ({ file: mk(".DS_Store"), relPath: `大文件夹/d${i}/.DS_Store` }));
  assert.equal(app.addUploadEntries(folderOk.concat(junkMix), { hadFolder: true }), true, "exactly MAX valid folder files (+ junk, + existing plain files) fit");
  assert.equal(S.uploadFiles.length, 30 + MAX);
  const before = S.uploadFiles.length;
  assert.equal(app.addUploadEntries([{ file: mk("z.txt"), relPath: "另一个/z.txt" }], { hadFolder: true }), false);
  assert.equal(S.uploadFiles.length, before, "over the folder cap adds nothing");
  assert.match(appSandbox.toasts.at(-1), /文件夹最多上传 5000 个文件（不含系统文件）/);
  assert.equal(app.addUploadEntries([{ file: mk("plain.txt"), relPath: "" }], {}), true, "plain files still fit after a full folder");
  const overScan = await app.scanDropRoots(
    { roots: [dirEntry("巨型", Array.from({ length: MAX + 1 }, (_, i) => fileEntry(`巨型/f${i}.txt`)).concat([fileEntry("巨型/Thumbs.db")]))], plainFiles: [], hasFolder: true },
    { budget: MAX }
  );
  assert.equal(overScan.overLimit, true);
  assert.equal(overScan.entries.length, 0, "an over-limit folder is rejected as a whole, never silently truncated");
  const atScan = await app.scanDropRoots(
    { roots: [dirEntry("刚好", Array.from({ length: 20 }, (_, i) => fileEntry(`刚好/f${i}.txt`)).concat([fileEntry("刚好/Thumbs.db")]))], plainFiles: [], hasFolder: true },
    { budget: 20 }
  );
  assert.equal(atScan.overLimit, false, "system files do not count towards the cap");
  assert.equal(atScan.entries.length, 20);
  ok("P1-6：5000 上限只计有效文件夹文件（不含系统文件、不含平铺文件），平铺多选与云相册不受限；超限整批拒绝且提示一致");
}

// ---------- 二轮复审 P1-A / P1-C 回归 ----------
{
  const F = (name, size = 1) => ({ name, size });
  const fileEntry = (full) => ({
    isFile: true, isDirectory: false, name: full.split("/").pop(), fullPath: "/" + full,
    file: (okCb) => okCb(F(full.split("/").pop())),
  });
  const dirEntry = (full, children) => ({
    isFile: false, isDirectory: true, name: full.split("/").pop(), fullPath: "/" + full,
    createReader: () => {
      let pos = 0;
      return { readEntries: (okCb) => { const b = children.slice(pos, pos + 50); pos += 50; setTimeout(() => okCb(b), 0); } };
    },
  });

  // P1-A：webkitGetAsEntry() 为 null 的条目回退 getAsFile()，两者都失败则计入 failures
  assert.equal(typeof app.captureDropRoots, "function");
  const loose = F("便签.txt");
  const dt = {
    items: [
      { kind: "file", webkitGetAsEntry: () => dirEntry("相册", [fileEntry("相册/a.jpg")]) },
      { kind: "file", type: "text/plain", webkitGetAsEntry: () => null, getAsFile: () => loose },
      { kind: "file", type: "application/x-virtual", webkitGetAsEntry: () => null, getAsFile: () => null },
      { kind: "string", webkitGetAsEntry: () => null, getAsFile: () => null },
    ],
    files: [],
  };
  const cap = app.captureDropRoots(dt);
  assert.equal(cap.roots.length, 1);
  assert.equal(cap.looseFiles.length, 1);
  assert.deepEqual(J(cap.failures), ["无法读取的拖入项（application/x-virtual）"]);
  assert.equal(cap.hasFolder, true);
  const capScan = await app.scanDropRoots(cap, { budget: 100 });
  assert.deepEqual(J(capScan.entries.map((e) => e.relPath || e.file.name)).sort(), ["便签.txt", "相册/a.jpg"].sort());
  assert.deepEqual(J(capScan.failures), ["无法读取的拖入项（application/x-virtual）"], "unreadable items reach the confirmation");
  ok("P1-A：混拖时 webkitGetAsEntry() 为空的条目回退 getAsFile() 入列，两者都取不到的计入失败清单触发确认，不再静默丢失");

  // P1-C：计数只算有效条目（超深 / 非法路径不计），云相册（展平）豁免 5000 上限
  const MAX = app.MAX_FOLDER_UPLOAD_FILES;
  const tooDeep = Array.from({ length: 33 }, (_, i) => `d${i}`).join("/") + "/x.txt";
  const exact = dirEntry("根", Array.from({ length: 20 }, (_, i) => fileEntry(`根/f${i}.txt`)).concat([fileEntry("根/" + tooDeep)]));
  const exactScan = await app.scanDropRoots({ roots: [exact], looseFiles: [], failures: [], plainFiles: [], hasFolder: true }, { budget: 20 });
  assert.equal(exactScan.overLimit, false, "an invalid (too deep) path must not count towards the cap");
  const S = appSandbox.state;
  S.uploadFiles = [];
  S.uploadTarget = "relay";
  assert.equal(app.addUploadEntries(exactScan.entries, { hadFolder: true }), true);
  assert.equal(S.uploadFiles.length, 20, "picker and drop count the same valid files");
  const big = dirEntry("相机", Array.from({ length: MAX + 1 }, (_, i) => fileEntry(`相机/p${i}.jpg`)));
  const photoScan = await app.scanDropRoots({ roots: [big], looseFiles: [], failures: [], plainFiles: [], hasFolder: true }, { budget: Infinity });
  assert.equal(photoScan.overLimit, false, "Cloud Photos (flattened) is exempt from the folder cap");
  assert.equal(photoScan.entries.length, MAX + 1);
  S.uploadFiles = [];
  S.uploadTarget = "photos";
  assert.equal(app.addUploadEntries(photoScan.entries, { hadFolder: true }), true);
  assert.equal(S.uploadFiles.length, MAX + 1);
  S.uploadTarget = "relay";
  const relayScan = await app.scanDropRoots({ roots: [big], looseFiles: [], failures: [], plainFiles: [], hasFolder: true }, { budget: MAX });
  assert.equal(relayScan.overLimit, true, "file shares keep the folder cap");
  ok("P1-C：拖拽与选择器统一只按有效文件夹文件计数（预算内有效文件 + 1 个超深路径不再整批被拒）；云相册展平上传豁免 5000 上限，文件分享仍受限");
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

// ---------- Android App：原生目录选择器交回的文件与清单逐项核对 ----------
{
  assert.ok(app.pairNativeFolderFiles, "app.js must pair native folder picks with their manifest");
  const enc = new TextEncoder();
  const mk = (name, size, content) => ({ name, size, arrayBuffer: async () => enc.encode(content === undefined ? "x".repeat(size) : content).buffer });
  const sha = (text) => crypto.createHash("sha256").update(text).digest("hex");
  let seq = 0;
  const rid = () => `req-${++seq}`;
  const files = [mk("行程.md", 12), mk("海边.png", 300), mk("车票.txt", 8)];
  const base = () => ({
    v: 1,
    ok: true,
    token: "tok-1",
    requestId: rid(),
    rootName: "旅行相册",
    files: [
      { path: "旅行相册/行程.md", name: "行程.md", size: 12 },
      { path: "旅行相册/照片/海边.png", name: "海边.png", size: 300 },
      { path: "旅行相册/票据/2026/车票.txt", name: "车票.txt", size: -1 },
    ],
    junk: 2,
    emptyFolders: 1,
    problems: [],
  });
  const manifest = base();
  const good = await app.pairNativeFolderFiles(files, manifest);
  assert.equal(good.ok, true);
  assert.deepEqual(J(good.entries.map((e) => e.relPath)), manifest.files.map((f) => f.path));
  assert.ok(good.entries.every((e) => e.sourceId === "tok-1"));
  assert.deepEqual(J(good.meta), { hadFolder: true, junk: 2, emptyFolders: 1 });
  // 清单路径交给与「选择文件夹 / 拖入文件夹」完全相同的计划器：目录结构保留、路径全部合法
  const plan = app.planUploadEntries(good.entries, [], {});
  assert.deepEqual(J(plan.accepted.map((e) => e.path)), ["旅行相册/行程.md", "旅行相册/照片/海边.png", "旅行相册/票据/2026/车票.txt"]);
  assert.equal(plan.invalid, 0);
  // 同一次选择的清单只认一次（requestId 绑定），重放即拒绝；缺 requestId 也拒绝
  assert.equal((await app.pairNativeFolderFiles(files, manifest)).ok, false, "a consumed requestId is never accepted again");
  assert.equal((await app.pairNativeFolderFiles(files, { ...base(), requestId: undefined })).ok, false);

  // 负向：缺清单 / 失败清单 / 数量不一致 / 顺序或文件名不一致 / 已知大小不一致 / 非文件夹路径，一律整批拒绝，不加任何文件
  const bad = [
    [files, null],
    [files, { v: 1, ok: false, message: "文件夹是空的" }],
    [files, { ...base(), v: 2 }],
    [files.slice(0, 2), base()],
    [[files[1], files[0], files[2]], base()],
    [[mk("行程.md", 13), files[1], files[2]], base()],
    [files, (() => { const m = base(); m.files[0] = { ...m.files[0], path: "行程.md" }; return m; })()],
  ];
  for (const [fs2, m] of bad) {
    const r = await app.pairNativeFolderFiles(fs2, m);
    assert.equal(r.ok, false);
    assert.ok(/未添加任何文件|请重新选择/.test(r.error), r.error);
  }
  // 读不到的条目随清单带回，交给「仅添加可读文件」确认
  const withProblems = await app.pairNativeFolderFiles(files, { ...base(), problems: [{ path: "旅行相册/锁住", reason: "无法读取" }, null] });
  assert.equal(withProblems.ok, true);
  assert.deepEqual(J(withProblems.problems), [{ path: "旅行相册/锁住", reason: "无法读取" }]);
  ok("Android 原生选文件夹：文件与原生清单逐项核对（数量 / 顺序 / 文件名 / 已知大小），requestId 只认一次，任一不一致整批拒绝；读不到的条目进入确认；路径进同一计划器保留目录结构");

  // P1-2：两个不同子目录里同名、同大小的文件交换了顺序——文件名与大小都对得上，只有内容摘要能发现
  const a = mk("照片.jpg", 5, "AAAAA");
  const b = mk("照片.jpg", 5, "BBBBB");
  const dup = () => ({
    ...base(),
    files: [
      { path: "相册/上午/照片.jpg", name: "照片.jpg", size: 5, sha256: sha("AAAAA") },
      { path: "相册/下午/照片.jpg", name: "照片.jpg", size: 5, sha256: sha("BBBBB") },
    ],
  });
  const inOrder = await app.pairNativeFolderFiles([a, b], dup());
  assert.equal(inOrder.ok, true);
  assert.deepEqual(J(inOrder.entries.map((e) => e.relPath)), ["相册/上午/照片.jpg", "相册/下午/照片.jpg"]);
  const swapped = await app.pairNativeFolderFiles([b, a], dup());
  assert.equal(swapped.ok, false, "swapped same-name same-size files must be rejected");
  assert.match(swapped.error, /与清单不一致，未添加任何文件/);
  // 清单没给摘要（无法 100% 确认一一对应）也整批拒绝
  const noDigest = dup();
  delete noDigest.files[1].sha256;
  const unconfirmed = await app.pairNativeFolderFiles([a, b], noDigest);
  assert.equal(unconfirmed.ok, false);
  assert.match(unconfirmed.error, /同名的文件，无法确认一一对应/);
  // 同名但内容相同的两份交换顺序：内容一致，结果等价，不会错放
  const same = mk("说明.txt", 3, "abc");
  const twins = { ...base(), files: [
    { path: "R/a/说明.txt", name: "说明.txt", size: 3, sha256: sha("abc") },
    { path: "R/b/说明.txt", name: "说明.txt", size: 3, sha256: sha("abc") },
  ] };
  assert.equal((await app.pairNativeFolderFiles([same, mk("说明.txt", 3, "abc")], twins)).ok, true);
  // P1-2a：需要核对摘要的行由原生清单本身决定——同名、清单大小未知（-1）、实际 1 B 与 2 B 的两个文件交换顺序，
  // WebView 报的实际大小不同也必须逐个核对内容，交换即整批拒绝
  const one = mk("数据.bin", 1, "1");
  const two = mk("数据.bin", 2, "22");
  const unknownSizes = () => ({
    ...base(),
    files: [
      { path: "R/甲/数据.bin", name: "数据.bin", size: -1, sha256: sha("1") },
      { path: "R/乙/数据.bin", name: "数据.bin", size: -1, sha256: sha("22") },
    ],
  });
  assert.equal((await app.pairNativeFolderFiles([one, two], unknownSizes())).ok, true);
  const swappedUnknown = await app.pairNativeFolderFiles([two, one], unknownSizes());
  assert.equal(swappedUnknown.ok, false, "same-name unknown-size rows are checked by content even when the real sizes differ");
  assert.match(swappedUnknown.error, /与清单不一致/);
  const unknownNoDigest = unknownSizes();
  delete unknownNoDigest.files[0].sha256;
  assert.equal((await app.pairNativeFolderFiles([one, two], unknownNoDigest)).ok, false);
  // 清单里任何带 sha256 的行都要核对（即使名字唯一）
  const lone = { ...base(), files: [{ path: "R/唯一.txt", name: "唯一.txt", size: 3, sha256: sha("xyz") }] };
  assert.equal((await app.pairNativeFolderFiles([mk("唯一.txt", 3, "abc")], lone)).ok, false);
  ok("P1-2：同名同大小文件按内容摘要逐个核对——两个子目录里的同名文件交换顺序必被拒绝，缺摘要同样整批拒绝；需要核对的行由原生清单决定（同名 + 大小未知时实际大小不同也逐个核对），清单带摘要的行一律核对");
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

  // public：匿名可读详情、单文件与 ZIP（ZIP 目录完整），但匿名仍不能写入
  const setPublic = await fetch(`${proxy.url}/api/family/shares/${sid}/settings`, {
    method: "PUT",
    headers: { Cookie: ctx.ownerCookie, "Content-Type": "application/json" },
    body: JSON.stringify({ visibility: "public" }),
  });
  assert.equal(setPublic.status, 200);
  const anonDetail = await fetch(`${proxy.url}/api/family/shares/${sid}`);
  assert.equal(anonDetail.status, 200, "public folder share detail is readable anonymously");
  assert.deepEqual((await anonDetail.json()).item.files.map((f) => f.path).sort(), Object.keys(sample).sort());
  const anonFile = await fetch(`${proxy.url}/api/shares/${sid}/files/${one.id}?download=true`);
  assert.equal(anonFile.status, 200);
  assert.equal(Buffer.from(await anonFile.arrayBuffer()).toString("utf8"), "G1234 北京-上海");
  const anonZip = await fetch(`${proxy.url}/api/shares/${sid}/files/zip`);
  assert.equal(anonZip.status, 200, "public folder ZIP is readable anonymously");
  assert.deepEqual(readZipArchive(Buffer.from(await anonZip.arrayBuffer())).map((e) => e.name).sort(), Object.keys(sample).sort());
  assert.equal((await uploadFile(sid, "", "旅行相册/匿名.txt", Buffer.from("x"))).status, 401, "public read never grants anonymous writes");
  ok("public：匿名可读文件夹分享详情、单文件与整包 ZIP（目录完整），匿名写入仍 401");

  // 4. 向后兼容：既有平铺分享不变
  const flatRes = await fetch(`${proxy.url}/api/family/shares/sample-pack`, { headers: { Cookie: ctx.ownerCookie } });
  assert.equal(flatRes.status, 200, "seeded flat share must stay readable");
  const flat = (await flatRes.json()).item;
  assert.ok(flat.files.length > 0);
  assert.ok(flat.files.every((f) => f.path === f.name && !f.name.includes("/")), "flat share files keep path === name");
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

  // 6. P1-3：Pingvin 在 /complete 之后异步生成 archive.zip，isZipReady 先 false 后 true
  ctx.mockPingvin.setZipDelay(1500);
  try {
    const zsid = `zipwait-${Date.now().toString(36)}`;
    const zAttempt = await createDraft(zsid, ctx.ownerCookie);
    assert.equal((await uploadFile(zsid, ctx.ownerCookie, "资料/一.txt", Buffer.from("1"))).status, 201);
    assert.equal((await uploadFile(zsid, ctx.ownerCookie, "资料/二.txt", Buffer.from("2"))).status, 201);
    await finish(zsid, ctx.ownerCookie, zAttempt, "private");
    const early = (await (await fetch(`${proxy.url}/api/family/shares/${zsid}`, { headers: { Cookie: ctx.ownerCookie } })).json()).item;
    assert.equal(early.isZipReady, false, "right after /complete the ZIP is not ready yet");
    assert.notEqual((await fetch(`${proxy.url}/api/shares/${zsid}/files/zip`, { headers: { Cookie: ctx.ownerCookie } })).status, 200, "ZIP download fails while preparing");
    let ready = false;
    for (let i = 0; i < 40 && !ready; i++) {
      await new Promise((r) => setTimeout(r, 100));
      ready = (await (await fetch(`${proxy.url}/api/family/shares/${zsid}`, { headers: { Cookie: ctx.ownerCookie } })).json()).item.isZipReady;
    }
    assert.equal(ready, true, "isZipReady flips once Pingvin finished the archive");
    const zr = await fetch(`${proxy.url}/api/shares/${zsid}/files/zip`, { headers: { Cookie: ctx.ownerCookie } });
    assert.equal(zr.status, 200);
    assert.deepEqual(readZipArchive(Buffer.from(await zr.arrayBuffer())).map((e) => e.name).sort(), ["资料/一.txt", "资料/二.txt"]);
  } finally {
    ctx.mockPingvin.setZipDelay(0);
  }
  ok("P1-3：模拟上游按 Pingvin 时序异步生成 ZIP——/complete 后 isZipReady=false 且 ZIP 不可下载，就绪后翻转为 true 并可完整下载");
} finally {
  await proxy.close();
  await ctx.stop();
}

console.log(`share-folder: ${passed} passed`);
