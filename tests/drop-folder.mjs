/**
 * Gate 3：小橘传书传文件夹（自动打包 .zip）——/drop 网页打包器单元测试 + 真实服务端全链路。
 * - drop.js 打包器（vm 抽取）：路径规则与 share-paths.js 逐条一致（防 ZIP Slip）、垃圾文件 / 空目录 / 重名 / 读不到 / 超限；
 *   生成的 ZIP 由 Node 读回并（有 Python 时）用 zipfile.testzip() 独立校验 CRC 与 UTF-8 文件名；
 * - 服务端：原生 / 网页 multipart 与 iOS 快捷指令三条入口发 .zip，文件名 UTF-8 原样、MIME 统一 application/zip、
 *   下载为附件且字节不变；超过单次上限 413；既有单文件发送零回归。
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { REPO_ROOT, startFixtureServer, readZipArchive } from "./fixture-server.mjs";

console.log("=== Gate 3: 小橘传书传文件夹（.zip） ===");
let passed = 0;
// vm 里的数组 / 对象来自另一个 realm：按 JSON 结构比较
const eq = (a, b, m) => assert.deepEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)), m);
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  [PASS] ${name}`);
}

// ---------- drop.js 打包器（vm 抽取，Node 自带的 Web API 作为浏览器替身） ----------
const DROP_JS = fs.readFileSync(path.join(REPO_ROOT, "family-hub", "public", "drop.js"), "utf8");
function sliceBetween(src, from, to) {
  const a = src.indexOf(from);
  const b = src.indexOf(to, a);
  assert.ok(a > 0 && b > a, `drop.js marker missing: ${from}`);
  return src.slice(a, b);
}
const toasts = [];
const uploads = [];
const sandbox = {
  TextEncoder,
  Blob,
  File,
  Response,
  CompressionStream,
  DataView,
  Uint8Array,
  Uint32Array,
  Promise,
  Date,
  Math,
  Number,
  String,
  Array,
  Object,
  MAX_FILE_BYTES: 50 * 1024 * 1024,
  state: { sending: false, progress: "", target: { userId: "u-me", deviceId: "dev-pc", label: "我的电脑" } },
  toast: (m) => toasts.push(m),
  renderComposerState() {},
  // 与 drop.js 一致：每次调用都读「当前选中」的目标（测试里可在打包途中改掉它）
  currentTarget: () => (sandbox.state.target ? Object.assign({}, sandbox.state.target) : null),
  uploadFiles: (list, note, frozen) => {
    uploads.push({ list: Array.from(list), note, frozen: frozen ? Object.assign({}, frozen) : null });
    return Promise.resolve();
  },
  formatSize: (n) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${n} B`),
};
const F = vm.runInNewContext(
  sliceBetween(DROP_JS, "  // ---------- 拖入文件夹：自动安全打包", "  function deleteItem(") +
    "\n({ isValidFolderRelPath, safeArchiveName, uniqueFolderName, isFolderJunkFile, isFolderJunkDir, crc32, captureDroppedFolders," +
    " scanDroppedFolder, buildFolderZip, sendDroppedFolders, canDeflateRaw, FOLDER_MAX_FILES });",
  sandbox
);
const sharePaths = createRequire(import.meta.url)(path.join(REPO_ROOT, "family-hub", "share-paths.js"));

// 伪造的 FileSystemEntry 树（与 Chrome / Safari 的 webkitGetAsEntry 接口一致；readEntries 分批返回）
function fakeTree(spec, opts = {}) {
  const failDirs = new Set(opts.failDirs || []);
  const failFiles = new Set(opts.failFiles || []);
  const build = (name, node, full) => {
    if (node instanceof Uint8Array || typeof node === "string" || (node && node.fake)) {
      const file = node && node.fake ? node.fake : new File([node], name, { lastModified: Date.UTC(2026, 11, 31, 4, 0, 0) });
      return {
        isFile: true,
        isDirectory: false,
        name,
        fullPath: full,
        file: (ok, err) => setTimeout(() => (failFiles.has(full) ? err(new Error("NotReadableError")) : ok(file)), 0),
      };
    }
    const children = Object.entries(node).map(([k, v]) => build(k, v, `${full}/${k}`));
    return {
      isFile: false,
      isDirectory: true,
      name,
      fullPath: full,
      createReader: () => {
        let pos = 0;
        return {
          readEntries: (ok, err) =>
            setTimeout(() => {
              if (failDirs.has(full)) return err(new Error("NotReadableError"));
              const batch = children.slice(pos, pos + 3);
              pos += 3;
              ok(batch);
            }, 0),
        };
      },
    };
  };
  const [rootName, rootNode] = Object.entries(spec)[0];
  return build(rootName, rootNode, `/${rootName}`);
}
const bytes = (s) => new TextEncoder().encode(s);
const zipBytes = async (blob) => Buffer.from(await blob.arrayBuffer());
function pythonBin() {
  for (const c of ["python3", "python"]) {
    try {
      execFileSync(c, ["-c", "import zipfile"], { stdio: "pipe" });
      return c;
    } catch {}
  }
  return "";
}
const PY = pythonBin();
// 独立实现校验：Python zipfile 逐项核对 CRC，并按 UTF-8 标志位解出中文名
function pythonVerify(buf) {
  if (!PY) return null;
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mikan-drop-folder-")), "check.zip");
  fs.writeFileSync(tmp, buf);
  try {
    const out = execFileSync(
      PY,
      ["-c", "import json,sys,zipfile\nz=zipfile.ZipFile(sys.argv[1])\nprint(json.dumps({'bad':z.testzip(),'names':z.namelist(),'utf8':[bool(i.flag_bits & 0x800) for i in z.infolist()]}))", tmp],
      { encoding: "utf8", env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONDONTWRITEBYTECODE: "1" } }
    );
    return JSON.parse(out);
  } finally {
    fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
  }
}

const TRIP = {
  旅行相册: {
    "行程安排.md": "# 三日行程\n- 海边\n- 古镇\n",
    照片: { "海边日出.jpg": new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3, 4]), 夜景: { "灯塔.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 9]) } },
    票据: { 2026: { "高铁车票.txt": "G1234 北京南 -> 上海虹桥 08:00 ".repeat(20) } },
    "空文件夹": {},
    ".DS_Store": "junk",
    "Thumbs.db": "junk",
    __MACOSX: { "._行程安排.md": "junk" },
  },
};

await test("打包器路径规则与 share-paths.js 逐条一致：穿越 / 绝对路径 / 空段 / 反斜杠 / 盘符 / 控制字符 / 超深超长一律拒绝", () => {
  const corpus = [
    "a.txt", "旅行/照片/海边.jpg", ".env", "a..b/c", "C:file", "dir/C:", "x".repeat(255), "x".repeat(256),
    Array.from({ length: 32 }, (_, i) => `d${i}`).join("/"), Array.from({ length: 33 }, (_, i) => `d${i}`).join("/"),
    "../x", "a/../../x", "/etc/passwd", "a//b", "a/", "./a", "a\\b", "C:/Windows", "a\u0000b", "a\nb", "", "a/" + "b".repeat(1023),
  ];
  for (const p of corpus) assert.equal(F.isValidFolderRelPath(p), sharePaths.normalizeShareRelPath(p).ok, `rule mismatch for ${JSON.stringify(p)}`);
  assert.equal(F.safeArchiveName("旅行 2026"), "旅行 2026");
  assert.equal(F.safeArchiveName("a/b\\c:d"), "a_b_c_d");
  assert.equal(F.safeArchiveName(" ..隐藏.. "), "隐藏");
  assert.equal(F.safeArchiveName("..."), "文件夹");
  assert.equal(F.safeArchiveName("长".repeat(300)).length, 120);
  assert.equal(F.uniqueFolderName("A.txt", { "a.txt": 1 }, false), "A (2).txt");
  assert.equal(F.uniqueFolderName("v1.0", { "v1.0": 1 }, true), "v1.0 (2)");
  for (const j of [".DS_Store", "Thumbs.db", "desktop.ini", "._a.jpg"]) assert.ok(F.isFolderJunkFile(j), j);
  assert.ok(F.isFolderJunkDir("__MACOSX") && !F.isFolderJunkDir("照片"));
  assert.equal(F.crc32(bytes("123456789")), 0xcbf43926, "CRC-32 check value");
});

await test("遍历：多层中文目录保留、空目录保留、系统文件 / __MACOSX 过滤；同名（大小写不同）改名且结果与读取顺序无关", async () => {
  const scan = await F.scanDroppedFolder(fakeTree(TRIP));
  assert.equal(scan.block, "");
  assert.equal(scan.rootName, "旅行相册");
  eq(scan.files.map((f) => f.path).sort(), ["票据/2026/高铁车票.txt", "照片/夜景/灯塔.png", "照片/海边日出.jpg", "行程安排.md"].sort());
  eq(Array.from(scan.emptyDirs), ["空文件夹"]);
  assert.equal(scan.junk, 2);
  eq(Array.from(scan.problems), []);
  const dup = await F.scanDroppedFolder(fakeTree({ 资料: { "Readme.txt": "1", "README.txt": "2", docs: { a: "3" }, Docs: "4" } }));
  const paths = dup.files.map((f) => f.path).sort();
  eq(paths, ["Docs (2)", "README.txt", "Readme (2).txt", "docs/a"]);
});

await test("读不到 / 名称不合法 / 超限 / 空 / 只有系统文件：如实记录或整体阻断，绝不静默少文件", async () => {
  const partial = await F.scanDroppedFolder(fakeTree({ R: { ok: "1", 锁住: { s: "x" }, 坏: "y" } }, { failDirs: ["/R/锁住"], failFiles: ["/R/坏"] }));
  assert.equal(partial.block, "");
  eq(Array.from(partial.problems).sort(), ["坏", "锁住"]);
  eq(partial.files.map((f) => f.path), ["ok"]);
  const invalid = await F.scanDroppedFolder(fakeTree({ R: { "bad\u0001.txt": "1", good: "2" } }));
  eq(Array.from(invalid.problems), ["bad\u0001.txt"]);
  const rootFail = await F.scanDroppedFolder(fakeTree({ R: { a: "1" } }, { failDirs: ["/R"] }));
  assert.equal(rootFail.block, "无法读取这个文件夹");
  const empty = await F.scanDroppedFolder(fakeTree({ R: { 子: {} } }));
  assert.equal(empty.block, "是空的");
  const junkOnly = await F.scanDroppedFolder(fakeTree({ R: { ".DS_Store": "j", "Thumbs.db": "j" } }));
  assert.equal(junkOnly.block, "里只有系统文件（已跳过 2 个）");
  const many = {};
  for (let i = 0; i <= F.FOLDER_MAX_FILES; i++) many[`f${i}.txt`] = { fake: { name: `f${i}.txt`, size: 1 } };
  const tooMany = await F.scanDroppedFolder(fakeTree({ R: many }));
  assert.match(tooMany.block, /超过 5000 个文件/);
  const huge = await F.scanDroppedFolder(fakeTree({ R: { a: { fake: { name: "a.mov", size: 200 * 1024 * 1024 } }, b: { fake: { name: "b.mov", size: 100 * 1024 * 1024 } } } }));
  assert.match(huge.block, /原始大小超过/);
});

let tripZip;
await test("生成的 ZIP：顶层文件夹 + 空目录 + UTF-8 文件名标志位；文本 deflate 压缩、图片只存储；Node 与 Python 两套实现读回字节一致、CRC 正确", async () => {
  const scan = await F.scanDroppedFolder(fakeTree(TRIP));
  const progress = [];
  const blob = await F.buildFolderZip(scan, 50 * 1024 * 1024, (d, t) => progress.push(`${d}/${t}`));
  tripZip = await zipBytes(blob);
  assert.equal(blob.type, "application/zip");
  const entries = readZipArchive(tripZip);
  const names = entries.map((e) => e.name);
  eq(names.slice(0, 2), ["旅行相册/", "旅行相册/空文件夹/"]);
  eq(names.slice(2).sort(), ["旅行相册/票据/2026/高铁车票.txt", "旅行相册/照片/夜景/灯塔.png", "旅行相册/照片/海边日出.jpg", "旅行相册/行程安排.md"].sort());
  for (const e of entries) {
    assert.ok(!e.name.includes("..") && !e.name.startsWith("/") && !e.name.includes("\\"), e.name);
    if (e.name.endsWith("/")) continue;
    const rel = e.name.slice("旅行相册/".length).split("/");
    let node = TRIP.旅行相册;
    for (const seg of rel) node = node[seg];
    eq([...e.data], [...(typeof node === "string" ? bytes(node) : node)], `bytes of ${e.name}`);
  }
  // 中央目录：通用标志第 11 位（UTF-8）；文本用 deflate（8），jpg 只存储（0）
  const methods = {};
  let p = tripZip.readUInt32LE(tripZip.length - 22 + 16);
  for (let i = 0; i < entries.length; i++) {
    assert.ok(tripZip.readUInt16LE(p + 8) & 0x0800, "EFS flag");
    const nameLen = tripZip.readUInt16LE(p + 28);
    methods[tripZip.slice(p + 46, p + 46 + nameLen).toString("utf8")] = tripZip.readUInt16LE(p + 10);
    p += 46 + nameLen;
  }
  if (F.canDeflateRaw) assert.equal(methods["旅行相册/票据/2026/高铁车票.txt"], 8);
  assert.equal(methods["旅行相册/照片/海边日出.jpg"], 0);
  eq(progress, ["0/4", "1/4", "2/4", "3/4"]);
  const py = pythonVerify(tripZip);
  if (py) {
    assert.equal(py.bad, null, "python zipfile.testzip() found a bad CRC");
    eq(py.names, names);
    assert.ok(py.utf8.every(Boolean));
  } else {
    console.log("    (python not available: skipped independent zipfile check)");
  }
});

await test("ZIP 安全与上限：包内名不合法（ZIP Slip）、读到一半失败、打包后超过单次上限都中止且不产出文件", async () => {
  const evil = { rootName: "R", emptyDirs: [], files: [{ path: "../../escape.txt", file: new File(["x"], "escape.txt") }] };
  await assert.rejects(F.buildFolderZip(evil, 1024 * 1024), (e) => e && e.code === "unsafe");
  const unreadable = { arrayBuffer: () => Promise.reject(new Error("NotReadableError")), name: "坏.txt", size: 3 };
  await assert.rejects(F.buildFolderZip({ rootName: "R", emptyDirs: [], files: [{ path: "坏.txt", file: unreadable }] }, 1024 * 1024), (e) => e && e.code === "read" && e.path === "坏.txt");
  const big = new Uint8Array(300 * 1024).map((_, i) => (i * 7919) % 251);
  await assert.rejects(F.buildFolderZip({ rootName: "R", emptyDirs: [], files: [{ path: "a.jpg", file: new File([big], "a.jpg") }] }, 100 * 1024), (e) => e && e.code === "too_large");
});

await test("发送编排：文件夹打包后与其余拖入文件一起发送；任一文件夹读不到 / 为空 / 超限则整批不发并说明原因", async () => {
  uploads.length = 0;
  toasts.length = 0;
  const loose = new File(["hi"], "便签.txt");
  await F.sendDroppedFolders({ folders: [fakeTree(TRIP), fakeTree(TRIP)], files: [loose], failures: 0 });
  assert.equal(uploads.length, 1);
  const sentNames = uploads[0].list.map((f) => f.name);
  eq(sentNames, ["便签.txt", "旅行相册.zip", "旅行相册 (2).zip"], "two folders with the same name get distinct zip names");
  assert.equal(uploads[0].list[1].type, "application/zip");
  assert.equal(uploads[0].note, "，已跳过 4 个系统文件");
  assert.equal(sandbox.state.sending, false);

  uploads.length = 0;
  await F.sendDroppedFolders({ folders: [fakeTree(TRIP), fakeTree({ 锁住的: { a: "1", b: { c: "2" } } }, { failDirs: ["/锁住的/b"] })], files: [loose], failures: 0 });
  assert.equal(uploads.length, 0, "nothing is sent when one folder is incomplete");
  assert.match(toasts.at(-1), /「锁住的」有 1 项无法读取或名称不合法（如「b」）.*未发送任何内容/);

  await F.sendDroppedFolders({ folders: [fakeTree({ 空的: {} })], files: [], failures: 0 });
  assert.match(toasts.at(-1), /文件夹「空的」是空的，未发送任何内容/);
  await F.sendDroppedFolders({ folders: [fakeTree(TRIP)], files: [], failures: 1 });
  assert.match(toasts.at(-1), /有 1 个拖入项无法读取，未发送任何内容/);
  const stored = { R: { "a.mp4": { fake: { name: "a.mp4", size: 60 * 1024 * 1024, arrayBuffer: () => assert.fail("must not read") } } } };
  await F.sendDroppedFolders({ folders: [fakeTree(stored)], files: [], failures: 0 });
  assert.match(toasts.at(-1), /「R」打包后会超过 50\.0 MB 上限/);
  assert.equal(uploads.length, 0);
});

await test("P0-1：拖入那一刻冻结收件人，打包途中改选别的目标也只发给原目标", async () => {
  uploads.length = 0;
  sandbox.state.target = { userId: "u-me", deviceId: "dev-pc", label: "我的电脑" };
  const slow = fakeTree(TRIP);
  const pending = F.sendDroppedFolders({ folders: [slow], files: [], failures: 0 });
  // 打包进行中：模拟目标被切到家人 B（界面已锁定，这里直接改状态，验证编排本身也不会改读）
  sandbox.state.target = { userId: "u-family", deviceId: "dev-b", label: "家人 B 的手机" };
  await pending;
  assert.equal(uploads.length, 1);
  eq(uploads[0].frozen, { userId: "u-me", deviceId: "dev-pc", label: "我的电脑" });
  sandbox.state.target = { userId: "u-me", deviceId: "dev-pc", label: "我的电脑" };
});

await test("P0-1：冻结的目标在打包后已不可用时整批不发，绝不改发给当前选中的目标", async () => {
  const sent = [];
  const box = {
    state: { sending: false, progress: "", phase: "ready", target: { userId: "u-family", deviceId: "dev-b" } },
    toasts: [],
    toast: (m) => box.toasts.push(m),
    gone: false,
    findDevice: (u, d) => (!box.gone && u === "u-family" && d === "dev-b" ? { device: { id: d } } : null),
    currentTarget: () => ({ userId: "u-family", deviceId: "dev-b", label: "家人 B 的手机" }),
    uploadFile: (f, t) => {
      sent.push({ name: f.name, to: t.deviceId });
      return Promise.resolve({ ok: true });
    },
    renderComposerState() {},
    renderListSlot() {},
    render() {},
    Promise,
    Array,
  };
  const uploadFiles = vm.runInNewContext(sliceBetween(DROP_JS, "  function uploadFiles(list, note, frozen) {", "  // ---------- 拖入文件夹") + "\nuploadFiles", box);
  await uploadFiles([new File(["z"], "旅行相册.zip")], "", { userId: "u-me", deviceId: "dev-pc-gone", label: "我的电脑" });
  eq(sent, [], "a vanished frozen target sends nothing");
  assert.match(box.toasts.at(-1), /发送目标「我的电脑」已不可用，未发送任何内容/);
  await uploadFiles([new File(["z"], "旅行相册.zip")], "", { userId: "u-family", deviceId: "dev-b", label: "家人 B 的手机" });
  eq(sent, [{ name: "旅行相册.zip", to: "dev-b" }]);
  // 多项发送途中冻结目标消失：已发的如实计数，剩余各项立即停止，不改发给任何别的目标
  sent.length = 0;
  box.uploadFile = (f, t) => {
    sent.push({ name: f.name, to: t.deviceId });
    box.gone = true;
    return Promise.resolve({ ok: true });
  };
  await uploadFiles([new File(["1"], "便签.txt"), new File(["2"], "A.zip"), new File(["3"], "B.zip")], "", { userId: "u-family", deviceId: "dev-b", label: "家人 B 的手机" });
  eq(sent, [{ name: "便签.txt", to: "dev-b" }]);
  assert.match(box.toasts.at(-1), /发送目标「家人 B 的手机」中途不可用，已停止：已发送 1 个，其余 2 个未发送/);
  assert.equal(box.state.sending, false);
  // 文件夹打包 / 上传期间目标按钮锁定（renderComposerState 按 targetLocked 禁用 data-op="target"，点击处理同样拦截）；
  // 文字与普通文件在提交时冻结目标，发送在途时仍可改选（drop-ui.mjs 覆盖）
  assert.match(DROP_JS, /chips\[j\]\.disabled = Boolean\(state\.targetLocked\)/);
  assert.match(DROP_JS, /if \(op === "target"\) \{\s*\/\/[^\n]*\n\s*if \(state\.targetLocked\) \{/);
});

await test("P2：全部条目都读不到时报读不到的原因而不是「空文件夹」；文件 + 空文件夹总条目不超过 5000（16 位计数绝不回绕）", async () => {
  const allBad = await F.scanDroppedFolder(fakeTree({ R: { a: { b: "1" }, c: { d: "2" } } }, { failDirs: ["/R/a", "/R/c"] }));
  assert.equal(allBad.block, "里的 2 项都无法读取或名称不合法（如「a」）");
  const dirs = {};
  for (let i = 0; i < F.FOLDER_MAX_FILES; i++) dirs[`d${i}`] = {};
  dirs["一个文件.txt"] = "x";
  const tooMany = await F.scanDroppedFolder(fakeTree({ R: dirs }));
  assert.match(tooMany.block, /文件与空文件夹合计超过 5000 项/);
  const crafted = { rootName: "R", emptyDirs: Array.from({ length: 65536 }, (_, i) => `d${i}`), files: [] };
  await assert.rejects(F.buildFolderZip(crafted, 50 * 1024 * 1024), (e) => e && e.code === "too_many");
});

await test("P1-4：读到的字节数与文件大小不一致（读取中被截断 / 修改）时整包作废", async () => {
  const lying = { name: "变了.txt", size: 10, lastModified: 0, arrayBuffer: () => Promise.resolve(new TextEncoder().encode("abc").buffer) };
  await assert.rejects(F.buildFolderZip({ rootName: "R", emptyDirs: [], files: [{ path: "变了.txt", file: lying }] }, 1024 * 1024), (e) => e && e.code === "changed" && e.path === "变了.txt");
});

await test("拖放捕获：文件夹条目走打包，普通文件取 getAsFile，二者都取不到的计为失败", () => {
  const dir = fakeTree({ D: { a: "1" } });
  const file = new File(["x"], "x.txt");
  const dt = {
    items: [
      { kind: "file", webkitGetAsEntry: () => dir },
      { kind: "file", webkitGetAsEntry: () => ({ isDirectory: false, isFile: true }), getAsFile: () => file },
      { kind: "file", webkitGetAsEntry: () => null, getAsFile: () => null },
      { kind: "string" },
    ],
  };
  const c = F.captureDroppedFolders(dt);
  assert.equal(c.folders.length, 1);
  eq(c.files.map((f) => f.name), ["x.txt"]);
  assert.equal(c.failures, 1);
});

// ---------- 服务端全链路 ----------
const ctx = await startFixtureServer({ env: { DROP_SHORTCUT_ICLOUD_URL: "", ORANGE_HUB_IOS_SHORTCUT_ICLOUD_URL: "" } });
const base = ctx.baseUrl;
const hdr = (cookie, extra = {}) => ({ Cookie: cookie, Origin: base, ...extra });
const devId = (tag) => `${tag}-${crypto.randomBytes(8).toString("hex")}`;
async function json(res) {
  const t = await res.text();
  try {
    return JSON.parse(t);
  } catch {
    return { raw: t };
  }
}
async function register(cookie, deviceId, name) {
  const r = await fetch(`${base}/api/drop/devices/register`, { method: "POST", headers: hdr(cookie, { "Content-Type": "application/json" }), body: JSON.stringify({ deviceId, name }) });
  assert.ok(r.status === 200 || r.status === 201, `register ${r.status}`);
  await r.arrayBuffer();
}
async function sendMultipart(cookie, fields, buf, name, type) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  fd.append("file", new Blob([buf], { type }), name);
  const r = await fetch(`${base}/api/drop/items`, { method: "POST", headers: hdr(cookie), body: fd });
  return { status: r.status, body: await json(r) };
}
async function download(cookie, id) {
  const r = await fetch(`${base}/api/drop/items/${id}/content?download=1`, { headers: hdr(cookie) });
  return { status: r.status, headers: r.headers, buf: Buffer.from(await r.arrayBuffer()) };
}

try {
  const pc = devId("own-pc");
  const phone = devId("own-phone");
  const famPhone = devId("fam-phone");
  await register(ctx.ownerCookie, pc, "我的电脑");
  await register(ctx.ownerCookie, phone, "我的手机");
  await register(ctx.familyCookie, famPhone, "家人手机");

  await test("服务端：文件夹 .zip（中文名、Windows 浏览器常报的 application/x-zip-compressed）按附件收发，文件名 UTF-8 原样、MIME 统一 application/zip、字节不变", async () => {
    const r = await sendMultipart(ctx.ownerCookie, { fromDeviceId: pc, toUserId: ctx.owner.id, toDeviceId: phone }, tripZip, "旅行相册.zip", "application/x-zip-compressed");
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.item.filename, "旅行相册.zip");
    assert.equal(r.body.item.mimeType, "application/zip");
    assert.equal(r.body.item.kind, "file");
    assert.equal(r.body.item.size, tripZip.length);
    const d = await download(ctx.ownerCookie, r.body.item.id);
    assert.equal(d.status, 200);
    assert.ok(d.buf.equals(tripZip), "zip bytes unchanged");
    assert.match(d.headers.get("content-disposition"), /^attachment; filename="[^"]*\.zip"; filename\*=UTF-8''%E6%97%85%E8%A1%8C%E7%9B%B8%E5%86%8C\.zip$/);
    assert.equal(d.headers.get("content-type"), "application/octet-stream", "zips are never rendered inline");
    assert.ok(readZipArchive(d.buf).some((e) => e.name === "旅行相册/照片/夜景/灯塔.png"));
    // 家人设备定向发送：只有目标家人能下载
    const f = await sendMultipart(ctx.ownerCookie, { fromDeviceId: pc, toUserId: ctx.familyUser.id, toDeviceId: famPhone }, tripZip, "给家人.zip", "application/zip");
    assert.equal(f.status, 201);
    assert.equal((await download(ctx.familyCookie, f.body.item.id)).status, 200);
    assert.equal((await download(ctx.restrictedCookie, f.body.item.id)).status, 404);
  });

  await test("服务端：声明为 application/octet-stream 的 .zip 按扩展名识别；伪装成图片的 ZIP 不会被当成可内联图片", async () => {
    const r = await sendMultipart(ctx.ownerCookie, { fromDeviceId: pc, toUserId: ctx.owner.id }, tripZip, "资料.zip", "application/octet-stream");
    assert.equal(r.status, 201);
    assert.equal(r.body.item.mimeType, "application/zip");
    const fake = await sendMultipart(ctx.ownerCookie, { fromDeviceId: pc, toUserId: ctx.owner.id }, tripZip, "x.png", "image/png");
    assert.equal(fake.status, 201);
    assert.equal(fake.body.item.kind, "file", "magic bytes decide: a zip is never an inline image");
  });

  await test("服务端：打包后超过单次上限（50 MB）的 .zip 返回 413，不落盘", async () => {
    const big = Buffer.alloc(50 * 1024 * 1024 + 10, 1);
    const r = await sendMultipart(ctx.ownerCookie, { fromDeviceId: pc, toUserId: ctx.owner.id }, big, "超大.zip", "application/zip");
    assert.equal(r.status, 413);
  });

  await test("iOS 快捷指令 / 桌面浏览器：快捷指令把文件夹存成 .zip 后经 /api/drop/shortcut/send 发送，同样以 UTF-8 文件名与 application/zip 落地", async () => {
    const created = await fetch(`${base}/api/drop/shortcut/token`, {
      method: "POST",
      headers: hdr(ctx.ownerCookie, { "Content-Type": "application/json" }),
      body: JSON.stringify({ deviceId: phone }),
    });
    assert.equal(created.status, 201);
    const token = (await created.json()).token;
    const tg = await (await fetch(`${base}/api/drop/shortcut/targets`, { headers: { Authorization: `Bearer ${token}` } })).json();
    const target = tg.targets.find((x) => x.key && x.key.includes(pc));
    assert.ok(target, "own PC is a shortcut target");
    const fd = new FormData();
    fd.append("target", target.key);
    fd.append("file", new Blob([tripZip], { type: "application/zip" }), "旅行相册.zip");
    const r = await fetch(`${base}/api/drop/shortcut/send`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: fd });
    const body = await json(r);
    assert.equal(r.status, 201, JSON.stringify(body));
    const listed = await json(await fetch(`${base}/api/drop/items?device=${encodeURIComponent(pc)}`, { headers: hdr(ctx.ownerCookie) }));
    const item = listed.items.find((x) => x.id === body.id);
    assert.equal(item.filename, "旅行相册.zip");
    assert.equal(item.mimeType, "application/zip");
    assert.ok((await download(ctx.ownerCookie, body.id)).buf.equals(tripZip));
  });

  await test("零回归：普通单文件与图片发送不受影响", async () => {
    const t = await sendMultipart(ctx.ownerCookie, { fromDeviceId: pc, toUserId: ctx.owner.id }, Buffer.from("hello"), "说明.txt", "text/plain");
    assert.equal(t.status, 201);
    assert.equal(t.body.item.mimeType, "text/plain");
    const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000d49444154789c6360f8cfc0f01f0005000201" + "e5273d5f0000000049454e44ae426082", "hex");
    const i = await sendMultipart(ctx.ownerCookie, { fromDeviceId: pc, toUserId: ctx.owner.id }, PNG, "截图.png", "image/png");
    assert.equal(i.body.item.kind, "image");
  });
} finally {
  await ctx.stop();
}

console.log(`drop-folder: ${passed} passed`);
