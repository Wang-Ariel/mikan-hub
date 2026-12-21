// Gate 4：桌面客户端「浏览器一键登录」确认页 /desktop-auth 真实浏览器验收（手机 390×844 + 桌面 1280×800）。
// 未登录 → 去登录 → 登录后回到 "/" 自动带回确认页；只有「允许登录 / 取消」两个按钮、无横向溢出、触控目标 ≥ 44px；
// 点「允许登录」后桌面端 poll 换得会话，点「取消」后 poll 返回 denied。
// 截图仅在设置 DESKTOP_AUTH_SCREENSHOT_DIR 或 UI_GUARD_SCREENSHOT_DIR 时写入（仓库外的临时目录）。
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server.mjs";

console.log("=== Gate 4: Desktop sign-in confirmation page (mobile 390x844 + desktop 1280x800) ===");
const SHOT_DIR = process.env.DESKTOP_AUTH_SCREENSHOT_DIR || process.env.UI_GUARD_SCREENSHOT_DIR || "";
if (SHOT_DIR) fs.mkdirSync(SHOT_DIR, { recursive: true });

const ctx = await startFixtureServer();
const base = ctx.baseUrl;
const host = new URL(base).hostname;
const b64url = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
let browser;
let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  [PASS] ${name}`);
}

async function newPair(deviceName) {
  const verifier = b64url(crypto.randomBytes(48));
  const challenge = b64url(crypto.createHash("sha256").update(verifier, "ascii").digest());
  const res = await fetch(`${base}/api/desktop/auth/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ deviceName, platform: "windows", codeChallenge: challenge }),
  });
  assert.equal(res.status, 201);
  return { verifier, ...(await res.json()) };
}

async function poll(p) {
  const res = await fetch(`${base}/api/desktop/auth/poll`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pairId: p.pairId, codeVerifier: p.verifier }),
  });
  return res.json();
}

async function newPage(viewport, cookie) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: viewport.width < 500 ? 2 : 1, serviceWorkers: "block" });
  if (cookie) {
    const [name, value] = cookie.split("=");
    await context.addCookies([{ name, value, domain: host, path: "/" }]);
  }
  return { context, page: await context.newPage() };
}

async function shot(page, name) {
  if (SHOT_DIR) await page.screenshot({ path: path.join(SHOT_DIR, name), fullPage: true });
}

// 几何健康：无横向溢出、卡片在视口内、按钮可点且足够大、标题不被截断
async function assertHealthy(page, viewport, label) {
  const g = await page.evaluate(() => {
    const main = document.querySelector("main").getBoundingClientRect();
    const h1 = document.querySelector("h1");
    const buttons = [...document.querySelectorAll("button, a.btn")].map((b) => {
      const r = b.getBoundingClientRect();
      return { text: b.textContent.trim(), w: r.width, h: r.height, left: r.left, right: r.right };
    });
    return {
      scrollW: document.documentElement.scrollWidth,
      clientW: document.documentElement.clientWidth,
      main: { left: main.left, right: main.right, width: main.width },
      h1Overflow: h1.scrollWidth > h1.clientWidth + 1,
      buttons,
    };
  });
  assert.ok(g.scrollW <= g.clientW, `${label}: horizontal overflow ${g.scrollW} > ${g.clientW}`);
  assert.ok(g.main.left >= 0 && g.main.right <= viewport.width, `${label}: card escapes viewport`);
  assert.ok(!g.h1Overflow, `${label}: title clipped`);
  for (const b of g.buttons) {
    assert.ok(b.h >= 44 && b.w >= 44, `${label}: button "${b.text}" too small (${b.w}x${b.h})`);
    assert.ok(b.left >= 0 && b.right <= viewport.width, `${label}: button "${b.text}" off-screen`);
  }
  return g;
}

try {
  browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}) });

  await test("390px 未登录：提示先登录且浏览本页不留回跳记号；从这里「去登录」完成后访问首页自动带回确认页，其他标签页的普通登录不受影响", async () => {
    const vp = { width: 390, height: 844 };
    const p = await newPair("书房的 Windows 电脑");
    const { context, page } = await newPage(vp, "");
    await page.goto(`${base}${p.authorizeUrl}`);
    assert.equal(await page.locator("h1").textContent(), "请先登录 Orange Hub");
    await assertHealthy(page, vp, "anon-390");
    await shot(page, "desktop-auth-login-first-390.png");
    assert.ok(!(await context.cookies()).some((c) => c.name === "family_desktop_pair"), "仅浏览确认页不写回跳记号");
    // 另一标签页的普通登录：不被带到确认页
    const [name, value] = ctx.ownerCookie.split("=");
    const other = await newPage(vp, ctx.ownerCookie);
    await other.page.goto(`${base}/`);
    assert.equal(new URL(other.page.url()).pathname, "/");
    await other.context.close();
    // 从确认页点「去登录」：经 /desktop-auth/login 以一次性 nonce 发起标准登录（OAuth 跳转本身在夹具外，按 Set-Cookie 逐跳走完）
    const href = await page.locator(".actions a").first().getAttribute("href");
    assert.match(href, /^\/desktop-auth\/login\?pair=/);
    const hop1 = await context.request.get(`${base}${href}`, { maxRedirects: 0 });
    assert.equal(hop1.status(), 302);
    const hop2 = await context.request.get(new URL(hop1.headers().location, base).href, { maxRedirects: 0 });
    assert.equal(hop2.status(), 302);
    const cookies = await context.cookies();
    const pairCookie = cookies.find((c) => c.name === "family_desktop_pair");
    const flowCookie = cookies.find((c) => c.name === "family_auth_flow");
    assert.ok(pairCookie && pairCookie.httpOnly && flowCookie && decodeURIComponent(pairCookie.value) === `${p.pairId}.${flowCookie.value}`);
    // 模拟 OAuth 完成：带上会话后回到首页
    await context.addCookies([{ name, value, domain: host, path: "/" }]);
    await page.goto(`${base}/`);
    assert.equal(new URL(page.url()).pathname, "/desktop-auth");
    assert.equal(new URL(page.url()).searchParams.get("pair"), p.pairId);
    assert.equal(await page.locator("h1").textContent(), "允许「书房的 Windows 电脑」登录 Orange Hub？");
    const after = await context.cookies();
    assert.ok(!after.some((c) => c.name === "family_desktop_pair" || c.name === "family_auth_flow"), "带回后清除记号");
    await context.close();
  });

  for (const vp of [
    { width: 390, height: 844, tag: "390" },
    { width: 1280, height: 800, tag: "1280" },
  ]) {
    await test(`${vp.tag}px 确认页：只有「取消 / 允许登录」两个按钮，几何健康；点「允许登录」后桌面端换得会话`, async () => {
      const p = await newPair("一个名字特别特别长的家庭书房 Windows 台式电脑（二楼）");
      const { context, page } = await newPage(vp, ctx.ownerCookie);
      await page.goto(`${base}${p.authorizeUrl}`);
      const title = await page.locator("h1").textContent();
      assert.equal(title, "允许「一个名字特别特别长的家庭书房 Windows 台式电脑（二楼）」登录 Orange Hub？");
      const buttons = await page.locator("button").allTextContents();
      assert.deepEqual(buttons.map((t) => t.trim()), ["取消", "允许登录"]);
      assert.equal(await page.locator("script").count(), 0);
      await assertHealthy(page, vp, `confirm-${vp.tag}`);
      await shot(page, `desktop-auth-confirm-${vp.tag}.png`);
      assert.deepEqual(await poll(p), { status: "pending" });
      await page.getByRole("button", { name: "允许登录" }).click();
      await page.waitForLoadState("domcontentloaded");
      assert.equal(await page.locator("h1").textContent(), "已允许登录");
      await assertHealthy(page, vp, `approved-${vp.tag}`);
      await shot(page, `desktop-auth-approved-${vp.tag}.png`);
      const r = await poll(p);
      assert.equal(r.status, "approved");
      assert.equal(r.user.id, ctx.owner.id);
      assert.deepEqual(await poll(p), { status: "expired" }, "一次性消费");
      await context.close();
    });
  }

  await test("390px 点「取消」：页面提示已取消，桌面端 poll 返回 denied", async () => {
    const vp = { width: 390, height: 844 };
    const p = await newPair("不认识的电脑");
    const { context, page } = await newPage(vp, ctx.familyCookie);
    await page.goto(`${base}${p.authorizeUrl}`);
    await page.getByRole("button", { name: "取消" }).click();
    await page.waitForLoadState("domcontentloaded");
    assert.equal(await page.locator("h1").textContent(), "已取消登录");
    await assertHealthy(page, vp, "denied-390");
    await shot(page, "desktop-auth-denied-390.png");
    assert.deepEqual(await poll(p), { status: "denied" });
    // 失效后再次打开确认页：410 提示
    const resp = await page.goto(`${base}${p.authorizeUrl}`);
    assert.equal(resp.status(), 410);
    assert.equal(await page.locator("h1").textContent(), "登录请求已失效");
    await assertHealthy(page, vp, "expired-390");
    await context.close();
  });

  console.log(`=== Desktop sign-in UI: ${passed} passed ===`);
} finally {
  if (browser) await browser.close();
  await ctx.stop();
}
