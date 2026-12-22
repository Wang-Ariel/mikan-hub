// Gate 4：小橘传书（Orange Drop）极简 PWA /drop 真实浏览器验收（专供 iPhone 主屏幕收件；零令牌「选设备 / 选家人」方案）。
// 1280×800 桌面 + 390×844 / 412×915 手机：主界面零新增入口、设置页极简卡片、打开即自动登记设备、
// 「我的设备 / 家人设备」分组点选、本机改名、移除旧设备、定向实时收发与隔离、mutationSeq 防旧快照覆盖、
// 混合上传汇总、单设备轻提示、刷新保态与 Service Worker 不缓存。
// 截图仅在设置 DROP_UI_SCREENSHOT_DIR 或 UI_GUARD_SCREENSHOT_DIR 时写入（仓库外的临时目录）。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server.mjs";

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

const ctx = await startFixtureServer();
const base = ctx.baseUrl;
let browser;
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
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: viewport.width < 500 ? 2 : 1,
    serviceWorkers: opts.serviceWorkers || "block",
    userAgent: opts.userAgent,
    hasTouch: Boolean(opts.hasTouch),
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

const UA = {
  windows: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
  iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
  harmony: "Mozilla/5.0 (Phone; OpenHarmony 5.0; HarmonyOS 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0 ArkWeb/4.1 Mobile Safari/537.36",
  mac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
};

async function openDrop(viewport, cookie, ua) {
  const page = await newPage(viewport, cookie, { userAgent: ua });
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
  for (const vp of [
    { width: 390, height: 844, tag: "iphone-safari-390", ua: UA.iphone, show: true },
    { width: 820, height: 1180, tag: "ipad-safari-820", ua: IPAD_UA, touch: true, show: true },
    { width: 390, height: 844, tag: "android-app-390", ua: ANDROID_APP_UA, show: false },
    { width: 1280, height: 800, tag: "windows-1280", ua: UA.windows, show: false },
    { width: 1280, height: 800, tag: "mac-chrome-1280", ua: UA.mac, show: false },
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
        assert.ok(text.includes("添加到主屏幕"));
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
    await page.addInitScript((owner) => {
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
      const real = await (await route.fetch()).json();
      real.myDevices = real.myDevices.filter((d) => d.isThis);
      real.familyDevices = [];
      real.familyMembers = [];
      return route.fulfill({ json: real });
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
  await ctx.stop();
}
