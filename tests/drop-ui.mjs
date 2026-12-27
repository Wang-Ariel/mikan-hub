// Gate 4：小橘传书（Orange Drop）极简 PWA /drop 真实浏览器验收（专供 iPhone 主屏幕收件；零令牌「选设备 / 选家人」方案）。
// 1280×800 桌面 + 390×844 / 412×915 手机：主界面零新增入口、设置页极简卡片、打开即自动登记设备、
// 「我的设备 / 家人设备」分组点选、本机改名、移除旧设备、定向实时收发与隔离、mutationSeq 防旧快照覆盖、
// 混合上传汇总、单设备轻提示、刷新保态与 Service Worker 不缓存；
// 以及锁屏通知（iOS Safari 非主屏幕引导 / 主屏幕 standalone 一键开启并真实收到加密推送 / Service Worker 展示与点击）
// 与「iPhone 分享菜单设置」弹窗生成 / 复制 / 重新生成 / 停用密钥全闭环（亮 / 暗色）。
// 截图仅在设置 DROP_UI_SCREENSHOT_DIR 或 UI_GUARD_SCREENSHOT_DIR 时写入（仓库外的临时目录）。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createRequire } from "node:module";
import { chromium } from "playwright";
import { REPO_ROOT, startFixtureServer } from "./fixture-server.mjs";
import { makeBrowserSubscription, startMockPushService, verifyVapidHeader } from "./drop-push-mock.mjs";

console.log("=== Gate 4: Orange Drop UI (desktop 1280x800 + mobile 390x844 / 412x915) ===");
const SHOT_DIR = process.env.DROP_UI_SCREENSHOT_DIR || process.env.UI_GUARD_SCREENSHOT_DIR || "";
if (SHOT_DIR) fs.mkdirSync(SHOT_DIR, { recursive: true });

// 纯 Node 生成 64×32 的真实 PNG（零依赖），用于粘贴截图
function makePng(w, h) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const x of buf) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = y * (w * 3 + 1) + 1 + x * 3;
      raw[o] = 234;
      raw[o + 1] = 88 + ((x * 2) % 120);
      raw[o + 2] = 12 + y * 4;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
const PNG_B64 = makePng(64, 32).toString("base64");

const dropPush = createRequire(import.meta.url)(path.join(REPO_ROOT, "family-hub", "drop-push.js"));
const ICLOUD_SHORTCUT = "https://www.icloud.com/shortcuts/0123456789abcdef0123456789abcdef";
const mockPush = await startMockPushService();
const ctx = await startFixtureServer({
  env: {
    NODE_EXTRA_CA_CERTS: mockPush.certPath,
    DROP_PUSH_TEST_ENDPOINT_ORIGINS: mockPush.origin,
    // 走旧变量名：新变量显式置空，宿主环境里的 DROP_SHORTCUT_ICLOUD_URL 不会干扰
    DROP_SHORTCUT_ICLOUD_URL: "",
    ORANGE_HUB_IOS_SHORTCUT_ICLOUD_URL: ICLOUD_SHORTCUT,
  },
});
const base = ctx.baseUrl;
let browser;
// 通知权限只有新版无头 Chromium（channel: chromium）能真实授予；旧的 headless shell 永远返回 denied
let notifyBrowser;
async function getNotifyBrowser() {
  if (!notifyBrowser) notifyBrowser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || "chromium" });
  return notifyBrowser;
}
let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  [PASS] ${name}`);
}

async function shot(page, name) {
  if (!SHOT_DIR) return;
  await page.locator("#drop-toast").waitFor({ state: "hidden", timeout: 5000 }).catch(() => {});
  await page.screenshot({ path: path.join(SHOT_DIR, name), fullPage: name.startsWith("drop-list") });
}

async function newPage(viewport, cookie, opts = {}) {
  const context = await (opts.browser || browser).newContext({
    viewport,
    deviceScaleFactor: viewport.width < 500 ? 2 : 1,
    serviceWorkers: opts.serviceWorkers || "block",
    userAgent: opts.userAgent,
    hasTouch: Boolean(opts.hasTouch),
    colorScheme: opts.colorScheme || "light",
  });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: base });
  if (cookie) await context.addCookies([{ name: "access_token", value: cookie.replace("access_token=", ""), url: base }]);
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.errors = [];
  page.on("pageerror", (err) => page.errors.push(err.message));
  return page;
}

// 无横向溢出、可见按钮高度 >= 34px、同一行按钮高度一致。
async function assertLayoutHealthy(page, label) {
  const r = await page.evaluate(() => {
    const doc = document.documentElement;
    const out = { overflow: doc.scrollWidth - doc.clientWidth, small: [], rows: [] };
    const btns = [...document.querySelectorAll(".btn")].filter((b) => {
      const rect = b.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && getComputedStyle(b).visibility !== "hidden";
    });
    for (const b of btns) {
      const rect = b.getBoundingClientRect();
      if (rect.height < 34) out.small.push(`${b.textContent.trim()}:${rect.height}`);
      if (rect.right > doc.clientWidth + 0.5 || rect.left < -0.5) out.small.push(`offscreen:${b.textContent.trim()}`);
    }
    for (const row of document.querySelectorAll(".action-grid-2")) {
      const hs = [...row.children].map((c) => c.getBoundingClientRect().height).filter((h) => h > 0);
      if (hs.length > 1) out.rows.push(Math.max(...hs) - Math.min(...hs));
    }
    return out;
  });
  assert.ok(r.overflow <= 0, `${label}: horizontal overflow ${r.overflow}px`);
  assert.deepEqual(r.small, [], `${label}: undersized / clipped buttons`);
  for (const spread of r.rows) assert.ok(spread <= 2, `${label}: uneven action row (${spread}px)`);
}

// 无头 Chromium 连不上真实推送服务：用测试生成的真实 P-256 订阅密钥替身（只替换浏览器 → 推送服务这一跳）
async function stubPushService(page, subJson) {
  await page.addInitScript((sj) => {
    const make = (keyBytes) => ({
      endpoint: sj.endpoint,
      options: { userVisibleOnly: true, applicationServerKey: new Uint8Array(keyBytes).buffer },
      toJSON() {
        return { endpoint: sj.endpoint, expirationTime: null, keys: sj.keys };
      },
      async unsubscribe() {
        // localStorage.__failUnsub = "1" 模拟浏览器退订失败（返回 false）
        if (localStorage.getItem("__failUnsub") === "1") return false;
        localStorage.removeItem("__stubSubKey");
        current = null;
        return true;
      },
    });
    // 浏览器订阅跨刷新保留（真实浏览器的 PushSubscription 也是持久的）
    let current = null;
    try {
      const saved = JSON.parse(localStorage.getItem("__stubSubKey") || "null");
      if (Array.isArray(saved)) current = make(saved);
    } catch {}
    PushManager.prototype.getSubscription = async function () {
      return current;
    };
    PushManager.prototype.subscribe = async function (opts) {
      const key = opts && opts.applicationServerKey;
      const bytes = key instanceof Uint8Array ? key : new Uint8Array(key);
      window.__dropSubscribeKey = Array.from(bytes);
      localStorage.setItem("__stubSubKey", JSON.stringify(Array.from(bytes)));
      current = make(Array.from(bytes));
      return current;
    };
  }, subJson);
}

async function waitLive(page) {
  await page.locator(".drop-live.is-live").waitFor({ timeout: 8000 });
}

async function pasteText(page, text) {
  await page.evaluate((t) => {
    const dt = new DataTransfer();
    dt.setData("text/plain", t);
    document.body.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  }, text);
}

async function pasteImage(page) {
  await page.evaluate((b64) => {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], "image.png", { type: "image/png" }));
    document.body.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  }, PNG_B64);
}

const MAC_SAFARI_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
const UA = {
  windows: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
  iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
  harmony: "Mozilla/5.0 (Phone; OpenHarmony 5.0; HarmonyOS 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0 ArkWeb/4.1 Mobile Safari/537.36",
  mac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
};

async function openDrop(viewport, cookie, ua, opts = {}) {
  const page = await newPage(viewport, cookie, { userAgent: ua, ...opts });
  await page.goto(`${base}/drop`);
  await waitLive(page);
  page.deviceId = await page.evaluate(() => localStorage.getItem("orangeDrop.deviceId"));
  return page;
}

function chip(page, deviceId) {
  return page.locator(`.drop-device[data-device="${deviceId}"]`);
}

async function selectTarget(page, deviceId) {
  await chip(page, deviceId).click();
  assert.equal(await chip(page, deviceId).getAttribute("aria-pressed"), "true");
}

async function sendFromPage(page, text) {
  await page.fill("#drop-text", text);
  await page.click('[data-op="send"]');
}

try {
  browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}) });

  // 主界面零新增入口；设置弹窗里的「小橘传书」打开卡片只在 iOS / iPadOS Safari 显示
  const ANDROID_APP_UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0 Mobile Safari/537.36 FamilyHubAndroid/0.1.2";
  const IPAD_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
  // 第三方 App 内嵌的 WKWebView（如微信）没有「Safari/」；Safari 主屏幕 Web App 同样没有，但 navigator.standalone === true
  const IOS_WKWEBVIEW_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.50(0x1800322d) NetType/WIFI Language/zh_CN";
  const IOS_HOMESCREEN_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
  const IOS_CHROME_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0 Mobile/15E148 Safari/604.1";
  const ANDROID_CHROME_UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36";
  const WINDOWS_EDGE_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0";
  const MAC_EDGE_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0";
  for (const vp of [
    { width: 390, height: 844, tag: "iphone-safari-390", ua: UA.iphone, show: true },
    { width: 820, height: 1180, tag: "ipad-safari-820", ua: IPAD_UA, touch: true, show: true },
    { width: 390, height: 844, tag: "android-app-390", ua: ANDROID_APP_UA, show: false },
    { width: 1280, height: 800, tag: "windows-1280", ua: UA.windows, show: false },
    { width: 1280, height: 800, tag: "mac-chrome-1280", ua: UA.mac, show: true, mac: true },
    { width: 1280, height: 800, tag: "mac-safari-1280", ua: IPAD_UA, show: true, mac: true },
    { width: 1280, height: 800, tag: "mac-edge-1280", ua: MAC_EDGE_UA, show: true, mac: true },
    { width: 390, height: 844, tag: "android-chrome-390", ua: ANDROID_CHROME_UA, show: false },
    { width: 1280, height: 800, tag: "windows-edge-1280", ua: WINDOWS_EDGE_UA, show: false },
    { width: 390, height: 844, tag: "iphone-chrome-390", ua: IOS_CHROME_UA, show: false },
    { width: 390, height: 844, tag: "iphone-wkwebview-390", ua: IOS_WKWEBVIEW_UA, show: false },
    { width: 390, height: 844, tag: "iphone-homescreen-390", ua: IOS_HOMESCREEN_UA, standalone: true, show: true },
  ]) {
    await test(`主界面零新增入口；设置页「小橘传书」卡片${vp.show ? "仅说明与「打开」" : "不显示"}（${vp.tag}）`, async () => {
      const page = await newPage({ width: vp.width, height: vp.height }, ctx.ownerCookie, { userAgent: vp.ua, hasTouch: vp.touch });
      if (vp.touch) await page.addInitScript(() => Object.defineProperty(navigator, "maxTouchPoints", { get: () => 5 }));
      if (vp.standalone) await page.addInitScript(() => Object.defineProperty(navigator, "standalone", { get: () => true }));
      await page.goto(`${base}/`);
      await page.locator(".topbar").waitFor();
      await page.waitForTimeout(400);
      const main = await page.evaluate(() => ({
        text: document.body.innerText,
        dropLinks: document.querySelectorAll('a[href="/drop"], [data-action*="drop"]').length,
      }));
      assert.ok(!main.text.includes("小橘传书") && !main.text.includes("瞬传"), "主界面不应出现小橘传书入口");
      assert.equal(main.dropLinks, 0);
      await page.click('[data-action="nav-mine"]');
      await page.waitForTimeout(300);
      assert.equal(await page.locator('a[href="/drop"]').count(), 0, "「我的」页面不应出现小橘传书入口");
      await page.click('[data-action="open-settings"]');
      await page.locator('[data-action="signout"]').waitFor();
      const card = page.locator("#drop-settings-card");
      if (!vp.show) {
        assert.equal(await card.count(), 0, `${vp.tag} 不应显示网页入口`);
        assert.equal(await page.locator('a[href="/drop"]').count(), 0);
      } else {
        await card.waitFor();
        assert.equal(await card.locator('a[href="/drop"]').count(), 1);
        assert.equal(await card.locator("input, textarea, select, button").count(), 0, "设置卡片不含任何表单或按钮");
        const text = await card.textContent();
        assert.ok(text.includes("小橘传书") && !text.includes("瞬传"));
        assert.equal(await card.getAttribute("data-drop-platform"), vp.mac ? "mac" : "ios");
        if (vp.mac) {
          assert.ok(text.includes("在 Mac 上收发") && text.includes("程序坞"), text);
          assert.ok(vp.tag === "mac-safari-1280" ? text.includes("文件 → 添加到程序坞") : text.includes("安装为应用"), text);
          assert.ok(!text.includes("添加到主屏幕"));
        } else {
          assert.ok(text.includes("添加到主屏幕"));
          assert.ok(!text.includes("程序坞"));
        }
        assert.ok(!/令牌|快捷指令|脚本|Token/i.test(text), "不出现令牌 / 快捷指令 / 脚本");
        await card.scrollIntoViewIfNeeded();
        await shot(page, `settings-drop-${vp.tag}.png`);
      }
      await assertLayoutHealthy(page, `settings ${vp.tag}`);
      assert.deepEqual(page.errors, []);
      await page.context().close();
    });
  }

  await test("/drop 未登录引导登录", async () => {
    const anon = await newPage({ width: 390, height: 844 }, "");
    await anon.goto(`${base}/drop`);
    await anon.locator(".drop-login").waitFor();
    assert.ok((await anon.locator(".drop-login").textContent()).includes("请先登录"));
    await anon.context().close();
  });

  let fam;
  let phone;
  let desk;
  let other;
  await test("打开即自动登记：按系统识别默认名；「我的设备 / 家人设备」分组展示成员名、设备名与在线绿点；首次初始化才自动选默认目标", async () => {
    fam = await openDrop({ width: 390, height: 844 }, ctx.familyCookie, UA.harmony);
    other = await openDrop({ width: 390, height: 844 }, ctx.restrictedCookie, UA.mac);
    phone = await openDrop({ width: 390, height: 844 }, ctx.ownerCookie, UA.iphone);
    desk = await openDrop({ width: 1280, height: 800 }, ctx.ownerCookie, UA.windows);
    for (const p of [fam, other, phone, desk]) assert.match(p.deviceId, /^[a-f0-9]{32}$/);
    assert.equal(await desk.locator(".bottom-nav, .topbar").count(), 0, "/drop 不挂主导航");
    // 桌面：我的设备含本机 + iPhone；家人设备含家人的鸿蒙手机与另一位成员的 Mac
    const mine = desk.locator("#drop-mine");
    await mine.locator(`.drop-device[data-device="${phone.deviceId}"]`).waitFor();
    assert.ok((await chip(desk, desk.deviceId).textContent()).includes("本机"));
    assert.ok((await chip(desk, desk.deviceId).textContent()).includes("Windows 电脑"));
    assert.ok((await chip(desk, phone.deviceId).textContent()).includes("iPhone"));
    const famChip = desk.locator("#drop-family").locator(`.drop-device[data-device="${fam.deviceId}"]`);
    await famChip.waitFor();
    assert.ok((await famChip.textContent()).includes("鸿蒙手机"));
    assert.ok((await famChip.locator(".drop-device-owner").textContent()).trim().length > 0, "家人设备标明成员名");
    await desk.locator("#drop-family").locator(`.drop-device[data-device="${other.deviceId}"]`).waitFor();
    assert.equal(await famChip.locator(".drop-device-dot.is-online").count(), 1, "家人在线显示绿点");
    // 默认目标：自己的另一台设备（iPhone）
    assert.equal(await chip(desk, phone.deviceId).getAttribute("aria-pressed"), "true");
    // 手机打开时还没有其他设备：首次初始化默认发给本机暂存；之后桌面上线也不会被静默改选
    assert.equal(await chip(phone, phone.deviceId).getAttribute("aria-pressed"), "true");
    assert.equal(await chip(phone, desk.deviceId).getAttribute("aria-pressed"), "false");
  });

  await test("本机就地改名：手机改成「我的 iPhone」，桌面实时看到新名字", async () => {
    await phone.click('[data-op="rename"]');
    await phone.fill("#drop-rename-input", "我的 iPhone");
    await phone.click('[data-op="rename-save"]');
    await phone.locator("#drop-toast", { hasText: "已改名" }).waitFor();
    await desk.locator(`.drop-device[data-device="${phone.deviceId}"]`, { hasText: "我的 iPhone" }).waitFor();
    assert.ok((await chip(phone, phone.deviceId).textContent()).includes("我的 iPhone"));
  });

  await test("点选自己的设备发送：手机实时收到并标记「发给本机」，链接可点、可复制；家人完全看不到", async () => {
    await selectTarget(desk, phone.deviceId);
    await sendFromPage(desk, "会议链接 https://example.com/meet?id=42 见");
    await desk.locator("#drop-toast", { hasText: "已发送到 我的 iPhone" }).waitFor();
    const item = phone.locator(".drop-item", { hasText: "会议链接" });
    await item.waitFor();
    assert.ok((await item.textContent()).includes("发给本机"));
    assert.equal(await item.locator('a[href="https://example.com/meet?id=42"]').count(), 1);
    assert.equal(await desk.inputValue("#drop-text"), "");
    await item.locator('[data-op="copy"]').click();
    assert.equal(await phone.evaluate(() => navigator.clipboard.readText()), "会议链接 https://example.com/meet?id=42 见");
    await fam.waitForTimeout(500);
    assert.equal(await fam.locator(".drop-item", { hasText: "会议链接" }).count(), 0);
  });

  await test("手机 Ctrl+V 截图秒传到电脑；电脑空白处粘贴文字直接发给手机", async () => {
    await selectTarget(phone, desk.deviceId);
    await pasteImage(phone);
    await desk.locator(".drop-item.drop-kind-image.is-for-me img").waitFor();
    await desk.waitForFunction(() => {
      const el = document.querySelector(".drop-item.drop-kind-image img");
      return el && el.complete && el.naturalWidth === 64;
    });
    await desk.locator("body").click({ position: { x: 5, y: 790 } });
    await pasteText(desk, "Ctrl+V 直接发送的文字");
    await phone.locator(".drop-item", { hasText: "Ctrl+V 直接发送的文字" }).waitFor();
  });

  await test("点选家人设备发送：只有该家人实时收到，另一位家庭成员看不到；家人可下载、可删除", async () => {
    await selectTarget(desk, fam.deviceId);
    await desk.setInputFiles("#drop-file", { name: "旅行清单 2026.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4 drop e2e") });
    const card = fam.locator(".drop-item", { hasText: "旅行清单 2026.pdf" });
    await card.waitFor();
    assert.ok((await card.textContent()).includes("发给本机"));
    const href = await card.locator("a[download]").getAttribute("href");
    const res = await fam.request.get(`${base}${href}`);
    assert.equal((await res.body()).toString(), "%PDF-1.4 drop e2e");
    await sendFromPage(desk, "今晚 7 点吃饭");
    await fam.locator(".drop-item", { hasText: "今晚 7 点吃饭" }).waitFor();
    await other.waitForTimeout(600);
    const otherText = await other.locator("#drop-list-slot").textContent();
    assert.ok(!otherText.includes("今晚 7 点吃饭") && !otherText.includes("旅行清单"), "另一位家庭成员不得看到");
    await shot(fam, "drop-family-mobile-390.png");
    const del = card.locator('[data-op="delete"]');
    await del.click();
    assert.equal((await del.textContent()).trim(), "确认删除");
    await del.click();
    await card.waitFor({ state: "detached" });
    await desk.locator(".drop-item", { hasText: "旅行清单 2026.pdf" }).waitFor({ state: "detached" });
  });

  await test("点选「家人」按人发送：不指定设备，该家人名下设备都收到并标为发给本机；另一位家人收不到；路由显示「（全部设备）」", async () => {
    const person = desk.locator("#drop-people").locator(`.drop-device[data-user="${ctx.familyUser.id}"][data-device=""]`);
    await person.waitFor();
    assert.ok((await person.textContent()).includes("台设备都能收到"));
    await person.click();
    assert.equal(await person.getAttribute("aria-pressed"), "true");
    const posted = desk.waitForRequest((r) => r.url().endsWith("/api/drop/items") && r.method() === "POST");
    await sendFromPage(desk, "按人发送给家人的全部设备");
    const body = JSON.parse((await posted).postData() || "{}");
    assert.equal(body.toUserId, ctx.familyUser.id);
    assert.ok(!("toDeviceId" in body), "按人发送不带 toDeviceId");
    const card = fam.locator(".drop-item", { hasText: "按人发送给家人的全部设备" });
    await card.waitFor();
    assert.ok((await card.textContent()).includes("发给本机"));
    const mineCard = desk.locator(".drop-item", { hasText: "按人发送给家人的全部设备" });
    await mineCard.waitFor();
    assert.ok((await mineCard.textContent()).includes("（全部设备）"));
    await other.waitForTimeout(600);
    assert.ok(!(await other.locator("#drop-list-slot").textContent()).includes("按人发送给家人的全部设备"));
    await desk.locator("#drop-people").scrollIntoViewIfNeeded();
    await shot(desk, "drop-people-desktop-1280.png");
    await selectTarget(desk, fam.deviceId);
  });

  await test("提交即冻结目标设备：发送在途时改选别的设备，本次仍发往原设备，新草稿不被清空", async () => {
    await selectTarget(desk, phone.deviceId);
    const held = [];
    await desk.route("**/api/drop/items", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      await new Promise((r) => held.push(r));
      return route.continue();
    });
    await sendFromPage(desk, "冻结目标的文字");
    while (!held.length) await desk.waitForTimeout(50);
    await selectTarget(desk, fam.deviceId);
    await desk.fill("#drop-text", "发送期间新打的草稿");
    held.shift()();
    await desk.locator("#drop-toast", { hasText: "已发送到 我的 iPhone" }).waitFor();
    await phone.locator(".drop-item", { hasText: "冻结目标的文字" }).waitFor();
    assert.equal(await fam.locator(".drop-item", { hasText: "冻结目标的文字" }).count(), 0);
    assert.equal(await desk.inputValue("#drop-text"), "发送期间新打的草稿");
    await desk.unroute("**/api/drop/items");
    await desk.fill("#drop-text", "");
  });

  await test("批量混合上传：同批有成功有失败时汇总「成功 X 个，失败 Y 个」并保留失败原因", async () => {
    await selectTarget(phone, desk.deviceId);
    await phone.route("**/api/drop/items", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      if ((route.request().postData() || "").includes("mix-b.txt")) {
        return route.fulfill({ status: 507, contentType: "application/json", body: JSON.stringify({ statusCode: 507, error: "quota_exceeded", message: "小橘传书空间已满" }) });
      }
      return route.continue();
    });
    await phone.setInputFiles("#drop-file", [
      { name: "mix-a.txt", mimeType: "text/plain", buffer: Buffer.from("ok") },
      { name: "mix-b.txt", mimeType: "text/plain", buffer: Buffer.from("fail") },
    ]);
    const t = phone.locator("#drop-toast", { hasText: "成功 1 个，失败 1 个" });
    await t.waitFor();
    assert.ok((await t.textContent()).includes("「mix-b.txt」小橘传书空间已满"));
    await desk.locator(".drop-item", { hasText: "mix-a.txt" }).waitFor();
    await phone.unroute("**/api/drop/items");
  });

  await test("实时收件 + mutationSeq：补拉列表在途时发生 SSE 删除与新增，旧快照迟到也不会让已删复活、新条目消失", async () => {
    const victim = await (await fetch(`${base}/api/drop/items`, {
      method: "POST",
      headers: { Cookie: ctx.ownerCookie, Origin: base, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "补拉期间将被删除", fromDevice: phone.deviceId, toUser: ctx.owner.id, toDevice: desk.deviceId }),
    })).json();
    await desk.locator(".drop-item", { hasText: "补拉期间将被删除" }).waitFor();
    let release;
    const gate = new Promise((r) => (release = r));
    let captured;
    const fetched = new Promise((r) => (captured = r));
    let intercepted = 0;
    await desk.route("**/api/drop/items?**", async (route) => {
      if (route.request().method() !== "GET" || intercepted++ > 0) return route.continue();
      const stale = await route.fetch();
      const body = await stale.text();
      captured();
      await gate;
      return route.fulfill({ response: stale, body });
    });
    await desk.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await fetched;
    await fetch(`${base}/api/drop/items/${victim.item.id}`, { method: "DELETE", headers: { Cookie: ctx.ownerCookie, Origin: base } });
    await desk.locator(".drop-item", { hasText: "补拉期间将被删除" }).waitFor({ state: "detached" });
    await fetch(`${base}/api/drop/items`, {
      method: "POST",
      headers: { Cookie: ctx.ownerCookie, Origin: base, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "补拉期间新增的条目", fromDevice: phone.deviceId, toUser: ctx.owner.id, toDevice: desk.deviceId }),
    });
    await desk.locator(".drop-item", { hasText: "补拉期间新增的条目" }).waitFor();
    release();
    await desk.waitForTimeout(800);
    assert.equal(await desk.locator(".drop-item", { hasText: "补拉期间将被删除" }).count(), 0);
    assert.equal(await desk.locator(".drop-item", { hasText: "补拉期间新增的条目" }).count(), 1);
    assert.ok(intercepted >= 2, "旧快照被丢弃后应重新同步一次");
    await desk.unroute("**/api/drop/items?**");
  });

  await test("管理：移除自己名下不再使用的旧设备（两步确认），本机不可被列为移除对象", async () => {
    const oldId = "old-device-" + Date.now().toString(16).padStart(12, "0");
    await fetch(`${base}/api/drop/devices/register`, {
      method: "POST",
      headers: { Cookie: ctx.ownerCookie, Origin: base, "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: oldId, platform: "android", name: "旧安卓" }),
    });
    await desk.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await chip(desk, oldId).waitFor();
    await desk.click('[data-op="manage"]');
    const row = desk.locator(".drop-manage-row", { hasText: "旧安卓" });
    await row.waitFor();
    assert.equal(await desk.locator(`.drop-manage [data-device="${desk.deviceId}"]`).count(), 0);
    await row.locator('[data-op="remove-device"]').click();
    await row.locator('[data-op="remove-device"]', { hasText: "确认移除" }).click();
    await chip(desk, oldId).waitFor({ state: "detached" });
    await desk.click('[data-op="manage"]');
  });

  const apiRegister = (deviceId, name) =>
    fetch(`${base}/api/drop/devices/register`, {
      method: "POST",
      headers: { Cookie: ctx.ownerCookie, Origin: base, "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId, platform: "android", name }),
    });
  const apiRemove = (deviceId) => fetch(`${base}/api/drop/devices/${deviceId}`, { method: "DELETE", headers: { Cookie: ctx.ownerCookie, Origin: base } });
  const newDeviceId = (tag) => `${tag}-${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`;

  await test("目标设备消失：不静默改选别的设备，清空选中并提示，重新选定前阻止发送", async () => {
    const gone = newDeviceId("vanish");
    await apiRegister(gone, "即将移除的平板");
    await chip(desk, gone).waitFor();
    await selectTarget(desk, gone);
    let posts = 0;
    const countPosts = (req) => {
      if (req.method() === "POST" && new URL(req.url()).pathname === "/api/drop/items") posts++;
    };
    desk.on("request", countPosts);
    await apiRemove(gone);
    await desk.locator(".drop-tip-warn", { hasText: "目标设备已移除，请重新选择设备" }).waitFor();
    await chip(desk, gone).waitFor({ state: "detached" });
    assert.equal(await desk.locator('.drop-device[aria-pressed="true"]').count(), 0, "不得静默改选其他设备");
    await desk.fill("#drop-text", "不应被发出的文字");
    await desk.click('[data-op="send"]');
    await desk.locator("#drop-toast", { hasText: "目标设备已移除，请重新选择设备" }).waitFor();
    await desk.setInputFiles("#drop-file", { name: "blocked.txt", mimeType: "text/plain", buffer: Buffer.from("x") });
    await desk.waitForTimeout(300);
    assert.equal(posts, 0, "重新选定设备前不得发出任何请求");
    await selectTarget(desk, phone.deviceId);
    assert.equal(await desk.locator(".drop-tip-warn").count(), 0);
    await desk.click('[data-op="send"]');
    await phone.locator(".drop-item", { hasText: "不应被发出的文字" }).waitFor();
    assert.equal(posts, 1);
    desk.off("request", countPosts);
  });

  await test("P1-3 目标移除后刷新页面：选 C → 移除 C → 刷新，仍无选中、提示「上次目标已移除，请重新选择」，绝不静默改选 B", async () => {
    const c = newDeviceId("vanish-c");
    await apiRegister(c, "设备 C");
    const page = await openDrop({ width: 390, height: 844 }, ctx.ownerCookie, UA.iphone);
    await chip(page, c).waitFor();
    await selectTarget(page, c);
    await apiRemove(c);
    await page.locator(".drop-tip-warn", { hasText: "目标设备已移除" }).waitFor();
    assert.equal(await page.locator('.drop-device[aria-pressed="true"]').count(), 0);
    let posts = 0;
    page.on("request", (req) => {
      if (req.method() === "POST" && new URL(req.url()).pathname === "/api/drop/items") posts++;
    });
    for (let i = 0; i < 2; i++) {
      await page.reload();
      await waitLive(page);
      await page.locator(".drop-tip-warn", { hasText: "上次目标已移除，请重新选择" }).waitFor();
      assert.equal(await page.locator('.drop-device[aria-pressed="true"]').count(), 0, `第 ${i + 1} 次刷新后不得静默改选其他设备`);
    }
    await page.fill("#drop-text", "不应发出");
    await page.click('[data-op="send"]');
    await page.waitForTimeout(300);
    assert.equal(posts, 0, "重新选定前零 POST");
    // 显式重新点选后哨兵清除，再刷新沿用新的选择
    await selectTarget(page, desk.deviceId);
    assert.equal(await page.locator(".drop-tip-warn").count(), 0);
    await page.reload();
    await waitLive(page);
    assert.equal(await chip(page, desk.deviceId).getAttribute("aria-pressed"), "true");
    const me = page.deviceId;
    await page.context().close();
    await apiRemove(me);
  });

  await test("P1-4 家人目录加载失败（503 或缺少 familyMembers）：保留当前「家人」目标、提示加载失败，绝不误报已移除", async () => {
    const page = await openDrop({ width: 390, height: 844 }, ctx.ownerCookie, UA.iphone);
    const person = page.locator("#drop-people").locator(`.drop-device[data-user="${ctx.familyUser.id}"][data-device=""]`);
    await person.waitFor();
    await person.click();
    assert.equal(await person.getAttribute("aria-pressed"), "true");
    // 缺字段的「部分响应」用预先取好的真实快照构造静态响应，避免路由处理中途 unroute 时响应被释放
    const partial = await (await page.request.get(`${base}/api/drop/devices?device=${encodeURIComponent(page.deviceId)}`)).json();
    delete partial.familyMembers;
    delete partial.familyDevices;
    for (const mode of ["503", "partial"]) {
      await page.route("**/api/drop/devices?**", (route) =>
        mode === "503"
          ? route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ statusCode: 503, error: "family_unavailable", message: "家人列表暂时无法加载" }) })
          : route.fulfill({ json: partial })
      );
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await page.locator("#drop-toast", { hasText: "家人列表加载失败" }).waitFor();
      assert.equal(await page.locator(".drop-tip-warn").count(), 0, `${mode}: 不得提示目标已移除`);
      assert.equal(await person.getAttribute("aria-pressed"), "true", `${mode}: 必须保留原目标`);
      const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("orangeDrop.target") || "null"));
      assert.equal(saved && saved.userId, ctx.familyUser.id, `${mode}: 记住的目标不被清除`);
      await page.unroute("**/api/drop/devices?**");
    }
    const me = page.deviceId;
    await page.context().close();
    await apiRemove(me);
  });

  await test("被移除的在线设备：收到 device_removed 后停止重连、不自动重新登记，点「重新加入」才恢复", async () => {
    const victim = await openDrop({ width: 390, height: 844 }, ctx.ownerCookie, UA.iphone);
    let registers = 0;
    victim.on("request", (req) => {
      if (new URL(req.url()).pathname === "/api/drop/devices/register") registers++;
    });
    await chip(desk, victim.deviceId).waitFor();
    await apiRemove(victim.deviceId);
    await victim.locator(".drop-removed", { hasText: "本机已从设备列表移除" }).waitFor();
    await victim.waitForTimeout(4500);
    assert.equal(registers, 0, "不得自动重新登记");
    const list = await (await fetch(`${base}/api/drop/devices`, { headers: { Cookie: ctx.ownerCookie } })).json();
    assert.ok(!list.myDevices.some((d) => d.id === victim.deviceId), "被移除的设备不得复活");
    await chip(desk, victim.deviceId).waitFor({ state: "detached" });
    await shot(victim, "drop-removed-mobile-390.png");
    await victim.click('[data-op="rejoin"]');
    await waitLive(victim);
    assert.equal(registers, 1);
    await chip(desk, victim.deviceId).waitFor();
    assert.deepEqual(victim.errors, []);
    await victim.context().close();
    await apiRemove(victim.deviceId);
  });

  await test("设备列表请求乱序：迟到的旧响应被丢弃，不会覆盖更新的设备列表", async () => {
    const fresh = newDeviceId("fresh");
    let release;
    const gate = new Promise((r) => (release = r));
    let captured;
    const fetched = new Promise((r) => (captured = r));
    let intercepted = 0;
    await desk.route("**/api/drop/devices?**", async (route) => {
      if (intercepted++ > 0) return route.continue();
      const stale = await route.fetch();
      const body = await stale.text();
      captured();
      await gate;
      return route.fulfill({ response: stale, body });
    });
    await desk.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await fetched;
    await apiRegister(fresh, "新加入的设备");
    await chip(desk, fresh).waitFor();
    release();
    await desk.waitForTimeout(800);
    assert.equal(await chip(desk, fresh).count(), 1, "旧响应不得覆盖新列表");
    assert.ok(intercepted >= 2);
    await desk.unroute("**/api/drop/devices?**");
    await apiRemove(fresh);
    await chip(desk, fresh).waitFor({ state: "detached" });
  });

  await test("改名 / 移除成功但列表刷新失败：提示「已改名 / 已移除设备，设备列表刷新失败」，不误报操作失败", async () => {
    const failNextList = async () => {
      let failed = false;
      await desk.route("**/api/drop/devices?**", (route) => {
        if (failed) return route.continue();
        failed = true;
        return route.fulfill({ status: 500, contentType: "application/json", body: '{"message":"boom"}' });
      });
    };
    await failNextList();
    await desk.click('[data-op="rename"]');
    await desk.fill("#drop-rename-input", "书房电脑");
    await desk.click('[data-op="rename-save"]');
    await desk.locator("#drop-toast", { hasText: "已改名，设备列表刷新失败" }).waitFor();
    await desk.unroute("**/api/drop/devices?**");
    const me = (await (await fetch(`${base}/api/drop/devices?device=${desk.deviceId}`, { headers: { Cookie: ctx.ownerCookie } })).json()).myDevices.find((d) => d.isThis);
    assert.equal(me.name, "书房电脑", "改名确实已生效");
    const extra = newDeviceId("extra");
    await apiRegister(extra, "待移除");
    await chip(desk, extra).waitFor();
    await desk.click('[data-op="manage"]');
    const row = desk.locator(".drop-manage-row", { hasText: "待移除" });
    await row.locator('[data-op="remove-device"]').click();
    await failNextList();
    await row.locator('[data-op="remove-device"]', { hasText: "确认移除" }).click();
    await desk.locator("#drop-toast", { hasText: "已移除设备，设备列表刷新失败" }).waitFor();
    await desk.unroute("**/api/drop/devices?**");
    const after = await (await fetch(`${base}/api/drop/devices`, { headers: { Cookie: ctx.ownerCookie } })).json();
    assert.ok(!after.myDevices.some((d) => d.id === extra), "移除确实已生效");
    await desk.click('[data-op="manage"]');
  });

  await test("刷新时记住的目标已不存在：不自动改选，提示重新选择，零 POST", async () => {
    const page = await newPage({ width: 390, height: 844 }, ctx.ownerCookie, { userAgent: UA.iphone });
    // 只面向顶层页面：同源子 frame 共享 localStorage，预置值不能被子 frame 再写一遍
    await page.addInitScript((owner) => {
      if (window !== window.top) return;
      localStorage.setItem("orangeDrop.target", JSON.stringify({ userId: owner, deviceId: "ghost-device-000000000000" }));
    }, ctx.owner.id);
    let posts = 0;
    page.on("request", (req) => {
      if (req.method() === "POST" && new URL(req.url()).pathname === "/api/drop/items") posts++;
    });
    await page.goto(`${base}/drop`);
    await waitLive(page);
    await page.locator(".drop-tip-warn", { hasText: "目标设备已移除，请重新选择设备" }).waitFor();
    assert.equal(await page.locator('.drop-device[aria-pressed="true"]').count(), 0, "不得自动改选其他设备");
    await page.fill("#drop-text", "不应发出");
    await page.click('[data-op="send"]');
    await page.locator("#drop-toast", { hasText: "目标设备已移除，请重新选择设备" }).waitFor();
    await page.setInputFiles("#drop-file", { name: "blocked.txt", mimeType: "text/plain", buffer: Buffer.from("x") });
    await page.waitForTimeout(300);
    assert.equal(posts, 0, "零 POST");
    const me = await page.evaluate(() => localStorage.getItem("orangeDrop.deviceId"));
    await page.context().close();
    await apiRemove(me);
  });

  await test("移除当前目标设备且随后列表刷新失败：立即清空选中与记忆，下一次发送零 POST", async () => {
    const victim = newDeviceId("target-rm");
    await apiRegister(victim, "当前目标平板");
    await chip(desk, victim).waitFor();
    await selectTarget(desk, victim);
    let posts = 0;
    const countPosts = (req) => {
      if (req.method() === "POST" && new URL(req.url()).pathname === "/api/drop/items") posts++;
    };
    desk.on("request", countPosts);
    // 之后所有设备列表请求都失败，确保清空不依赖刷新结果
    await desk.route("**/api/drop/devices?**", (route) => route.fulfill({ status: 500, contentType: "application/json", body: '{"message":"boom"}' }));
    await desk.locator("#drop-toast").waitFor({ state: "hidden", timeout: 6000 });
    await desk.click('[data-op="manage"]');
    const row = desk.locator(".drop-manage-row", { hasText: "当前目标平板" });
    await row.locator('[data-op="remove-device"]').click();
    await row.locator('[data-op="remove-device"]', { hasText: "确认移除" }).click();
    await desk.locator("#drop-toast", { hasText: "已移除设备，设备列表刷新失败" }).waitFor();
    assert.equal(await desk.locator('.drop-device[aria-pressed="true"]').count(), 0, "当前目标必须立即清空");
    const savedAfter = await desk.evaluate(() => JSON.parse(localStorage.getItem("orangeDrop.target") || "null"));
    assert.ok(savedAfter && savedAfter.lost === true && !savedAfter.userId, "记住的目标必须同步清除，只留「已移除」哨兵（刷新后不自动改选）");
    await desk.fill("#drop-text", "不应发往已删设备");
    await desk.click('[data-op="send"]');
    await desk.locator("#drop-toast", { hasText: "目标设备已移除，请重新选择设备" }).waitFor();
    await desk.waitForTimeout(300);
    assert.equal(posts, 0, "零 POST");
    desk.off("request", countPosts);
    await desk.unroute("**/api/drop/devices?**");
    await desk.click('[data-op="manage"]');
    await desk.fill("#drop-text", "");
    await desk.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await chip(desk, victim).waitFor({ state: "detached" });
    await selectTarget(desk, phone.deviceId);
  });

  await test("只有本机一台设备时：默认发给本机暂存并给出轻提示", async () => {
    const solo = await newPage({ width: 390, height: 844 }, ctx.ownerCookie, { userAgent: UA.iphone });
    await solo.route("**/api/drop/devices?**", async (route) => {
      // 页面关闭时仍可能有在途的补拉请求：响应已释放就直接放弃，不让测试进程因未处理的拒绝退出
      try {
        const real = await (await route.fetch()).json();
        real.myDevices = real.myDevices.filter((d) => d.isThis);
        real.familyDevices = [];
        real.familyMembers = [];
        await route.fulfill({ json: real });
      } catch {}
    });
    await solo.goto(`${base}/drop`);
    await waitLive(solo);
    await solo.locator(".drop-tip", { hasText: "在另一台设备登录打开即可直接互传" }).waitFor();
    const me = await solo.evaluate(() => localStorage.getItem("orangeDrop.deviceId"));
    assert.equal(await chip(solo, me).getAttribute("aria-pressed"), "true");
    await shot(solo, "drop-solo-mobile-390.png");
    await solo.context().close();
    await fetch(`${base}/api/drop/devices/${me}`, { method: "DELETE", headers: { Cookie: ctx.ownerCookie, Origin: base } });
  });

  await test("截图与布局：桌面 1280×800、手机 390×844 / 412×915 无溢出、按钮高度一致；刷新保态并记住目标", async () => {
    await selectTarget(desk, phone.deviceId);
    await desk.waitForTimeout(200);
    await assertLayoutHealthy(desk, "drop desktop");
    await shot(desk, "drop-list-desktop-1280.png");
    await assertLayoutHealthy(phone, "drop mobile 390");
    await shot(phone, "drop-list-mobile-390.png");
    await phone.setViewportSize({ width: 412, height: 915 });
    await phone.waitForTimeout(150);
    await assertLayoutHealthy(phone, "drop mobile 412");
    await shot(phone, "drop-list-mobile-412.png");
    await phone.setViewportSize({ width: 390, height: 844 });
    await desk.reload();
    await waitLive(desk);
    assert.equal(await desk.evaluate(() => localStorage.getItem("orangeDrop.deviceId")), desk.deviceId, "刷新后仍是同一台设备");
    await chip(desk, phone.deviceId).waitFor();
    assert.equal(await chip(desk, phone.deviceId).getAttribute("aria-pressed"), "true", "记住上次选择的目标");
    for (const p of [desk, phone, fam, other]) assert.deepEqual(p.errors, []);
  });


  // ---------------- 锁屏通知 ----------------
  await test("iPhone Safari（非主屏幕）：锁屏通知显示白话引导「先点底部分享 → 添加到主屏幕…」，没有开启按钮；分享菜单入口克制可见", async () => {
    const safari = await newPage({ width: 390, height: 844 }, ctx.ownerCookie, { userAgent: UA.iphone, hasTouch: true });
    // 真实 iOS Safari 网页里没有 PushManager / Notification
    await safari.addInitScript(() => {
      delete window.PushManager;
      delete window.Notification;
    });
    await safari.goto(`${base}/drop`);
    await waitLive(safari);
    const row = safari.locator('.drop-tool-notify[data-notify-mode="guide"]');
    await row.waitFor();
    const text = await row.textContent();
    assert.ok(text.includes("锁屏通知"));
    assert.ok(text.includes("先点底部分享 → 添加到主屏幕，从桌面图标打开即可开启锁屏通知"), text);
    assert.equal(await row.locator("button").count(), 0, "引导态没有按钮");
    const tools = await safari.locator("#drop-tools").textContent();
    assert.ok(tools.includes("iPhone 分享菜单"));
    assert.ok(!/VAPID|Bearer|token|endpoint|订阅|密钥/i.test(tools), "首页卡片不出现技术术语");
    await assertLayoutHealthy(safari, "drop safari guide 390");
    await shot(safari, "drop-home-390.png");
    await row.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await shot(safari, "drop-ios-safari-guide-390.png");
    assert.deepEqual(safari.errors, []);
    await safari.context().close();
  });

  await test("主屏幕 standalone：一键开启锁屏通知 → /drop 独立 Service Worker 订阅登记到服务端 → 电脑发来内容，推送服务收到真实加密推送可解密 → 一键关闭", async () => {
    const sub = makeBrowserSubscription(mockPush.endpoint("/ui/iphone-standalone"));
    const pwa = await newPage({ width: 390, height: 844 }, ctx.ownerCookie, {
      userAgent: UA.iphone,
      hasTouch: true,
      serviceWorkers: "allow",
      browser: await getNotifyBrowser(),
    });
    await pwa.context().grantPermissions(["notifications"], { origin: base });
    await pwa.addInitScript((subJson) => {
      Object.defineProperty(navigator, "standalone", { get: () => true });
      // 无头 Chromium 连不上真实推送服务：用测试生成的真实 P-256 订阅密钥替身（只替换浏览器 → 推送服务这一跳）
      let current = null;
      PushManager.prototype.getSubscription = async function () {
        return current;
      };
      PushManager.prototype.subscribe = async function (opts) {
        const key = opts && opts.applicationServerKey;
        const bytes = key instanceof Uint8Array ? key : new Uint8Array(key);
        window.__dropSubscribeKey = Array.from(bytes);
        current = {
          endpoint: subJson.endpoint,
          options: { userVisibleOnly: true, applicationServerKey: bytes.slice().buffer },
          toJSON() {
            return { endpoint: subJson.endpoint, expirationTime: null, keys: subJson.keys };
          },
          async unsubscribe() {
            current = null;
            return true;
          },
        };
        return current;
      };
    }, sub.json);
    await pwa.goto(`${base}/drop`);
    await waitLive(pwa);
    assert.equal(await pwa.evaluate(() => Notification.permission), "granted", "real notification permission granted in the browser");
    pwa.deviceId = await pwa.evaluate(() => localStorage.getItem("orangeDrop.deviceId"));
    const row = pwa.locator(".drop-tool-notify");
    await pwa.locator('.drop-tool-notify[data-notify-mode="off"]').waitFor();
    assert.ok((await row.textContent()).includes("新内容到达时在锁屏提醒"));
    await assertLayoutHealthy(pwa, "drop standalone off 390");
    await row.locator('[data-op="push-on"]').click();
    await pwa.locator("#drop-toast", { hasText: "锁屏通知已开启" }).waitFor();
    await pwa.locator('.drop-tool-notify[data-notify-mode="on"]').waitFor();
    assert.ok((await row.textContent()).includes("已开启"));
    assert.equal(await row.locator('[data-op="push-off"]').count(), 1);
    // 订阅用的是服务端 VAPID 公钥；/drop 有自己的 Service Worker 注册（scope=/drop），不碰主应用注册
    const info = await (await fetch(`${base}/api/drop/push/vapid-public-key?deviceId=${pwa.deviceId}`, { headers: { Cookie: ctx.ownerCookie } })).json();
    assert.equal(info.subscribed, true);
    assert.equal(Buffer.from(await pwa.evaluate(() => window.__dropSubscribeKey)).toString("base64url"), info.publicKey);
    const scopes = await pwa.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).map((r) => new URL(r.scope).pathname));
    assert.ok(scopes.includes("/drop"), scopes.join(","));
    await assertLayoutHealthy(pwa, "drop standalone on 390");
    await pwa.locator("#drop-toast").waitFor({ state: "hidden", timeout: 5000 });
    await row.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await shot(pwa, "drop-standalone-notify-on-390.png");
    // 电脑发来一条：推送服务收到真实 aes128gcm 推送，用这台 iPhone 的私钥解密得到「小橘传书」通知
    const before = mockPush.received.length;
    const sent = await fetch(`${base}/api/drop/items`, {
      method: "POST",
      headers: { Cookie: ctx.ownerCookie, Origin: base, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "锁屏也能看到", fromDeviceId: desk.deviceId, toUserId: ctx.owner.id, toDeviceId: pwa.deviceId }),
    });
    assert.equal(sent.status, 201);
    const pushed = await mockPush.waitFor((e) => e.path === "/ui/iphone-standalone" && mockPush.received.indexOf(e) >= before);
    verifyVapidHeader(pushed.headers.authorization, { publicKey: info.publicKey, audience: mockPush.origin });
    const note = JSON.parse(dropPush.decryptAes128gcm(pushed.body, sub.privateKey, sub.auth).toString("utf8"));
    assert.equal(note.title, "小橘传书");
    assert.match(note.body, / 发来文字：锁屏也能看到$/);
    assert.equal(note.url, "/drop");
    await pwa.locator(".drop-item", { hasText: "锁屏也能看到" }).waitFor();
    // 关闭
    await row.locator('[data-op="push-off"]').click();
    await pwa.locator("#drop-toast", { hasText: "已关闭锁屏通知" }).waitFor();
    await pwa.locator('.drop-tool-notify[data-notify-mode="off"]').waitFor();
    const after = await (await fetch(`${base}/api/drop/push/vapid-public-key?deviceId=${pwa.deviceId}`, { headers: { Cookie: ctx.ownerCookie } })).json();
    assert.equal(after.subscribed, false);
    assert.deepEqual(pwa.errors, []);
    await pwa.context().close();
  });

  await test("Service Worker 收到小橘传书推送：展示「小橘传书」系统通知（按条目 tag 去重、data.url=/drop），不影响主应用通知", async () => {
    const swp = await newPage({ width: 390, height: 844 }, ctx.ownerCookie, { userAgent: UA.windows, serviceWorkers: "allow", browser: await getNotifyBrowser() });
    await swp.context().grantPermissions(["notifications"], { origin: base });
    await swp.goto(`${base}/drop`);
    await waitLive(swp);
    const cdp = await swp.context().newCDPSession(swp);
    const regs = new Map();
    cdp.on("ServiceWorker.workerRegistrationUpdated", (e) => {
      for (const r of e.registrations) regs.set(r.scopeURL, r.registrationId);
    });
    await cdp.send("ServiceWorker.enable");
    await swp.evaluate(async () => {
      const reg = await navigator.serviceWorker.register("/family-sw.js", { scope: "/drop", updateViaCache: "none" });
      if (!reg.active) {
        await new Promise((resolve) => {
          const w = reg.installing || reg.waiting;
          w.addEventListener("statechange", () => w.state === "activated" && resolve());
        });
      }
    });
    const deadline = Date.now() + 5000;
    while (!regs.has(`${base}/drop`) && Date.now() < deadline) await swp.waitForTimeout(50);
    const registrationId = regs.get(`${base}/drop`);
    assert.ok(registrationId, "drop-scoped registration visible over CDP");
    const id = "f".repeat(32);
    const payload = dropPush.buildNotificationPayload({ id, kind: "text", text_content: "SW 展示测试" }, "家用电脑");
    await cdp.send("ServiceWorker.deliverPushMessage", { origin: base, registrationId, data: JSON.stringify(payload) });
    const shown = await swp.evaluate(async () => {
      const reg = (await navigator.serviceWorker.getRegistrations()).find((r) => new URL(r.scope).pathname === "/drop");
      for (let i = 0; i < 40; i++) {
        const list = await reg.getNotifications();
        if (list.length) return list.map((n) => ({ title: n.title, body: n.body, tag: n.tag, data: n.data }));
        await new Promise((r) => setTimeout(r, 100));
      }
      return [];
    });
    assert.equal(shown.length, 1);
    assert.equal(shown[0].title, "小橘传书");
    assert.equal(shown[0].body, "家用电脑 发来文字：SW 展示测试");
    assert.equal(shown[0].tag, `xiaoju-drop-${id}`);
    assert.deepEqual(shown[0].data, { drop: true, target: "/drop", url: "/drop" });
    // /drop 作用域的实例不预缓存、不拦截请求：小橘传书数据绝不进入缓存
    const cached = await swp.evaluate(async () => {
      const out = [];
      for (const name of await caches.keys()) for (const req of await (await caches.open(name)).keys()) out.push(new URL(req.url).pathname);
      return out;
    });
    assert.ok(!cached.some((p) => p.startsWith("/api/drop") || p.startsWith("/drop")), cached.join(","));
    await swp.evaluate(async () => {
      const reg = (await navigator.serviceWorker.getRegistrations()).find((r) => new URL(r.scope).pathname === "/drop");
      for (const n of await reg.getNotifications()) n.close();
    });
    await swp.context().close();
  });

  // ---------------- iPhone 分享菜单设置 ----------------
  async function modalHealthy(page, label) {
    const r = await page.evaluate(() => {
      const card = document.querySelector("#drop-sc-modal .modal-card");
      const body = card.querySelector(".modal-body");
      const rect = card.getBoundingClientRect();
      const doc = document.documentElement;
      const clipped = [...card.querySelectorAll(".btn")].filter((b) => {
        const br = b.getBoundingClientRect();
        return br.width > 0 && (br.height < 34 || br.right > rect.right + 0.5 || br.left < rect.left - 0.5 || b.scrollWidth > b.clientWidth + 1);
      }).map((b) => b.textContent.trim());
      return { overflow: doc.scrollWidth - doc.clientWidth, inner: Math.max(card.scrollWidth - card.clientWidth, body.scrollWidth - body.clientWidth), clipped, left: rect.left, right: rect.right, vw: innerWidth };
    });
    assert.ok(r.overflow <= 0 && r.inner <= 0, `${label}: overflow ${r.overflow}/${r.inner}`);
    assert.deepEqual(r.clipped, [], `${label}: clipped buttons`);
    assert.ok(r.left >= -0.5 && r.right <= r.vw + 0.5, `${label}: modal off-screen`);
  }

  // 首屏（不含折叠起来的高级步骤）用户真正看得到的文字
  async function visibleModalText(page) {
    return page.evaluate(() => document.querySelector("#drop-sc-modal .modal-card").innerText);
  }

  await test("「iPhone 分享菜单设置」弹窗：首屏极简 3 步（两项一键复制 → 橙色一键添加 → 一句话粘贴即用），不露 Authorization / Bearer / 接口路径，390 一屏看完；手动 5 步收进默认折叠的高级步骤", async () => {
    await phone.locator('[data-op="sc-open"]').click();
    const modal = phone.locator("#drop-sc-modal");
    await modal.waitFor();
    assert.equal(await modal.getAttribute("role"), "dialog");
    assert.equal(await modal.getAttribute("aria-modal"), "true");
    await modal.locator('[data-op="sc-create"]').waitFor();
    assert.ok((await modal.textContent()).includes("在任意 App 点「分享」→「小橘传书」"));
    // 3 步
    const steps = modal.locator(".drop-sc-flow > .drop-sc-step");
    assert.equal(await steps.count(), 3);
    assert.deepEqual(
      (await modal.locator(".drop-sc-step-title").allTextContents()).map((t) => t.trim()),
      ["1准备两项信息", "2一键导入", "3粘贴即用"]
    );
    // 第 1 步：服务地址（不带末尾 /）+ 复制；专属密钥未生成时只有「生成并复制密钥」
    assert.equal(await phone.inputValue("#drop-sc-origin"), base);
    assert.ok(!base.endsWith("/"));
    const step1 = steps.nth(0);
    assert.equal((await step1.locator('[data-op="sc-copy-url"]').textContent()).trim(), "复制");
    assert.equal((await step1.locator('[data-op="sc-create"]').textContent()).trim(), "生成并复制密钥");
    assert.equal(await step1.locator('[data-op="sc-revoke"]').count(), 0, "没有密钥时不出现停用");
    // 第 2 步：唯一的橙色主按钮，新标签页安全打开 iCloud 模板
    const add = steps.nth(1).locator("a.drop-sc-add");
    assert.equal(await add.count(), 1);
    assert.equal(await add.getAttribute("href"), ICLOUD_SHORTCUT);
    assert.equal(await add.getAttribute("target"), "_blank");
    assert.deepEqual((await add.getAttribute("rel")).split(/\s+/).sort(), ["noopener", "noreferrer"]);
    assert.equal((await add.textContent()).trim(), "一键添加「小橘传书」快捷指令");
    assert.ok((await add.getAttribute("class")).split(/\s+/).includes("btn-primary"));
    assert.equal(await modal.locator(".btn-primary").count(), 1, "首屏只有一个主按钮");
    // 第 3 步：一句话
    assert.equal(
      (await steps.nth(2).locator(".drop-sc-note").textContent()).trim(),
      "导入时按提示依次粘贴服务地址和专属密钥，可随时切回本页分别点复制，完成后即可在系统「分享」菜单中使用（直接点快捷指令也可发送剪贴板）。"
    );
    // 首屏不露技术字符串；手动步骤默认折叠
    const firstScreen = await visibleModalText(phone);
    for (const tech of ["Authorization", "Bearer", "/api/drop", "byLabel", "labels"]) assert.ok(!firstScreen.includes(tech), `首屏不应出现「${tech}」`);
    const manual = modal.locator("details#drop-sc-manual");
    assert.equal(await manual.evaluate((el) => el.open), false, "高级步骤默认折叠");
    assert.equal((await manual.locator("summary").textContent()).trim(), "想自己手动搭建？展开高级步骤");
    assert.ok(!(await modal.locator(".drop-sc-steps").isVisible()));
    assert.ok(!(await modal.locator(".drop-sc-mac").isVisible()), "iPhone 上 Mac 提示收在高级步骤里");
    // 一屏看完：390×844 底部弹层无需滚动，3 步和折叠入口全在视口内
    const fit = await phone.evaluate(() => {
      const card = document.querySelector("#drop-sc-modal .modal-card");
      const body = card.querySelector(".modal-body");
      const summary = card.querySelector(".drop-sc-summary").getBoundingClientRect();
      return { scroll: body.scrollHeight - body.clientHeight, cardScroll: card.scrollHeight - card.clientHeight, summaryBottom: summary.bottom, vh: innerHeight };
    });
    assert.ok(fit.scroll <= 1 && fit.cardScroll <= 1 && fit.summaryBottom <= fit.vh, `一屏看完：${JSON.stringify(fit)}`);
    await modalHealthy(phone, "shortcut modal empty");
    await shot(phone, "drop-shortcut-modal-empty-390.png");

    // 展开高级步骤：5 步，对齐新版 iOS 界面提示；路径整块不在内部折行
    await manual.locator("summary").click();
    assert.equal(await manual.evaluate((el) => el.open), true);
    assert.equal(await modal.locator(".drop-sc-steps li").count(), 5);
    const stepsText = await modal.locator(".drop-sc-steps").textContent();
    assert.ok(stepsText.includes("获取词典值") && stepsText.includes("byLabel") && stepsText.includes("固定编号"), stepsText);
    assert.ok(stepsText.includes("「服务地址」后接 /api/drop/shortcut/targets") && stepsText.includes("「服务地址」后接 /api/drop/shortcut/send"), stepsText);
    assert.ok(stepsText.includes("收起底部的动作搜索抽屉") && stepsText.includes("点底部 ⓘ 打开「在共享表单中显示」"), stepsText);
    assert.ok(stepsText.includes("「快捷指令输入」") && stepsText.includes("「输入快捷指令的信息」"), stepsText);
    const codes = await modal.locator(".drop-sc-steps code").evaluateAll((els) =>
      els.map((el) => ({ text: el.textContent, lines: Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)) }))
    );
    assert.ok(!codes.some((c) => c.text.includes("服务地址")), "code 里不再混入中文「服务地址」");
    for (const c of codes) assert.equal(c.lines, 1, `「${c.text}」不应在内部折行`);
    assert.ok(await modal.locator(".drop-sc-mac").isVisible());
    assert.equal(await modal.locator(".drop-sc-mac.is-current").count(), 0);
    await modalHealthy(phone, "shortcut modal manual");
    await modal.locator(".modal-body").evaluate((el) => (el.scrollTop = el.scrollHeight));
    await shot(phone, "drop-shortcut-modal-manual-390.png");
    await modal.locator(".modal-body").evaluate((el) => (el.scrollTop = 0));

    // 生成并复制：同一次点击里明文直接进剪贴板，且能调用 /targets；重绘后高级步骤保持展开
    await modal.locator('[data-op="sc-create"]').click();
    await phone.locator("#drop-toast", { hasText: "已生成并复制密钥" }).waitFor();
    const token = await phone.inputValue("#drop-sc-token");
    assert.match(token, /^ohs_[A-Za-z0-9_-]{43}$/);
    assert.equal(await phone.evaluate(() => navigator.clipboard.readText()), token, "生成后已自动复制");
    assert.equal(await manual.evaluate((el) => el.open), true, "重绘不收起用户展开的高级步骤");
    assert.ok((await modal.textContent()).includes("只显示这一次"));
    const s1 = steps.nth(0);
    assert.deepEqual((await s1.locator(".action-grid-2 .btn").allTextContents()).map((t) => t.trim()), ["复制密钥", "重新生成"]);
    assert.equal((await s1.locator('.drop-sc-keyfoot [data-op="sc-revoke"]').textContent()).trim(), "停用密钥");
    assert.ok((await s1.locator('[data-op="sc-revoke"]').getAttribute("class")).includes("btn-ghost"), "停用入口不抢戏");
    const tg = await fetch(`${base}/api/drop/shortcut/targets`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(tg.status, 200);
    const tj = await tg.json();
    assert.ok(tj.labels.length >= 1 && tj.from.deviceId === phone.deviceId, "token bound to this iPhone");
    await modal.locator('[data-op="sc-copy-url"]').click();
    await phone.waitForTimeout(150);
    assert.equal(await phone.evaluate(() => navigator.clipboard.readText()), base);
    await modal.locator('[data-op="sc-copy-token"]').click();
    await phone.locator("#drop-toast", { hasText: "已复制" }).waitFor();
    assert.equal(await phone.evaluate(() => navigator.clipboard.readText()), token);
    await modalHealthy(phone, "shortcut modal token + manual");
    await manual.locator("summary").click();
    assert.equal(await manual.evaluate((el) => el.open), false);
    await modalHealthy(phone, "shortcut modal token");
    const tokenFit = await phone.evaluate(() => {
      const card = document.querySelector("#drop-sc-modal .modal-card");
      return card.querySelector(".drop-sc-add").getBoundingClientRect().bottom <= innerHeight;
    });
    assert.ok(tokenFit, "生成密钥后一键添加按钮仍在首屏");
    await shot(phone, "drop-shortcut-modal-token-390.png");
    // Esc 关闭：明文随之丢弃
    await phone.keyboard.press("Escape");
    await modal.waitFor({ state: "detached" });
    assert.equal(await phone.locator("#drop-sc-token").count(), 0);
    // 重开：只显示前缀与绑定设备，不再出现明文；高级步骤回到折叠
    await phone.locator('[data-op="sc-open"]').click();
    await modal.locator('[data-op="sc-revoke"]').waitFor();
    const text1 = await modal.textContent();
    assert.ok(text1.includes(token.slice(0, 8)), "prefix shown");
    assert.ok(!text1.includes(token.slice(8)), "plaintext never shown again");
    assert.equal(await phone.locator("#drop-sc-token").count(), 0);
    assert.ok(text1.includes("我的 iPhone"));
    assert.equal((await modal.locator('[data-op="sc-create"]').textContent()).trim(), "重新生成并复制");
    assert.equal(await modal.locator("details#drop-sc-manual").evaluate((el) => el.open), false);
    await modalHealthy(phone, "shortcut modal existing");
    await shot(phone, "drop-shortcut-modal-existing-390.png");
    // 重新生成：旧密钥立即失效，新密钥同样自动复制
    await modal.locator('[data-op="sc-create"]').click();
    await phone.locator("#drop-sc-token").waitFor();
    const token2 = await phone.inputValue("#drop-sc-token");
    assert.notEqual(token2, token);
    await phone.locator("#drop-toast", { hasText: "已生成并复制密钥" }).waitFor();
    assert.equal(await phone.evaluate(() => navigator.clipboard.readText()), token2);
    assert.equal((await fetch(`${base}/api/drop/shortcut/targets`, { headers: { Authorization: `Bearer ${token}` } })).status, 401);
    assert.equal((await fetch(`${base}/api/drop/shortcut/targets`, { headers: { Authorization: `Bearer ${token2}` } })).status, 200);
    // 停用：两步确认
    await modal.locator('[data-op="sc-revoke"]').click();
    await modal.locator('[data-op="sc-revoke"].btn-danger', { hasText: "确认停用" }).waitFor();
    assert.equal((await fetch(`${base}/api/drop/shortcut/targets`, { headers: { Authorization: `Bearer ${token2}` } })).status, 200, "first tap only arms");
    await modalHealthy(phone, "shortcut modal confirm revoke");
    await modal.locator('[data-op="sc-revoke"]').click();
    await phone.locator("#drop-toast", { hasText: "已停用" }).waitFor();
    await modal.locator('[data-op="sc-create"]', { hasText: "生成并复制密钥" }).waitFor();
    assert.equal((await fetch(`${base}/api/drop/shortcut/targets`, { headers: { Authorization: `Bearer ${token2}` } })).status, 401);
    // 点遮罩关闭
    await phone.mouse.click(195, 30);
    await modal.waitFor({ state: "detached" });
    assert.deepEqual(phone.errors, []);
  });

  await test("快捷指令弹窗兜底：没有一键模板（管理员显式关闭）时第 2 步改指向手动步骤且高级步骤默认展开；最新元数据显式 null 不回退页面启动值；前端与后端同一条 iCloud 链接规则", async () => {
    // [用例, 页面启动时的 BOOT.shortcutUrl, 最新元数据里的 shortcutUrl]
    for (const [label, bootUrl, metaUrl] of [
      ["disabled", "", null],
      ["hostile", "javascript:alert(1)//https://www.icloud.com/shortcuts/0123456789abcdef", "javascript:alert(1)//https://www.icloud.com/shortcuts/0123456789abcdef"],
      ["meta-null-overrides-boot", ICLOUD_SHORTCUT, null],
      ["prefix-only", ICLOUD_SHORTCUT, "https://www.icloud.com/shortcuts/../x"],
      ["query-suffix", ICLOUD_SHORTCUT, `${ICLOUD_SHORTCUT}?next=https://evil.example`],
    ]) {
      const pg = await newPage({ width: 390, height: 844 }, ctx.ownerCookie, { userAgent: UA.iphone });
      await pg.route(`${base}/drop`, async (route) => {
        const res = await route.fetch();
        const html = (await res.text()).replace(`"shortcutUrl":"${ICLOUD_SHORTCUT}"`, `"shortcutUrl":${JSON.stringify(bootUrl)}`);
        await route.fulfill({ response: res, body: html });
      });
      await pg.route(`${base}/api/drop/shortcut/token`, async (route) => {
        if (route.request().method() !== "GET") return route.continue();
        const res = await route.fetch();
        const body = await res.json();
        await route.fulfill({ response: res, json: Object.assign(body, { shortcutUrl: metaUrl }) });
      });
      await pg.goto(`${base}/drop`);
      await waitLive(pg);
      await pg.locator('[data-op="sc-open"]').click();
      const modal = pg.locator("#drop-sc-modal");
      await modal.locator('[data-op="sc-create"]').waitFor();
      assert.equal(await modal.locator("a.drop-sc-add, a[href^='javascript']").count(), 0, `${label}: 不渲染一键添加`);
      assert.equal((await modal.locator(".drop-sc-step-title").nth(1).textContent()).trim(), "2搭建快捷指令");
      assert.ok((await modal.locator(".drop-sc-step").nth(1).textContent()).includes("按下方「手动搭建」的 5 步完成"));
      assert.equal(await modal.locator("details#drop-sc-manual").evaluate((el) => el.open), true, `${label}: 没有模板时手动步骤默认展开`);
      assert.ok(await modal.locator(".drop-sc-steps").isVisible());
      await modalHealthy(pg, `shortcut modal ${label}`);
      if (label === "disabled") await shot(pg, "drop-shortcut-modal-no-template-390.png");
      assert.deepEqual(pg.errors, []);
      // 每个新上下文都会登记一台设备：用完即移除，不占后续用例的设备名额
      const devId = await pg.evaluate(() => localStorage.getItem("orangeDrop.deviceId"));
      await pg.context().close();
      await fetch(`${base}/api/drop/devices/${devId}`, { method: "DELETE", headers: { Cookie: ctx.ownerCookie, Origin: base } });
    }
  });

  await test("快捷指令弹窗生命周期：剪贴板授权挂起时密钥照样立即显示；生成中关窗重开，迟到的响应绝不把明文带进新弹窗或剪贴板、也不覆盖新弹窗的元数据；迟到的旧停用不清掉新密钥；被拒后的回退复制不覆盖之后的复制", async () => {
    await fetch(`${base}/api/drop/shortcut/token`, { method: "DELETE", headers: { Cookie: ctx.ownerCookie, Origin: base } });
    const pg = await openDrop({ width: 390, height: 844 }, ctx.ownerCookie, UA.iphone);
    const modal = pg.locator("#drop-sc-modal");
    // 1) 剪贴板一直不答复（例如系统授权弹窗挂着）：明文先显示，按钮恢复可用
    await pg.evaluate(() => {
      const hang = () => new Promise(() => {});
      navigator.clipboard.write = hang;
      navigator.clipboard.writeText = hang;
    });
    await pg.locator('[data-op="sc-open"]').click();
    await modal.locator('[data-op="sc-create"]').click();
    await pg.locator("#drop-sc-token").waitFor({ timeout: 3000 });
    assert.match(await pg.inputValue("#drop-sc-token"), /^ohs_[A-Za-z0-9_-]{43}$/);
    assert.equal(await modal.locator('[data-op="sc-create"]:disabled').count(), 0, "busy 已解除");
    await pg.keyboard.press("Escape");
    await modal.waitFor({ state: "detached" });
    await pg.reload();
    await waitLive(pg);
    // 2) 生成请求在途时关窗再重开（新弹窗的元数据说一键模板已关闭）：旧响应既不带明文，也不覆盖新弹窗的元数据
    const tokenUrl = `${base}/api/drop/shortcut/token`;
    await pg.evaluate(() => navigator.clipboard.writeText("sentinel"));
    await pg.route(tokenUrl, async (route) => {
      const method = route.request().method();
      if (method === "GET") {
        const res = await route.fetch();
        return route.fulfill({ response: res, json: Object.assign(await res.json(), { shortcutUrl: null }) });
      }
      if (method !== "POST") return route.continue();
      const res = await route.fetch();
      await new Promise((r) => setTimeout(r, 900));
      await route.fulfill({ response: res });
    });
    await pg.locator('[data-op="sc-open"]').click();
    await modal.locator('[data-op="sc-create"]').waitFor();
    const posted = pg.waitForResponse((r) => r.url().endsWith("/api/drop/shortcut/token") && r.request().method() === "POST");
    await modal.locator('[data-op="sc-create"]').click();
    await pg.keyboard.press("Escape");
    await modal.waitFor({ state: "detached" });
    await pg.locator('[data-op="sc-open"]').click();
    await modal.locator('[data-op="sc-create"]').waitFor();
    assert.equal(await modal.locator("a.drop-sc-add").count(), 0, "新弹窗：一键模板已关闭");
    const late = await (await posted).json();
    assert.match(late.token, /^ohs_[A-Za-z0-9_-]{43}$/);
    await pg.waitForTimeout(300);
    assert.equal(await pg.locator("#drop-sc-token").count(), 0, "旧响应不把明文注入新弹窗");
    assert.ok(!(await modal.textContent()).includes(late.token.slice(8)));
    assert.equal(await modal.locator("a.drop-sc-add").count(), 0, "迟到的旧 POST 不覆盖新弹窗的 shortcutUrl: null");
    assert.equal(await modal.locator("details#drop-sc-manual").evaluate((el) => el.open), true);
    assert.equal(await pg.evaluate(() => navigator.clipboard.readText()), "sentinel", "旧响应不写剪贴板");
    await pg.unroute(tokenUrl);
    await pg.keyboard.press("Escape");
    await modal.waitFor({ state: "detached" });

    // 3) 停用请求在途时关窗重开并生成新密钥：迟到的旧停用响应不清掉新明文与复制源
    await pg.route(tokenUrl, async (route) => {
      if (route.request().method() !== "DELETE") return route.continue();
      const res = await route.fetch();
      await new Promise((r) => setTimeout(r, 900));
      await route.fulfill({ response: res });
    });
    await pg.locator('[data-op="sc-open"]').click();
    await modal.locator('[data-op="sc-revoke"]').waitFor();
    const deleted = pg.waitForResponse((r) => r.url() === tokenUrl && r.request().method() === "DELETE");
    await modal.locator('[data-op="sc-revoke"]').click();
    await modal.locator('[data-op="sc-revoke"].btn-danger').click();
    await pg.keyboard.press("Escape");
    await modal.waitFor({ state: "detached" });
    await pg.locator('[data-op="sc-open"]').click();
    await modal.locator('[data-op="sc-create"]').waitFor();
    await pg.waitForTimeout(100);
    await modal.locator('[data-op="sc-create"]').click();
    await pg.locator("#drop-sc-token").waitFor();
    const fresh = await pg.inputValue("#drop-sc-token");
    assert.equal((await deleted).status(), 200);
    await pg.waitForTimeout(300);
    assert.equal(await pg.inputValue("#drop-sc-token"), fresh, "迟到的旧停用不清掉新密钥");
    assert.equal((await fetch(`${base}/api/drop/shortcut/targets`, { headers: { Authorization: `Bearer ${fresh}` } })).status, 200);
    await modal.locator('[data-op="sc-copy-token"]').click();
    await pg.waitForTimeout(150);
    assert.equal(await pg.evaluate(() => navigator.clipboard.readText()), fresh);
    await pg.unroute(tokenUrl);
    await pg.keyboard.press("Escape");
    await modal.waitFor({ state: "detached" });

    // 4) 生成时的剪贴板写入稍后被拒，回退重试前用户已点「复制」服务地址：旧回调静默放弃，不覆盖
    await pg.evaluate(() => {
      navigator.clipboard.write = () => new Promise((_, reject) => setTimeout(() => reject(new Error("denied")), 700));
    });
    await pg.locator('[data-op="sc-open"]').click();
    await modal.locator('[data-op="sc-create"]').waitFor();
    await modal.locator('[data-op="sc-create"]').click();
    await pg.locator("#drop-sc-token").waitFor();
    await modal.locator('[data-op="sc-copy-url"]').click();
    await pg.waitForTimeout(1200);
    assert.equal(await pg.evaluate(() => navigator.clipboard.readText()), base, "旧的回退复制不覆盖之后的复制");
    assert.deepEqual(pg.errors, []);
    await fetch(`${base}/api/drop/shortcut/token`, { method: "DELETE", headers: { Cookie: ctx.ownerCookie, Origin: base } });
    await pg.context().close();
    await fetch(`${base}/api/drop/devices/${pg.deviceId}`, { method: "DELETE", headers: { Cookie: ctx.ownerCookie, Origin: base } });
  });

  await test("「iPhone 分享菜单设置」暗色模式：跟随系统外观，对比清晰、无溢出；桌面 1280 居中弹窗", async () => {
    const dark = await openDrop({ width: 390, height: 844 }, ctx.ownerCookie, UA.iphone, { colorScheme: "dark" });
    const bg = await dark.evaluate(() => getComputedStyle(document.body).backgroundColor);
    assert.equal(bg, "rgb(15, 17, 21)", "dark page background");
    await assertLayoutHealthy(dark, "drop dark 390");
    await shot(dark, "drop-home-dark-390.png");
    await dark.locator('[data-op="sc-open"]').click();
    const modal = dark.locator("#drop-sc-modal");
    await modal.locator('[data-op="sc-create"]').waitFor();
    await modal.locator('[data-op="sc-create"]').click();
    await dark.locator("#drop-sc-token").waitFor();
    // 有默认模板时高级步骤默认折叠、首屏放得下；展开后才有足够的滚动余量来验证标题栏不动
    await modal.locator("details#drop-sc-manual summary").click();
    await modal.locator(".drop-sc-steps").waitFor();
    const colors = await dark.evaluate(() => {
      const card = document.querySelector("#drop-sc-modal .modal-card");
      const title = document.querySelector("#drop-sc-title");
      const header = card.querySelector(".modal-header");
      const body = card.querySelector(".modal-body");
      const headTop = header.getBoundingClientRect().top;
      const room = body.scrollHeight - body.clientHeight;
      body.scrollTop = 200;
      const scrolled = { card: card.scrollTop, body: body.scrollTop, headMoved: header.getBoundingClientRect().top - headTop };
      body.scrollTop = 0;
      return {
        room,
        card: getComputedStyle(card).backgroundColor,
        title: getComputedStyle(title).color,
        header: getComputedStyle(header).backgroundColor,
        cardOverflow: getComputedStyle(card).overflowY,
        scrolled,
      };
    });
    assert.equal(colors.card, "rgb(23, 26, 33)");
    assert.equal(colors.title, "rgb(229, 231, 235)");
    // 暗色下标题栏同样是不透明实色，只有 .modal-body 滚动、标题栏不动
    assert.equal(colors.header, "rgb(23, 26, 33)");
    assert.equal(colors.cardOverflow, "hidden");
    assert.ok(colors.room >= 200, `展开高级步骤后应有滚动余量（${colors.room}）`);
    assert.deepEqual(colors.scrolled, { card: 0, body: 200, headMoved: 0 });
    await modalHealthy(dark, "shortcut modal dark");
    await dark.locator("#drop-toast").waitFor({ state: "hidden", timeout: 5000 });
    await shot(dark, "drop-shortcut-modal-dark-390.png");
    await dark.keyboard.press("Escape");
    await modal.waitFor({ state: "detached" });
    // 桌面宽屏：弹窗居中、不铺满
    await desk.locator('[data-op="sc-open"]').click();
    const dm = desk.locator("#drop-sc-modal");
    await dm.locator('[data-op="sc-revoke"]').waitFor();
    await modalHealthy(desk, "shortcut modal desktop");
    const box = await dm.locator(".modal-card").boundingBox();
    assert.ok(box.width <= 441 && Math.abs(box.x + box.width / 2 - 640) < 2, `desktop modal centered (${box.x}, ${box.width})`);
    await shot(desk, "drop-shortcut-modal-desktop-1280.png");
    await desk.keyboard.press("Escape");
    await dm.waitFor({ state: "detached" });
    // 收尾：停用密钥
    await fetch(`${base}/api/drop/shortcut/token`, { method: "DELETE", headers: { Cookie: ctx.ownerCookie, Origin: base } });
    assert.deepEqual(dark.errors, []);
    await dark.context().close();
  });



  await test("快捷指令弹窗桌面 1280（Mac Safari）：居中窄弹窗一屏看完 3 步，Mac 提示在首屏高亮；未生成 / 已生成 / 展开高级步骤三态无溢出", async () => {
    await fetch(`${base}/api/drop/shortcut/token`, { method: "DELETE", headers: { Cookie: ctx.ownerCookie, Origin: base } });
    const mac = await openDrop({ width: 1280, height: 800 }, ctx.ownerCookie, MAC_SAFARI_UA);
    await mac.locator('[data-op="sc-open"]').click();
    const modal = mac.locator("#drop-sc-modal");
    await modal.locator('[data-op="sc-create"]', { hasText: "生成并复制密钥" }).waitFor();
    const box = await modal.locator(".modal-card").boundingBox();
    assert.ok(box.width <= 441 && Math.abs(box.x + box.width / 2 - 640) < 2, `desktop modal centered (${box.x}, ${box.width})`);
    assert.ok(await modal.locator(".drop-sc-mac.is-current").isVisible(), "Mac 提示在首屏");
    assert.equal(await modal.locator("details#drop-sc-manual .drop-sc-mac").count(), 0, "Mac 上提示不重复");
    const fit = await mac.evaluate(() => {
      const card = document.querySelector("#drop-sc-modal .modal-card");
      const body = card.querySelector(".modal-body");
      return Math.max(card.scrollHeight - card.clientHeight, body.scrollHeight - body.clientHeight);
    });
    assert.ok(fit <= 1, `desktop one screen (${fit})`);
    await modalHealthy(mac, "shortcut modal mac empty");
    await shot(mac, "drop-shortcut-modal-empty-1280.png");
    await modal.locator('[data-op="sc-create"]').click();
    await mac.locator("#drop-sc-token").waitFor();
    await modalHealthy(mac, "shortcut modal mac token");
    await shot(mac, "drop-shortcut-modal-token-1280.png");
    await modal.locator("details#drop-sc-manual summary").click();
    await modal.locator(".drop-sc-steps").waitFor();
    await modalHealthy(mac, "shortcut modal mac manual");
    await modal.locator(".modal-body").evaluate((el) => (el.scrollTop = el.scrollHeight));
    await shot(mac, "drop-shortcut-modal-manual-1280.png");
    await mac.keyboard.press("Escape");
    await modal.waitFor({ state: "detached" });
    await fetch(`${base}/api/drop/shortcut/token`, { method: "DELETE", headers: { Cookie: ctx.ownerCookie, Origin: base } });
    assert.deepEqual(mac.errors, []);
    await mac.context().close();
    await fetch(`${base}/api/drop/devices/${mac.deviceId}`, { method: "DELETE", headers: { Cookie: ctx.ownerCookie, Origin: base } });
  });

  // ---------------- 复审 P1-02：通知开关状态必须真实 ----------------
  async function openNotifyPage(path) {
    const sub = makeBrowserSubscription(mockPush.endpoint(path));
    const pg = await newPage({ width: 390, height: 844 }, ctx.ownerCookie, { userAgent: UA.windows, serviceWorkers: "allow", browser: await getNotifyBrowser() });
    await pg.context().grantPermissions(["notifications"], { origin: base });
    await stubPushService(pg, sub.json);
    await pg.goto(`${base}/drop`);
    await waitLive(pg);
    pg.deviceId = await pg.evaluate(() => localStorage.getItem("orangeDrop.deviceId"));
    await pg.locator('.drop-tool-notify[data-notify-mode="off"]').waitFor();
    await pg.locator('[data-op="push-on"]').click();
    await pg.locator('.drop-tool-notify[data-notify-mode="on"]').waitFor();
    await pg.locator("#drop-toast").waitFor({ state: "hidden", timeout: 5000 });
    return pg;
  }
  const serverSubscribed = async (deviceId) =>
    (await (await fetch(`${base}/api/drop/push/vapid-public-key?deviceId=${deviceId}`, { headers: { Cookie: ctx.ownerCookie } })).json()).subscribed;
  const foreground = (pg) => pg.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));

  await test("复审 P1-02 补登记失败：服务端丢了订阅、浏览器还在时，补登记被拒（500）绝不显示「已开启」，如实提示可重试；恢复后点「重试」才真正开启", async () => {
    const pg = await openNotifyPage("/ui/p102-resync");
    // 服务端清理了订阅（如 410 清理），浏览器订阅仍在
    await fetch(`${base}/api/drop/push/subscribe`, {
      method: "DELETE",
      headers: { Cookie: ctx.ownerCookie, Origin: base, "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: pg.deviceId }),
    });
    assert.equal(await serverSubscribed(pg.deviceId), false);
    await pg.route("**/api/drop/push/subscribe", (route) =>
      route.request().method() === "POST" ? route.fulfill({ status: 500, json: { statusCode: 500, error: "boom", message: "服务器开小差" } }) : route.continue()
    );
    await foreground(pg);
    await pg.locator('.drop-tool-notify[data-notify-mode="sync-failed"]').waitFor();
    const row = pg.locator(".drop-tool-notify");
    assert.ok((await row.textContent()).includes("没能同步到服务器"));
    assert.equal(await row.locator('[data-op="push-off"]').count(), 0, "未确认前不显示「已开启」的关闭按钮");
    assert.equal(await serverSubscribed(pg.deviceId), false);
    await shot(pg, "drop-notify-sync-failed-390.png");
    await pg.unroute("**/api/drop/push/subscribe");
    await row.locator('[data-op="push-on"]').click();
    await pg.locator('.drop-tool-notify[data-notify-mode="on"]').waitFor();
    assert.equal(await serverSubscribed(pg.deviceId), true);
    assert.deepEqual(pg.errors, []);
    await pg.context().close();
  });

  await test("复审 P1-02 关闭后绝不自动重开：浏览器退订失败时如实提示「关闭未完成」；切回前台、刷新页面都不会重新登记；点「重试」后真正关闭", async () => {
    const pg = await openNotifyPage("/ui/p102-optout");
    await pg.evaluate(() => localStorage.setItem("__failUnsub", "1"));
    await pg.locator('[data-op="push-off"]').click();
    await pg.locator("#drop-toast", { hasText: "关闭未完成：浏览器没有退订成功" }).waitFor();
    await pg.locator('.drop-tool-notify[data-notify-mode="off-pending"]').waitFor();
    assert.equal(await serverSubscribed(pg.deviceId), false, "服务端已解绑");
    assert.equal(await pg.evaluate(() => localStorage.getItem("orangeDrop.pushOptOut")), "1", "关闭意图已记下");
    await shot(pg, "drop-notify-off-pending-390.png");
    // 切回前台：浏览器订阅仍在，但绝不自动重新登记开启
    await foreground(pg);
    await pg.waitForTimeout(800);
    assert.notEqual(await pg.locator(".drop-tool-notify").getAttribute("data-notify-mode"), "on");
    assert.equal(await serverSubscribed(pg.deviceId), false, "切回前台不重新登记");
    await pg.reload();
    await waitLive(pg);
    await pg.waitForTimeout(800);
    assert.notEqual(await pg.locator(".drop-tool-notify").getAttribute("data-notify-mode"), "on");
    assert.equal(await serverSubscribed(pg.deviceId), false, "刷新页面也不重新登记");
    // 浏览器恢复正常后重试 → 真正关闭
    await pg.evaluate(() => localStorage.removeItem("__failUnsub"));
    const mode = await pg.locator(".drop-tool-notify").getAttribute("data-notify-mode");
    if (mode === "off-pending") {
      await pg.locator('[data-op="push-off"]').click();
      await pg.locator("#drop-toast", { hasText: "已关闭" }).waitFor();
    }
    await pg.locator('.drop-tool-notify[data-notify-mode="off"]').waitFor();
    // 用户主动再点「开启」才清除关闭意图
    await pg.locator('[data-op="push-on"]').click();
    await pg.locator('.drop-tool-notify[data-notify-mode="on"]').waitFor();
    assert.equal(await pg.evaluate(() => localStorage.getItem("orangeDrop.pushOptOut")), null);
    assert.equal(await serverSubscribed(pg.deviceId), true);
    assert.deepEqual(pg.errors, []);
    await pg.context().close();
  });

  await test("复审 P1-02 服务端解绑失败：提示「服务器没有确认关闭」并保留「重试」，切回前台仍不重开；恢复后重试真正关闭", async () => {
    const pg = await openNotifyPage("/ui/p102-server");
    await pg.route("**/api/drop/push/subscribe", (route) =>
      route.request().method() === "DELETE" ? route.fulfill({ status: 500, json: { statusCode: 500, error: "boom", message: "服务器开小差" } }) : route.continue()
    );
    await pg.locator('[data-op="push-off"]').click();
    await pg.locator("#drop-toast", { hasText: "关闭未完成：服务器没有确认关闭" }).waitFor();
    await pg.locator('.drop-tool-notify[data-notify-mode="off-pending"]').waitFor();
    assert.equal(await serverSubscribed(pg.deviceId), true, "服务端确实还留着订阅，界面没有谎称已关闭");
    await foreground(pg);
    await pg.waitForTimeout(600);
    assert.equal(await pg.locator(".drop-tool-notify").getAttribute("data-notify-mode"), "off-pending");
    await pg.unroute("**/api/drop/push/subscribe");
    await pg.locator('[data-op="push-off"]').click();
    await pg.locator('.drop-tool-notify[data-notify-mode="off"]').waitFor();
    assert.equal(await serverSubscribed(pg.deviceId), false);
    assert.deepEqual(pg.errors, []);
    await pg.context().close();
  });


  await test("复审 R2 P1-02：本机存储写失败时关闭意图仍在本次会话生效——浏览器退订失败 + 切回前台，绝不自动重新登记、保持「关闭未完成」", async () => {
    const pg = await openNotifyPage("/ui/r2-mem-optout");
    await pg.evaluate(() => {
      localStorage.setItem("__failUnsub", "1");
      const orig = Storage.prototype.setItem;
      Storage.prototype.setItem = function (k, v) {
        if (k === "orangeDrop.pushOptOut") throw new Error("QuotaExceededError");
        return orig.call(this, k, v);
      };
    });
    await pg.locator('[data-op="push-off"]').click();
    await pg.locator('.drop-tool-notify[data-notify-mode="off-pending"]').waitFor();
    assert.equal(await pg.evaluate(() => localStorage.getItem("orangeDrop.pushOptOut")), null, "前置：本机存储确实没写进去");
    await foreground(pg);
    await pg.waitForTimeout(900);
    assert.equal(await pg.locator(".drop-tool-notify").getAttribute("data-notify-mode"), "off-pending");
    assert.equal(await serverSubscribed(pg.deviceId), false, "不因存储失败而自动重新登记");
    assert.deepEqual(pg.errors, []);
    await pg.context().close();
  });

  await test("复审 R2 P1-02：已关闭但浏览器订阅仍在时，切回前台重试退订若仍失败，必须保持「关闭未完成」（不误报已关闭）；刷新后同样；退订恢复后才变「已关闭」", async () => {
    const pg = await openNotifyPage("/ui/r2-retry-unsub");
    await pg.evaluate(() => localStorage.setItem("__failUnsub", "1"));
    await pg.locator('[data-op="push-off"]').click();
    await pg.locator('.drop-tool-notify[data-notify-mode="off-pending"]').waitFor();
    assert.equal(await serverSubscribed(pg.deviceId), false);
    await foreground(pg);
    await pg.waitForTimeout(900);
    assert.equal(await pg.locator(".drop-tool-notify").getAttribute("data-notify-mode"), "off-pending", "前台重试退订仍失败");
    await pg.reload();
    await waitLive(pg);
    await pg.waitForTimeout(900);
    assert.equal(await pg.locator(".drop-tool-notify").getAttribute("data-notify-mode"), "off-pending", "刷新后仍如实显示");
    await pg.evaluate(() => localStorage.removeItem("__failUnsub"));
    await foreground(pg);
    await pg.locator('.drop-tool-notify[data-notify-mode="off"]').waitFor();
    assert.equal(await pg.evaluate(async () => !!(await (await navigator.serviceWorker.getRegistrations())[0]?.pushManager.getSubscription())), false, "浏览器订阅已真正退掉");
    assert.deepEqual(pg.errors, []);
    await pg.context().close();
  });

  await test("复审 R2 P1-02 竞态：补登记请求在途时用户点了关闭——迟到的补登记结果绝不把界面改回「已开启」，并自动向服务端补解绑", async () => {
    const pg = await openNotifyPage("/ui/r2-race");
    await fetch(`${base}/api/drop/push/subscribe`, {
      method: "DELETE",
      headers: { Cookie: ctx.ownerCookie, Origin: base, "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: pg.deviceId }),
    });
    let postSeen = false;
    await pg.route("**/api/drop/push/subscribe", async (route) => {
      if (route.request().method() === "POST") {
        postSeen = true;
        await new Promise((r) => setTimeout(r, 1500));
      }
      return route.continue();
    });
    await foreground(pg);
    for (let i = 0; i < 40 && !postSeen; i++) await pg.waitForTimeout(50);
    assert.ok(postSeen, "前置：补登记请求已发出");
    await pg.locator('[data-op="push-off"]').click();
    await pg.locator('.drop-tool-notify[data-notify-mode="off"]').waitFor();
    await pg.waitForTimeout(2500);
    assert.equal(await pg.locator(".drop-tool-notify").getAttribute("data-notify-mode"), "off", "迟到的补登记不覆盖用户的关闭");
    assert.equal(await serverSubscribed(pg.deviceId), false, "迟到登记成功后已自动补解绑");
    await pg.unroute("**/api/drop/push/subscribe");
    assert.deepEqual(pg.errors, []);
    await pg.context().close();
  });

  // ---------------- Mac ----------------
  await test("Mac Safari 网页：桌面通知提示「文件 → 添加到程序坞」（无按钮）；快捷指令入口与弹窗按 Mac 自适应，步骤下方高亮两行 Mac 提示", async () => {
    const mac = await openDrop({ width: 1280, height: 800 }, ctx.ownerCookie, MAC_SAFARI_UA);
    const row = mac.locator('.drop-tool-notify[data-notify-mode="mac-guide"]');
    await row.waitFor();
    const rowText = await row.textContent();
    assert.ok(rowText.includes("桌面通知"), rowText);
    assert.ok(rowText.includes("Mac Safari 可点「文件 → 添加到程序坞」打开，即可开启桌面通知"), rowText);
    assert.ok(!rowText.includes("锁屏") && !rowText.includes("主屏幕"));
    assert.equal(await row.locator("button").count(), 0);
    const scRow = mac.locator('.drop-tool-shortcut[data-shortcut-platform="mac"]');
    assert.ok((await scRow.textContent()).includes("快捷指令与系统分享"));
    assert.ok((await scRow.textContent()).includes("访达右键"));
    await assertLayoutHealthy(mac, "drop mac safari 1280");
    await row.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await shot(mac, "drop-mac-safari-guide-1280.png");
    await scRow.locator('[data-op="sc-open"]').click();
    const modal = mac.locator("#drop-sc-modal");
    await modal.locator('[data-op="sc-create"]').waitFor();
    assert.equal((await mac.locator("#drop-sc-title").textContent()).trim(), "快捷指令与系统分享");
    assert.ok((await modal.locator(".drop-sc-lead").textContent()).includes("在访达右键文件"));
    const tip = modal.locator(".drop-sc-mac.is-current");
    await tip.waitFor();
    const tipText = await tip.textContent();
    assert.ok(tipText.includes("把同一条快捷指令勾上「用作快速操作 → 访达与服务菜单」，就能在访达右键发送文件。"), tipText);
    assert.ok(tipText.includes("也可以给它设一个全局快捷键，一键发送剪贴板里的内容。"), tipText);
    assert.equal(await tip.locator("p").count(), 2);
    await modalHealthy(mac, "shortcut modal mac");
    await shot(mac, "drop-mac-shortcut-modal-1280.png");
    await modal.locator(".modal-body").evaluate((el) => (el.scrollTop = el.scrollHeight));
    await shot(mac, "drop-mac-shortcut-modal-tip-1280.png");
    await mac.keyboard.press("Escape");
    await modal.waitFor({ state: "detached" });
    // iPhone 上同一提示保留但不高亮；iPad 标题自适应；Windows 用通用标题
    await phone.locator('[data-op="sc-open"]').click();
    await phone.locator("#drop-sc-modal .drop-sc-mac").waitFor({ state: "attached" });
    assert.equal(await phone.locator("#drop-sc-modal .drop-sc-mac.is-current").count(), 0);
    assert.equal((await phone.locator("#drop-sc-title").textContent()).trim(), "iPhone 分享菜单设置");
    await phone.keyboard.press("Escape");
    await phone.locator("#drop-sc-modal").waitFor({ state: "detached" });
    const ipad = await newPage({ width: 820, height: 1180 }, ctx.ownerCookie, { userAgent: MAC_SAFARI_UA, hasTouch: true });
    await ipad.addInitScript(() => Object.defineProperty(navigator, "maxTouchPoints", { get: () => 5 }));
    await ipad.goto(`${base}/drop`);
    await waitLive(ipad);
    await ipad.locator('.drop-tool-notify[data-notify-mode="guide"]').waitFor();
    await ipad.locator('.drop-tool-shortcut[data-shortcut-platform="ipad"]').waitFor();
    await ipad.locator('[data-op="sc-open"]').click();
    assert.equal((await ipad.locator("#drop-sc-title").textContent()).trim(), "iPad 分享菜单设置");
    await ipad.context().close();
    const win = await openDrop({ width: 1280, height: 800 }, ctx.ownerCookie, UA.windows);
    assert.ok((await win.locator(".drop-tool-shortcut").textContent()).includes("快捷指令与系统分享"));
    await win.waitForTimeout(500);
    assert.equal(await win.locator('.drop-tool-notify[data-notify-mode="mac-guide"], .drop-tool-notify[data-notify-mode="guide"]').count(), 0, "Windows 不出现 Mac / iOS 引导");
    assert.ok(!(await win.locator("#drop-tools").textContent()).includes("程序坞"));
    await win.context().close();
    assert.deepEqual(mac.errors, []);
    await mac.context().close();
  });

  await test("Mac 从程序坞打开（Safari 独立窗口）与 Mac Chrome：桌面通知直接一键开启，订阅登记到服务端后真实收到加密推送", async () => {
    // 程序坞里的 Safari Web App：display-mode = standalone → 不再引导，直接给「开启」
    const dock = await newPage({ width: 1280, height: 800 }, ctx.ownerCookie, { userAgent: MAC_SAFARI_UA, serviceWorkers: "allow", browser: await getNotifyBrowser() });
    await dock.context().grantPermissions(["notifications"], { origin: base });
    await dock.addInitScript(() => {
      const orig = window.matchMedia.bind(window);
      window.matchMedia = (q) => (/display-mode:\s*standalone/.test(q) ? { matches: true, media: q, addEventListener() {}, removeEventListener() {} } : orig(q));
    });
    await dock.goto(`${base}/drop`);
    await waitLive(dock);
    const dockRow = dock.locator(".drop-tool-notify");
    await dock.locator('.drop-tool-notify[data-notify-mode="off"]').waitFor();
    assert.ok((await dockRow.textContent()).includes("桌面通知"));
    assert.equal(await dockRow.locator('[data-op="push-on"]').count(), 1);
    await dock.context().close();
    // Mac Chrome：真实通知权限 + 推送服务替身，完整开启 → 收推送 → 关闭
    const sub = makeBrowserSubscription(mockPush.endpoint("/ui/mac-chrome"));
    const mc = await newPage({ width: 1280, height: 800 }, ctx.ownerCookie, { userAgent: UA.mac, serviceWorkers: "allow", browser: await getNotifyBrowser() });
    await mc.context().grantPermissions(["notifications"], { origin: base });
    await stubPushService(mc, sub.json);
    await mc.goto(`${base}/drop`);
    await waitLive(mc);
    mc.deviceId = await mc.evaluate(() => localStorage.getItem("orangeDrop.deviceId"));
    const row = mc.locator(".drop-tool-notify");
    await mc.locator('.drop-tool-notify[data-notify-mode="off"]').waitFor();
    await row.locator('[data-op="push-on"]').click();
    await mc.locator("#drop-toast", { hasText: "桌面通知已开启" }).waitFor();
    await mc.locator('.drop-tool-notify[data-notify-mode="on"]').waitFor();
    await mc.locator("#drop-toast").waitFor({ state: "hidden", timeout: 5000 });
    await row.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await shot(mc, "drop-mac-chrome-notify-on-1280.png");
    const before = mockPush.received.length;
    const sent = await fetch(`${base}/api/drop/items`, {
      method: "POST",
      headers: { Cookie: ctx.ownerCookie, Origin: base, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Mac 桌面也能收到", fromDeviceId: phone.deviceId, toUserId: ctx.owner.id, toDeviceId: mc.deviceId }),
    });
    assert.equal(sent.status, 201);
    const pushed = await mockPush.waitFor((e) => e.path === "/ui/mac-chrome" && mockPush.received.indexOf(e) >= before);
    const note = JSON.parse(dropPush.decryptAes128gcm(pushed.body, sub.privateKey, sub.auth).toString("utf8"));
    assert.equal(note.title, "小橘传书");
    assert.match(note.body, / 发来文字：Mac 桌面也能收到$/);
    await row.locator('[data-op="push-off"]').click();
    await mc.locator("#drop-toast", { hasText: "已关闭桌面通知" }).waitFor();
    assert.deepEqual(mc.errors, []);
    await mc.context().close();
  });

  await test("Service Worker 接管后 /api/drop 请求不进入任何缓存", async () => {
    const swPage = await newPage({ width: 390, height: 844 }, ctx.ownerCookie, { serviceWorkers: "allow" });
    await swPage.goto(`${base}/`);
    await swPage.locator(".topbar").waitFor();
    await swPage.evaluate(async () => {
      if (!navigator.serviceWorker) return;
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg) await navigator.serviceWorker.ready;
    });
    await swPage.goto(`${base}/drop`);
    await waitLive(swPage);
    const r = await swPage.evaluate(async () => {
      const controlled = Boolean(navigator.serviceWorker && navigator.serviceWorker.controller);
      for (let i = 0; i < 2; i++) await (await fetch("/api/drop/items", { credentials: "include" })).json();
      await (await fetch("/api/drop/devices", { credentials: "include" })).json();
      const cached = [];
      for (const name of await caches.keys()) {
        const c = await caches.open(name);
        for (const req of await c.keys()) cached.push(new URL(req.url).pathname);
      }
      return { controlled, cached };
    });
    assert.ok(r.controlled, "/drop 页面应受 Service Worker 控制");
    assert.ok(!r.cached.some((p) => p.startsWith("/api/drop") || p.startsWith("/drop")), `SW 缓存中出现小橘传书数据: ${r.cached.join(", ")}`);
    await swPage.context().close();
  });

  console.log(`=== Orange Drop UI: ${passed} passed${SHOT_DIR ? ` (screenshots: ${SHOT_DIR})` : ""} ===`);
} finally {
  if (browser) await browser.close();
  if (notifyBrowser) await notifyBrowser.close();
  await ctx.stop();
  await mockPush.close();
}
