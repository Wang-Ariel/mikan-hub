// Gate 4：首页登录卡真实浏览器验收（手机 390×844 + 桌面 1280×800）。
// 1. Pingvin 拒绝失效 OAuth state 后回到 /?auth_error=oauth_state：登录卡显示一句「登录状态已过期，请再点一次登录」，
//    地址栏立即去掉 auth_error，刷新后不再出现；几何健康（无横向溢出、提示在卡片内）。
// 2. 登录按钮短时防重入：第一次点击后的导航还没回来时（OIDC discovery 冷刷新停顿）再点一次不会发起第二次登录；
//    bfcache 返回触发 pageshow 后按钮立即恢复可点，不会卡死。
// 截图仅在设置 OAUTH_LOGIN_SCREENSHOT_DIR 或 UI_GUARD_SCREENSHOT_DIR 时写入（仓库外的临时目录）。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server.mjs";

console.log("=== Gate 4: Sign-in gate auth_error notice & web-oauth re-entry lock (mobile 390x844 + desktop 1280x800) ===");
const SHOT_DIR = process.env.OAUTH_LOGIN_SCREENSHOT_DIR || process.env.UI_GUARD_SCREENSHOT_DIR || "";
if (SHOT_DIR) fs.mkdirSync(SHOT_DIR, { recursive: true });
const NOTICE = "登录状态已过期，请再点一次登录";

const ctx = await startFixtureServer();
const base = ctx.baseUrl;
let browser;
let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  [PASS] ${name}`);
}

async function newPage(viewport) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: viewport.width < 500 ? 2 : 1, serviceWorkers: "block" });
  // Every sign-in start is slow like a cold OIDC discovery refresh, then answers 204 so the
  // navigation never commits and the page stays put (a request held forever crashes headless).
  const starts = [];
  await context.route("**/api/family/auth/start**", async (route) => {
    starts.push(route.request().url());
    await new Promise((r) => setTimeout(r, 1500));
    await route.fulfill({ status: 204, body: "" }).catch(() => {});
  });
  return { context, page: await context.newPage(), starts };
}

async function assertGateHealthy(page, viewport, label) {
  const g = await page.evaluate(() => {
    const card = document.querySelector(".gate-card").getBoundingClientRect();
    const notice = document.querySelector(".gate-notice");
    const n = notice ? notice.getBoundingClientRect() : null;
    const btn = document.querySelector('[data-action="web-oauth"]').getBoundingClientRect();
    return {
      scrollW: document.documentElement.scrollWidth,
      clientW: document.documentElement.clientWidth,
      card: { left: card.left, right: card.right, top: card.top, bottom: card.bottom },
      notice: n && { left: n.left, right: n.right, top: n.top, bottom: n.bottom, h: n.height },
      btn: { top: btn.top, h: btn.height },
    };
  });
  assert.ok(g.scrollW <= g.clientW, `${label}: horizontal overflow ${g.scrollW} > ${g.clientW}`);
  assert.ok(g.card.left >= 0 && g.card.right <= viewport.width, `${label}: gate card escapes viewport`);
  assert.ok(g.btn.h >= 40, `${label}: sign-in button too small (${g.btn.h}px)`);
  if (g.notice) {
    assert.ok(g.notice.left >= g.card.left && g.notice.right <= g.card.right, `${label}: notice escapes the card`);
    assert.ok(g.notice.h > 0 && g.notice.h <= 48, `${label}: notice should be one short line (${g.notice.h}px)`);
    assert.ok(g.notice.bottom <= g.btn.top, `${label}: notice must sit above the sign-in button`);
  }
}

async function shot(page, name) {
  if (SHOT_DIR) await page.screenshot({ path: path.join(SHOT_DIR, name), fullPage: true });
}

try {
  browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}) });

  for (const vp of [{ width: 390, height: 844, tag: "390" }, { width: 1280, height: 800, tag: "1280" }]) {
    await test(`${vp.tag}px /?auth_error=oauth_state：登录卡显示一句过期提示，地址栏立即清掉参数，刷新不再出现`, async () => {
      const { context, page } = await newPage(vp);
      await page.goto(`${base}/?auth_error=oauth_state`);
      await page.locator(".gate-card").waitFor();
      const notice = page.locator(".gate-card .gate-notice");
      assert.equal((await notice.textContent()).trim(), NOTICE);
      assert.equal(await notice.getAttribute("role"), "status");
      const u = new URL(page.url());
      assert.equal(u.searchParams.has("auth_error"), false, `auth_error must be stripped, got ${page.url()}`);
      assert.equal(u.pathname, "/");
      await assertGateHealthy(page, vp, `notice-${vp.tag}`);
      await shot(page, `oauth-login-notice-${vp.tag}.png`);

      await page.reload();
      await page.locator(".gate-card").waitFor();
      assert.equal(await page.locator(".gate-notice").count(), 0, "a reload must not show the notice again");
      await assertGateHealthy(page, vp, `reload-${vp.tag}`);
      await context.close();
    });
  }

  await test("无关或未知的 auth_error 不显示提示，也同样被清掉", async () => {
    const { context, page } = await newPage({ width: 390, height: 844 });
    await page.goto(`${base}/?auth_error=%3Cb%3Ex%3C%2Fb%3E`);
    await page.locator(".gate-card").waitFor();
    assert.equal(await page.locator(".gate-notice").count(), 0);
    assert.equal(new URL(page.url()).searchParams.has("auth_error"), false);
    await context.close();
  });

  await test("390px 登录按钮防双击：导航未返回前再点不发第二次登录；pageshow（bfcache 返回）后立即恢复可点", async () => {
    const { context, page, starts } = await newPage({ width: 390, height: 844 });
    await page.goto(`${base}/?auth_error=oauth_state`);
    const btn = page.locator('.gate-card [data-action="web-oauth"]').first();
    await btn.waitFor();
    assert.equal(await btn.getAttribute("aria-disabled"), null);

    await btn.click({ noWaitAfter: true });
    await page.waitForTimeout(400);
    assert.equal(starts.length, 1, "first tap must start exactly one sign-in");
    assert.equal(await btn.getAttribute("aria-disabled"), "true", "button must show busy while the sign-in is on its way");
    assert.equal(await btn.getAttribute("aria-busy"), "true");
    await shot(page, "oauth-login-busy-390.png");

    // Second tap during the slow start (force: Playwright itself would wait on aria-disabled).
    await btn.click({ force: true, noWaitAfter: true });
    await page.waitForTimeout(400);
    assert.equal(starts.length, 1, `second tap must not start another OAuth attempt (got ${starts.length})`);

    // iOS Safari swipe back from the IdP page restores this page from the back/forward cache.
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    assert.equal(await btn.getAttribute("aria-disabled"), null, "pageshow must restore the button");
    assert.equal(await btn.getAttribute("aria-busy"), null);
    await btn.click({ noWaitAfter: true });
    await page.waitForTimeout(400);
    assert.equal(starts.length, 2, "after pageshow the button must start a sign-in again");
    for (const s of starts) assert.equal(new URL(s).pathname, "/api/family/auth/start");
    await context.close();
  });

  await test("390px 分享页登录时 state 失效回首页：保留原分享目标，重试用新 attemptId，登录完成后仍回到原分享", async () => {
    const PENDING_KEY = "family_hub_pending_deeplink_v1";
    const { context, page, starts } = await newPage({ width: 390, height: 844 });
    const readPending = () => page.evaluate((k) => JSON.parse(window.sessionStorage.getItem(k) || "null"), PENDING_KEY);
    const flowOf = (url) => new URL(url).searchParams.get("flow");

    // 1. Anonymous visit to a share stashes it as this tab's pending deep link; tapping sign-in starts attempt A.
    await page.goto(`${base}/s/sample-pack`);
    const btn = page.locator('.gate-card [data-action="web-oauth"]').first();
    await btn.waitFor();
    const recA = await readPending();
    assert.equal(recA && recA.target, "/s/sample-pack");
    await btn.click({ noWaitAfter: true });
    await page.waitForTimeout(400);
    assert.equal(starts.length, 1);
    assert.equal(flowOf(starts[0]), recA.attemptId, "first sign-in must carry attempt A");
    assert.equal((await readPending()).started, true);

    // 2. Pingvin rejects the OAuth state and sends this tab to /?auth_error=oauth_state.
    await page.goto(`${base}/?auth_error=oauth_state`);
    await page.locator(".gate-card .gate-notice").waitFor();
    const recB = await readPending();
    assert.ok(recB, "pending deep link must survive the state-error return to the home page");
    assert.equal(recB.target, "/s/sample-pack");
    assert.notEqual(recB.attemptId, recA.attemptId, "retry must use a fresh attempt id");
    assert.equal(recB.started, false);

    // 3. Retry sign-in carries attempt B.
    const retryBtn = page.locator('.gate-card [data-action="web-oauth"]').first();
    await retryBtn.click({ noWaitAfter: true });
    await page.waitForTimeout(400);
    assert.equal(starts.length, 2);
    assert.equal(flowOf(starts[1]), recB.attemptId, "retry sign-in must carry the new attempt id");
    assert.equal((await readPending()).started, true);

    // 4. Sign-in completes (Pingvin lands on "/" with the session + this tab's flow nonce): back to the share.
    const [name, value] = ctx.ownerCookie.split("=");
    const host = new URL(base).hostname;
    await context.addCookies([
      { name, value, domain: host, path: "/" },
      { name: "family_auth_flow", value: recB.attemptId, domain: host, path: "/" },
    ]);
    await page.goto(`${base}/`);
    // In the hub a resumed share target opens its detail modal.
    await page.waitForSelector(".modal-card .detail-content", { timeout: 15000 });
    assert.ok((await page.textContent(".modal-card")).includes("示例宠物包"), "sign-in must land back on the original share");
    assert.equal(await readPending(), null, "pending deep link is consumed once the sign-in returns");
    await context.close();
  });

  console.log(`=== Sign-in gate UI: ${passed} passed ===`);
} finally {
  if (browser) await browser.close();
  await ctx.stop();
}
