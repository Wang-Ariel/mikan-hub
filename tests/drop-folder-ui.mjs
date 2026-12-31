// Gate 4：小橘传书 /drop 拖入文件夹真实浏览器验收（桌面 1280 发、手机 390×844 收）：
// 主界面零新增按钮，拖入提示写明「文件夹自动打包 .zip」；多层中文目录打包成「文件夹名.zip」实时送达对方，
// 服务端存的包解开后目录与字节完整、系统文件已过滤；有读不到的子目录时整批不发并说明；普通文件拖入零回归。
// 截图写到 DROP_FOLDER_SCREENSHOT_DIR（默认系统临时目录，不进仓库）。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { startFixtureServer, readZipArchive } from "./fixture-server.mjs";

console.log("=== Gate 4: 小橘传书 /drop 拖入文件夹（自动打包 .zip） ===");
const shotDir = process.env.DROP_FOLDER_SCREENSHOT_DIR || path.join(os.tmpdir(), "mikan-drop-folder-shots");
fs.mkdirSync(shotDir, { recursive: true });
let passed = 0;
const ok = (label) => {
  passed++;
  console.log(`  [PASS] ${label}`);
};

const TRIP = {
  "旅行相册/行程安排.md": "# 三日行程\n\n- 第一天：海边日出\n- 第二天：古镇\n- 第三天：返程\n",
  "旅行相册/照片/海边日出.jpg": "ÿØÿJPEG-DATA-1",
  "旅行相册/照片/夜景/灯塔.jpg": "ÿØÿJPEG-DATA-2",
  "旅行相册/票据/2026/高铁车票.txt": "G1234 北京南 -> 上海虹桥 08:00",
  "旅行相册/票据/说明.txt": "报销用票据，按年份归档",
};

// 在页面里构造与 Chrome / Safari 一致的拖放：webkitGetAsEntry 目录项（readEntries 分批），条目里是真实 File
async function dropFolder(page, spec, opts = {}) {
  await page.evaluate(
    ({ spec, failDirs, extraFiles, delay }) => {
      const tree = {};
      for (const [rel, content] of Object.entries(spec)) {
        const segs = rel.split("/");
        let node = tree;
        for (let i = 0; i < segs.length - 1; i++) node = node[segs[i]] = node[segs[i]] || {};
        node[segs[segs.length - 1]] = content;
      }
      const latin1 = (s) => (/^[\u0000-ÿ]*$/.test(s) && s.charCodeAt(0) === 0xff ? Uint8Array.from(s, (c) => c.charCodeAt(0)) : s);
      const build = (name, node, full) => {
        if (typeof node === "string") {
          const file = new File([latin1(node)], name, { lastModified: Date.UTC(2026, 11, 31, 4) });
          return { isFile: true, isDirectory: false, name, fullPath: full, file: (cb) => setTimeout(() => cb(file), 0) };
        }
        const kids = Object.entries(node).map(([k, v]) => build(k, v, `${full}/${k}`));
        return {
          isFile: false,
          isDirectory: true,
          name,
          fullPath: full,
          createReader: () => {
            let pos = 0;
            return {
              readEntries: (cb, err) =>
                setTimeout(() => {
                  if (failDirs.includes(full)) return err(new Error("NotReadableError"));
                  const batch = kids.slice(pos, pos + 2);
                  pos += 2;
                  cb(batch);
                }, delay),
            };
          },
        };
      };
      const roots = Object.entries(tree).map(([k, v]) => build(k, v, `/${k}`));
      const items = roots.map((r) => ({ kind: "file", type: "", webkitGetAsEntry: () => r, getAsFile: () => new File([], r.name) }));
      const looseFiles = (extraFiles || []).map(([n, c]) => new File([c], n, { type: "text/plain" }));
      for (const f of looseFiles) items.push({ kind: "file", type: f.type, webkitGetAsEntry: () => ({ isFile: true, isDirectory: false, name: f.name }), getAsFile: () => f });
      const dt = { items, files: roots.map((r) => new File([], r.name)).concat(looseFiles), types: ["Files"] };
      const ev = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(ev, "dataTransfer", { value: dt });
      document.body.dispatchEvent(ev);
    },
    { spec, failDirs: opts.failDirs || [], extraFiles: opts.extraFiles || [], delay: opts.delay || 0 }
  );
}

const ctx = await startFixtureServer({ env: { DROP_SHORTCUT_ICLOUD_URL: "", ORANGE_HUB_IOS_SHORTCUT_ICLOUD_URL: "" } });
const base = ctx.baseUrl;
let browser;
try {
  browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}) });
  const token = ctx.ownerCookie.replace("access_token=", "");
  const open = async (viewport, ua) => {
    const c = await browser.newContext({ viewport, deviceScaleFactor: viewport.width < 500 ? 2 : 1, userAgent: ua, serviceWorkers: "block" });
    await c.addCookies([{ name: "access_token", value: token, url: base }]);
    const page = await c.newPage();
    page.setDefaultTimeout(10000);
    page.errors = [];
    page.on("pageerror", (err) => page.errors.push(err.message));
    await page.goto(`${base}/drop`);
    await page.locator(".drop-live.is-live").waitFor();
    page.deviceId = await page.evaluate(() => localStorage.getItem("orangeDrop.deviceId"));
    return page;
  };
  const phone = await open(
    { width: 390, height: 844 },
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"
  );
  const desk = await open({ width: 1280, height: 800 }, "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36");
  await desk.reload();
  await desk.locator(".drop-live.is-live").waitFor();
  const chip = desk.locator(`.drop-device[data-device="${phone.deviceId}"]`);
  await chip.click();
  assert.equal(await chip.getAttribute("aria-pressed"), "true");

  // 主界面零新增按钮：仍只有「选择文件」「发送」两个动作；拖入时的提示写明文件夹会自动打包
  assert.deepEqual(await desk.locator(".drop-actions .btn").allInnerTexts(), ["选择文件", "发送"]);
  await desk.evaluate(() => {
    const ev = new Event("dragenter", { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "dataTransfer", { value: { types: ["Files"] } });
    document.body.dispatchEvent(ev);
  });
  await desk.locator("#drop-dropzone:not([hidden])").waitFor();
  assert.match(await desk.locator("#drop-dropzone").innerText(), /松开即可发送 · 文件夹自动打包 \.zip/);
  await desk.screenshot({ path: path.join(shotDir, "01-desktop-drop-folder-hint.png") });
  ok("主界面零新增按钮；拖入时提示「松开即可发送 · 文件夹自动打包 .zip」");

  // 正常：多层中文目录 + 系统文件 + 空目录 → 「旅行相册.zip」实时送达手机
  await dropFolder(desk, { ...TRIP, "旅行相册/.DS_Store": "junk", "旅行相册/照片/Thumbs.db": "junk", "旅行相册/__MACOSX/._x": "junk" });
  await desk.locator("#drop-dropzone").waitFor({ state: "hidden" });
  await desk.waitForFunction(() => /1 个文件已发送到 .*，已跳过 2 个系统文件/.test(document.querySelector("#drop-toast")?.textContent || ""));
  await desk.screenshot({ path: path.join(shotDir, "02-desktop-folder-sent.png") });
  const received = phone.locator(".drop-item", { hasText: "旅行相册.zip" });
  await received.waitFor();
  await phone.locator("#drop-toast").waitFor({ state: "hidden", timeout: 8000 }).catch(() => {});
  await received.scrollIntoViewIfNeeded();
  await phone.screenshot({ path: path.join(shotDir, "03-phone-received-folder-zip.png") });
  const list = await (await fetch(`${base}/api/drop/items?device=${encodeURIComponent(phone.deviceId)}`, { headers: { Cookie: ctx.ownerCookie } })).json();
  const item = list.items.find((x) => x.filename === "旅行相册.zip");
  assert.ok(item, "zip item exists");
  assert.equal(item.mimeType, "application/zip");
  const zr = await fetch(`${base}/api/drop/items/${item.id}/content?download=1`, { headers: { Cookie: ctx.ownerCookie } });
  assert.equal(zr.status, 200);
  const entries = readZipArchive(Buffer.from(await zr.arrayBuffer()));
  const files = entries.filter((e) => !e.name.endsWith("/"));
  assert.deepEqual(files.map((e) => e.name).sort(), Object.keys(TRIP).sort());
  assert.ok(entries.every((e) => e.name.startsWith("旅行相册/")));
  for (const e of files) {
    const want = TRIP[e.name];
    const expected = want.charCodeAt(0) === 0xff ? Buffer.from(want, "latin1") : Buffer.from(want, "utf8");
    assert.ok(e.data.equals(expected), `bytes of ${e.name}`);
  }
  ok("拖入多层中文目录：自动打包「旅行相册.zip」实时送达手机；包内目录与字节完整，.DS_Store / Thumbs.db / __MACOSX 已过滤");

  // 文件夹 + 普通文件混拖：文件原样发送，文件夹打包
  await desk.locator("#drop-toast").waitFor({ state: "hidden", timeout: 8000 }).catch(() => {});
  await dropFolder(desk, { "资料/一.txt": "一", "资料/子目录/二.txt": "二" }, { extraFiles: [["便签.txt", "混拖的单个文件"]] });
  await desk.waitForFunction(() => /2 个文件已发送到/.test(document.querySelector("#drop-toast")?.textContent || ""));
  await phone.locator(".drop-item", { hasText: "资料.zip" }).waitFor();
  await phone.locator(".drop-item", { hasText: "便签.txt" }).waitFor();
  ok("文件夹与普通文件混拖：便签.txt 原样发送、资料 打包成 资料.zip，一次送达");

  // P0-1：拖入时选中手机 → 打包期间尝试改选家人「member」→ 按钮已锁定，最终只发给手机，家人收不到
  await desk.locator("#drop-toast").waitFor({ state: "hidden", timeout: 8000 }).catch(() => {});
  const memberChip = desk.locator('.drop-person', { hasText: "member" });
  const memberId = await memberChip.getAttribute("data-user");
  await dropFolder(desk, { "冻结目标/a.txt": "a", "冻结目标/子/b.txt": "b", "冻结目标/子/孙/c.txt": "c" }, { delay: 400 });
  await desk.waitForFunction(() => document.querySelector('[data-op="target"]')?.disabled === true);
  assert.equal(await memberChip.isDisabled(), true, "target chips are locked while packing");
  await desk.evaluate(() => document.querySelector(".drop-person").click());
  assert.equal(await chip.getAttribute("aria-pressed"), "true", "the frozen target stays selected");
  await desk.waitForFunction(() => /1 个文件已发送到/.test(document.querySelector("#drop-toast")?.textContent || ""), null, { timeout: 15000 });
  await phone.locator(".drop-item", { hasText: "冻结目标.zip" }).waitFor();
  const famList = await (await fetch(`${base}/api/drop/items?device=`, { headers: { Cookie: ctx.ownerCookie } })).json();
  const frozenItem = famList.items.find((x) => x.filename === "冻结目标.zip");
  assert.ok(frozenItem && frozenItem.to && frozenItem.to.deviceId === phone.deviceId, `sent to the frozen device only: ${JSON.stringify(frozenItem && frozenItem.to)}`);
  assert.notEqual(frozenItem.to.userId, memberId);
  assert.equal(await memberChip.isDisabled(), false, "chips unlock after sending");
  ok("P0-1：拖入时冻结收件人；打包期间目标按钮锁定、强点也无效，最终只发给原目标，结束后自动解锁");

  // 负向：子目录读不到 → 整批不发，如实说明
  const before = (await (await fetch(`${base}/api/drop/items?device=${encodeURIComponent(phone.deviceId)}`, { headers: { Cookie: ctx.ownerCookie } })).json()).items.length;
  await desk.locator("#drop-toast").waitFor({ state: "hidden", timeout: 8000 }).catch(() => {});
  await dropFolder(desk, { "家庭文档/a.txt": "a", "家庭文档/加密/b.txt": "b" }, { failDirs: ["/家庭文档/加密"] });
  await desk.waitForFunction(() => /「家庭文档」有 1 项无法读取或名称不合法（如「加密」），未发送任何内容/.test(document.querySelector("#drop-toast")?.textContent || ""));
  await desk.screenshot({ path: path.join(shotDir, "04-desktop-folder-partial-blocked.png") });
  const after = (await (await fetch(`${base}/api/drop/items?device=${encodeURIComponent(phone.deviceId)}`, { headers: { Cookie: ctx.ownerCookie } })).json()).items.length;
  assert.equal(after, before, "nothing is sent for an incomplete folder");
  assert.equal(await desk.locator('[data-op="send"]').isDisabled(), false, "composer is usable again");
  // 负向：空文件夹
  await desk.locator("#drop-toast").waitFor({ state: "hidden", timeout: 8000 }).catch(() => {});
  await desk.evaluate(() => {
    const empty = { isFile: false, isDirectory: true, name: "空的", fullPath: "/空的", createReader: () => ({ readEntries: (cb) => setTimeout(() => cb([]), 0) }) };
    const dt = { items: [{ kind: "file", webkitGetAsEntry: () => empty }], files: [new File([], "空的")], types: ["Files"] };
    const ev = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "dataTransfer", { value: dt });
    document.body.dispatchEvent(ev);
  });
  await desk.waitForFunction(() => /文件夹「空的」是空的，未发送任何内容/.test(document.querySelector("#drop-toast")?.textContent || ""));
  ok("有读不到的子目录 / 空文件夹：整批不发并说明原因，输入区随即恢复可用");

  // 零回归：普通文件拖入（无目录项）照旧直接发送
  await desk.locator("#drop-toast").waitFor({ state: "hidden", timeout: 8000 }).catch(() => {});
  await desk.evaluate(() => {
    const f = new File(["plain"], "普通文件.txt", { type: "text/plain" });
    const dt = { items: [{ kind: "file", webkitGetAsEntry: () => ({ isFile: true, isDirectory: false, name: f.name }), getAsFile: () => f }], files: [f], types: ["Files"] };
    const ev = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "dataTransfer", { value: dt });
    document.body.dispatchEvent(ev);
  });
  await phone.locator(".drop-item", { hasText: "普通文件.txt" }).waitFor();
  // 拖入纯文字不被拦截（不当成文件）
  const textDropPrevented = await desk.evaluate(() => {
    const ev = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "dataTransfer", { value: { items: [{ kind: "string" }], files: [], types: ["text/plain"] } });
    document.body.dispatchEvent(ev);
    return ev.defaultPrevented;
  });
  assert.equal(textDropPrevented, false);
  ok("零回归：普通文件拖入照旧直接发送；拖入纯文字不被当成文件拦截");

  for (const p of [desk, phone]) {
    const r = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(r <= 1, `horizontal overflow ${r}`);
    assert.deepEqual(p.errors, [], `page errors: ${p.errors.join(" | ")}`);
  }
  ok("桌面 1280 / 手机 390 无横向溢出、零页面错误");
  console.log(`  screenshots: ${shotDir}`);
} finally {
  if (browser) await browser.close();
  await ctx.stop();
}
console.log(`drop-folder-ui: ${passed} passed`);
