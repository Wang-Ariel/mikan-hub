// Gate 4：设置页「网页托管部署令牌（个人专属 Token）」真实 Chromium 验收（手机 390×844 + 桌面 1280×800）。
// /api/artifact-host/* 经 Playwright route 同源转发到 fixture 的 Mock Artifact Host（等价于生产 Caddy 反代），
// 浏览器真实携带的 Cookie / Origin / X-Requested-With 原样交给 mock 校验。
// 1. 普通成员与管理员：首次生成（无确认）→ 一次性明文 → 复制 .env / 仅复制 Token → 「我已复制，隐藏」→
//    二次确认重新生成（取消不发请求，确认后前缀更换、旧令牌作废）→ 关闭重开 / pagehide / 刷新后 DOM 与 storage 零明文。
// 2. CSRF：每个 rotate 都带 X-Requested-With: fetch；缺失时被 mock 以 403 拦截并在卡片内显式报错，可重试。
// 3. 错误显式化：读取 500 / 403 / 401 / 断网、生成 500 / 断网都在卡片内显示错误与重试入口，绝不静默。
// 4. 零噪音：ENABLE_ARTIFACT_HOST=false 时不发任何请求、卡片不渲染、控制台零相关输出；上游 404/501/502/503 只隐藏卡片。
// 5. 390px / 1280px 几何健康：无横向溢出、按钮 ≥34px 不截断、代码块折行不撑破卡片、两列复制按钮等宽。
// 截图仅在设置 ARTIFACT_TOKEN_SCREENSHOT_DIR 或 UI_GUARD_SCREENSHOT_DIR 时写入（仓库外的临时目录）。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
import { ARTIFACT_HOST_TOKEN_RE, startFixtureServer } from "./fixture-server.mjs";

console.log("=== Gate 4: Settings · artifact host deploy token card (mobile 390x844 + desktop 1280x800) ===");
const SHOT_DIR = process.env.ARTIFACT_TOKEN_SCREENSHOT_DIR || process.env.UI_GUARD_SCREENSHOT_DIR || "";
if (SHOT_DIR) fs.mkdirSync(SHOT_DIR, { recursive: true });
const MOBILE = { width: 390, height: 844, tag: "390" };
const DESKTOP = { width: 1280, height: 800, tag: "1280" };
const ENV_PATH = "~/.eureka/relay-artifact.env";

const ctx = await startFixtureServer();
const base = ctx.baseUrl;
const mock = ctx.mockArtifactHost;
let ctxOff = null;
let browser;
let passed = 0;
// ARTIFACT_TOKEN_UI_ONLY=<子串> 只跑名称包含该子串的用例（用于单独复现回归用例的修前红 / 修后绿）。
const ONLY = process.env.ARTIFACT_TOKEN_UI_ONLY || "";
async function test(name, fn) {
  if (ONLY && !name.includes(ONLY)) return;
  await fn();
  passed++;
  console.log(`  [PASS] ${name}`);
}

const ROLES = {
  member: { cookie: ctx.familyCookie, owner: ctx.familyUser.email.toLowerCase(), label: "普通成员" },
  admin: { cookie: ctx.ownerCookie, owner: ctx.owner.email.toLowerCase(), label: "管理员" },
};

// 打开一个已登录会话：route 把 /api/artifact-host/* 交给 mock，并可模拟去掉某些标头（CSRF）或断网。
async function openSession(vp, cookie, opts = {}) {
  const fixture = opts.fixture || ctx;
  const host = opts.host || mock;
  const context = await browser.newContext({
    viewport: { width: vp.width, height: vp.height },
    deviceScaleFactor: vp.width < 500 ? 2 : 1,
    serviceWorkers: "block",
  });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: fixture.baseUrl });
  await context.addCookies([{ name: "access_token", value: cookie.replace("access_token=", ""), url: fixture.baseUrl }]);
  // holdRotate：把 rotate 挂起在 mock 处理之前（服务端尚未生成），直到测试调用 s.releaseRotate()。
  const s = { context, calls: [], requests: [], console: [], errors: [], strip: [], networkFail: false, holdRotate: false };
  s.rotateArrived = null;
  s.armRotateHold = () => {
    s.holdRotate = true;
    s.rotateGate = new Promise((resolve) => (s.releaseRotate = resolve));
    s.rotateArrivedPromise = new Promise((resolve) => (s.rotateArrived = resolve));
  };
  await context.route("**/api/artifact-host/**", async (route) => {
    const req = route.request();
    const headers = await req.allHeaders();
    const pathname = new URL(req.url()).pathname;
    s.calls.push({ method: req.method(), path: pathname, headers });
    if (s.networkFail) return route.abort("failed");
    if (s.holdRotate && pathname.endsWith("/rotate")) {
      s.holdRotate = false;
      s.rotateArrived();
      await s.rotateGate;
    }
    const forwarded = Object.fromEntries(Object.entries(headers).filter(([k]) => !s.strip.includes(k.toLowerCase())));
    const out = host.handle({ method: req.method(), path: pathname, headers: forwarded });
    return route.fulfill({ status: out.status, headers: out.headers, body: out.body });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  s.authRefresh = 0;
  page.on("request", (r) => {
    const p = new URL(r.url()).pathname;
    if (p.startsWith("/api/artifact-host")) s.requests.push(r.url());
    if (p === "/api/auth/token") s.authRefresh++;
  });
  page.on("console", (m) => s.console.push({ type: m.type(), text: m.text(), url: (m.location() && m.location().url) || "" }));
  page.on("pageerror", (e) => s.errors.push(e.message));
  s.page = page;
  return s;
}

async function openSettings(s, fixture = ctx) {
  const { page } = s;
  if (!page.url().startsWith(fixture.baseUrl)) await page.goto(`${fixture.baseUrl}/`);
  await page.locator(".topbar").waitFor();
  await page.locator('[data-action="nav-mine"]:visible').first().click();
  await page.locator('.mine-topbar [data-action="open-settings"]').click();
  await page.locator('.modal-card[aria-label="设置"] [data-action="signout"]').waitFor();
}

async function closeSettings(page) {
  await page.click('[data-action="close-settings"]');
  await page.locator('.modal-card[aria-label="设置"]').waitFor({ state: "detached" });
}

const card = (page) => page.locator(".artifact-token-card");

async function waitCardState(page, status) {
  await page.waitForFunction((st) => {
    const el = document.querySelector(".artifact-token-card");
    return el && el.getAttribute("data-artifact-token-state") === st;
  }, status);
}

// DOM、URL、Cookie、localStorage、sessionStorage 中都不得出现明文令牌。
async function assertNoPlaintext(page, tokens, label) {
  const leaks = await page.evaluate((list) => {
    const dump = (st) => {
      const out = [];
      for (let i = 0; i < st.length; i++) out.push(`${st.key(i)}=${st.getItem(st.key(i))}`);
      return out.join("\n");
    };
    const sources = {
      dom: document.documentElement.outerHTML,
      url: location.href,
      cookie: document.cookie,
      localStorage: dump(localStorage),
      sessionStorage: dump(sessionStorage),
      history: JSON.stringify(history.state || null),
    };
    const found = [];
    for (const [where, text] of Object.entries(sources)) {
      for (const tok of list) if (tok && text.includes(tok)) found.push(where);
      if (where !== "dom" && /mhk_[0-9a-f]{16,}/.test(text)) found.push(`${where}(pattern)`);
    }
    return found;
  }, tokens);
  assert.deepEqual(leaks, [], `${label}: plaintext token leaked into ${leaks.join(", ")}`);
}

async function assertCardLayout(page, vp, label) {
  const g = await page.evaluate(() => {
    const c = document.querySelector(".artifact-token-card");
    const modal = document.querySelector('.modal-card[aria-label="设置"]');
    const cr = c.getBoundingClientRect();
    const mr = modal.getBoundingClientRect();
    const btns = [...c.querySelectorAll(".btn")].map((b) => {
      const r = b.getBoundingClientRect();
      return { text: b.textContent.trim(), h: r.height, w: r.width, top: r.top, left: r.left, right: r.right, sw: b.scrollWidth, cw: b.clientWidth };
    });
    const grid = [...c.querySelectorAll(".action-grid-2 > .btn")].map((b) => {
      const r = b.getBoundingClientRect();
      return { w: r.width, top: r.top };
    });
    const pre = c.querySelector(".artifact-token-env");
    const pr = pre && pre.getBoundingClientRect();
    const head = c.querySelector(".artifact-token-head").getBoundingClientRect();
    const desc = c.querySelector(".artifact-token-desc");
    const descLines = Math.round(desc.getBoundingClientRect().height / parseFloat(getComputedStyle(desc).lineHeight));
    return {
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      modalOverflow: modal.scrollWidth - modal.clientWidth,
      cardOverflow: c.scrollWidth - c.clientWidth,
      card: { left: cr.left, right: cr.right },
      modal: { left: mr.left, right: mr.right },
      headH: head.height,
      descLines,
      btns,
      grid,
      pre: pre ? { sw: pre.scrollWidth, cw: pre.clientWidth, left: pr.left, right: pr.right } : null,
    };
  });
  assert.ok(g.docOverflow <= 0, `${label}: page overflows horizontally by ${g.docOverflow}px`);
  assert.ok(g.modalOverflow <= 0, `${label}: settings modal overflows by ${g.modalOverflow}px`);
  assert.ok(g.cardOverflow <= 0, `${label}: card overflows by ${g.cardOverflow}px`);
  assert.ok(g.card.left >= g.modal.left - 0.5 && g.card.right <= g.modal.right + 0.5, `${label}: card escapes the modal`);
  assert.ok(g.card.right <= vp.width && g.card.left >= 0, `${label}: card escapes the viewport`);
  assert.ok(g.headH <= 32, `${label}: card header must stay on one row (${g.headH}px)`);
  assert.equal(g.descLines, 1, `${label}: subtitle must stay on one line (no orphan character)`);
  for (const b of g.btns) {
    assert.ok(b.h >= 34 && b.h <= 40, `${label}: button "${b.text}" height ${b.h}px`);
    assert.ok(b.left >= g.card.left - 0.5 && b.right <= g.card.right + 0.5, `${label}: button "${b.text}" escapes the card`);
    assert.ok(b.sw <= b.cw + 1, `${label}: button "${b.text}" label is clipped (${b.sw} > ${b.cw})`);
  }
  if (g.grid.length) {
    assert.equal(g.grid.length, 2, `${label}: copy row must hold exactly 2 buttons`);
    assert.ok(Math.abs(g.grid[0].w - g.grid[1].w) <= 1.5, `${label}: copy buttons must be equal width ${JSON.stringify(g.grid)}`);
    assert.ok(Math.abs(g.grid[0].top - g.grid[1].top) <= 1, `${label}: copy buttons must share one row`);
  }
  if (g.pre) {
    assert.ok(g.pre.sw <= g.pre.cw + 1, `${label}: .env block must wrap instead of overflowing (${g.pre.sw} > ${g.pre.cw})`);
    assert.ok(g.pre.left >= g.card.left && g.pre.right <= g.card.right, `${label}: .env block escapes the card`);
  }
}

async function shot(page, name) {
  if (!SHOT_DIR) return;
  await card(page).scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(SHOT_DIR, name) });
}

async function pageShot(page, name) {
  if (SHOT_DIR) await page.screenshot({ path: path.join(SHOT_DIR, name) });
}

async function readEnvBlock(page) {
  return (await page.locator(".artifact-token-env").textContent()).trim();
}

async function clipboardText(page) {
  // Windows 系统剪贴板读回时会把 LF 转成 CRLF；统一成 LF 再比较。
  return (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, "\n");
}

// 应用自身的 console.error / warn 都算噪音；排除浏览器原生的资源加载行、被测试屏蔽的 SW 注册提示，
// 以及与本卡片无关的 pdf.js worker 预览日志。pageerror 一律不允许（各用例单独断言）。
function appNoise(s) {
  return s.console.filter(
    (m) =>
      (m.type === "error" || m.type === "warning") &&
      !m.text.startsWith("Failed to load resource") &&
      !m.text.includes("Service Worker registration blocked") &&
      !m.url.includes("/assets/family/pdfjs/")
  );
}

function rotateCalls(s) {
  return s.calls.filter((c) => c.path === "/api/artifact-host/my-token/rotate");
}

try {
  browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}) });

  for (const [vp, roleKey] of [
    [MOBILE, "member"],
    [DESKTOP, "admin"],
    [MOBILE, "admin"],
    [DESKTOP, "member"],
  ]) {
    const role = ROLES[roleKey];
    await test(`${vp.tag}px ${role.label}：首次生成 → 一次性明文 → 复制 → 隐藏 → 二次确认重新生成 → 关闭重开 / pagehide / 刷新零明文残留`, async () => {
      mock.reset();
      const s = await openSession(vp, role.cookie);
      const { page } = s;
      const seen = [];
      await openSettings(s);
      await waitCardState(page, "ready");
      const c = card(page);
      assert.ok((await c.textContent()).includes("尚未生成个人部署令牌"));
      assert.equal((await c.locator(".badge").textContent()).trim(), "未生成");
      assert.ok((await c.locator(".artifact-token-desc").textContent()).includes("供 Eureka 发布网页，自动归属当前账号"));
      assert.equal(await c.locator('[data-action="artifact-token-rotate"]').textContent().then((t) => t.trim()), "生成我的部署令牌");
      const getCall = s.calls.find((x) => x.path === "/api/artifact-host/my-token");
      assert.equal(getCall.headers["x-requested-with"], "fetch", "GET must carry X-Requested-With: fetch");
      await assertCardLayout(page, vp, `empty ${vp.tag}`);
      await shot(page, `artifact-token-empty-${vp.tag}-${roleKey}.png`);

      // 首次生成：不弹确认，直接请求
      await c.locator('[data-action="artifact-token-rotate"]').click();
      await page.locator("[data-artifact-token-reveal]").waitFor();
      assert.equal(await page.locator("#fh-dialog-backdrop").count(), 0, "first generation must not ask for confirmation");
      const env1 = await readEnvBlock(page);
      const token1 = /RELAY_ARTIFACT_TOKEN=(\S+)/.exec(env1)[1];
      seen.push(token1);
      assert.match(token1, ARTIFACT_HOST_TOKEN_RE);
      assert.equal(env1, `RELAY_ARTIFACT_URL=${base}\nRELAY_ARTIFACT_TOKEN=${token1}`, "must show the server envTemplate (2 lines)");
      assert.equal(mock.useToken(token1), role.owner, "the displayed token must be the live one for this account");
      const revealText = await c.textContent();
      assert.ok(revealText.includes(`仅展示本次，请立即复制保存到 ${ENV_PATH}（关闭设置或刷新后不再显示）`), revealText);
      assert.ok(revealText.includes(`${token1.slice(0, 8)}…`), "prefix must switch to the new token");
      assert.ok(revealText.includes(role.owner), "owner must be shown");
      assert.equal((await c.locator(".badge").textContent()).trim(), "已生成");
      const post = rotateCalls(s)[0];
      assert.equal(post.method, "POST");
      assert.equal(post.headers["x-requested-with"], "fetch", "rotate must carry X-Requested-With: fetch");
      assert.equal(post.headers.origin, base, "rotate must be a same-origin request");
      await assertNoPlaintext(page, [], `reveal ${vp.tag} (storage/URL only)`);
      await assertCardLayout(page, vp, `reveal ${vp.tag}`);
      await shot(page, `artifact-token-reveal-${vp.tag}-${roleKey}.png`);

      // 复制 .env（带结尾换行）与仅复制 Token，按钮给出已复制反馈
      await c.locator('[data-action="artifact-token-copy-env"]').click();
      await page.waitForFunction(() => document.querySelector('[data-action="artifact-token-copy-env"]').textContent.includes("已复制"));
      assert.equal(await clipboardText(page), `${env1}\n`);
      await c.locator('[data-action="artifact-token-copy-token"]').click();
      await page.waitForFunction(() => document.querySelector('[data-action="artifact-token-copy-token"]').textContent.includes("已复制"));
      assert.equal(await clipboardText(page), token1);
      if (vp === MOBILE && roleKey === "member") await shot(page, `artifact-token-copied-${vp.tag}.png`);

      // 我已复制，隐藏：内存与 DOM 立即清空，只剩前缀与时间
      await c.locator('[data-action="artifact-token-hide"]').click();
      await page.locator("[data-artifact-token-reveal]").waitFor({ state: "detached" });
      await assertNoPlaintext(page, seen, `after hide ${vp.tag}`);
      assert.ok((await c.textContent()).includes(`${token1.slice(0, 8)}…`));
      assert.equal(await c.locator('[data-action="artifact-token-rotate"]').textContent().then((t) => t.trim()), "重新生成令牌");
      await assertCardLayout(page, vp, `has-token ${vp.tag}`);
      await shot(page, `artifact-token-has-token-${vp.tag}-${roleKey}.png`);

      // 重新生成：二次确认；取消不发请求
      const before = rotateCalls(s).length;
      await c.locator('[data-action="artifact-token-rotate"]').click();
      await page.locator("#fh-dialog-backdrop").waitFor();
      const dialogText = await page.locator(".fh-dialog-card").textContent();
      assert.ok(dialogText.includes("旧令牌会立即作废") && dialogText.includes(ENV_PATH), dialogText);
      if (vp === MOBILE && roleKey === "member") await pageShot(page, "artifact-token-confirm-390.png");
      await page.click("#fh-dialog-cancel");
      await page.locator("#fh-dialog-backdrop").waitFor({ state: "detached" });
      await page.waitForTimeout(200);
      assert.equal(rotateCalls(s).length, before, "cancel must not rotate");
      assert.equal(mock.useToken(token1), role.owner, "old token still valid after cancel");

      await c.locator('[data-action="artifact-token-rotate"]').click();
      await page.locator("#fh-dialog-ok").click();
      await page.locator("[data-artifact-token-reveal]").waitFor();
      const token2 = /RELAY_ARTIFACT_TOKEN=(\S+)/.exec(await readEnvBlock(page))[1];
      seen.push(token2);
      assert.notEqual(token2, token1);
      assert.ok((await c.textContent()).includes(`${token2.slice(0, 8)}…`), "prefix must change to the new token");
      assert.ok(!(await c.textContent()).includes(`${token1.slice(0, 8)}…`) || token1.slice(0, 8) === token2.slice(0, 8));
      assert.equal(mock.useToken(token1), null, "old token is void right after regeneration");
      assert.equal(mock.useToken(token2), role.owner);

      // 关闭设置再打开：只剩前缀与时间（含最近使用时间），零明文
      await closeSettings(page);
      await assertNoPlaintext(page, seen, `closed ${vp.tag}`);
      await openSettings(s);
      await waitCardState(page, "ready");
      assert.equal(await page.locator("[data-artifact-token-reveal]").count(), 0);
      const reopened = await c.textContent();
      assert.ok(reopened.includes(`${token2.slice(0, 8)}…`) && reopened.includes("最近使用"), reopened);
      await assertNoPlaintext(page, seen, `reopened ${vp.tag}`);
      await assertCardLayout(page, vp, `reopened ${vp.tag}`);

      // pagehide（进入 bfcache 前）清空明文
      await c.locator('[data-action="artifact-token-rotate"]').click();
      await page.locator("#fh-dialog-ok").click();
      await page.locator("[data-artifact-token-reveal]").waitFor();
      seen.push(/RELAY_ARTIFACT_TOKEN=(\S+)/.exec(await readEnvBlock(page))[1]);
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
      await page.locator("[data-artifact-token-reveal]").waitFor({ state: "detached" });
      await assertNoPlaintext(page, seen, `pagehide ${vp.tag}`);

      // 刷新：明文不再出现
      await c.locator('[data-action="artifact-token-rotate"]').click();
      await page.locator("#fh-dialog-ok").click();
      await page.locator("[data-artifact-token-reveal]").waitFor();
      seen.push(/RELAY_ARTIFACT_TOKEN=(\S+)/.exec(await readEnvBlock(page))[1]);
      await page.reload();
      await page.locator(".topbar").waitFor();
      await assertNoPlaintext(page, seen, `reload ${vp.tag}`);
      await openSettings(s);
      await waitCardState(page, "ready");
      assert.equal(await page.locator("[data-artifact-token-reveal]").count(), 0);
      await assertNoPlaintext(page, seen, `reload+reopen ${vp.tag}`);

      assert.ok(rotateCalls(s).every((x) => x.headers["x-requested-with"] === "fetch"), "every rotate must carry X-Requested-With: fetch");
      assert.deepEqual(s.errors, [], `pageerror: ${s.errors.join(" | ")}`);
      assert.deepEqual(appNoise(s), [], `console noise: ${JSON.stringify(appNoise(s))}`);
      await s.context.close();
    });
  }

  // ---- 复审回归（P1-1 ~ P1-4）：修复前全部为红 ----
  await test("[回归 P1-1] 390px 切换账号 / 确认退出：首次 await 之前同步清空明文 DOM，退出请求挂起期间页面零明文", async () => {
    for (const action of ["switch-account", "signout"]) {
      mock.reset();
      const s = await openSession(MOBILE, ROLES.member.cookie);
      const { page } = s;
      let releaseSignOut;
      const signOutGate = new Promise((r) => (releaseSignOut = r));
      await s.context.route("**/api/auth/signOut", async (route) => {
        await signOutGate;
        await route.fulfill({ status: 500, body: "{}" }).catch(() => {});
      });
      await openSettings(s);
      await waitCardState(page, "ready");
      await card(page).locator('[data-action="artifact-token-rotate"]').click();
      await page.locator("[data-artifact-token-reveal]").waitFor();
      const token = /RELAY_ARTIFACT_TOKEN=(\S+)/.exec(await readEnvBlock(page))[1];
      if (action === "signout") {
        await page.locator('.modal-card [data-action="signout"]').click();
        await page.locator('[data-action="confirm-dialog-ok"]').waitFor();
      }
      // 触发后在同一个同步任务里检查 DOM：不能等到任何 await 之后才清空
      const leakedSync = await page.evaluate(
        ({ act, tok }) => {
          const el = act === "signout" ? document.querySelector('[data-action="confirm-dialog-ok"]') : document.querySelector('.modal-card [data-action="switch-account"]');
          el.click();
          return document.documentElement.outerHTML.includes(tok);
        },
        { act: action, tok: token }
      );
      assert.equal(leakedSync, false, `${action}: plaintext must be gone synchronously`);
      await page.waitForTimeout(400);
      await assertNoPlaintext(page, [token], `${action} while signOut is pending`);
      releaseSignOut();
      await page.waitForTimeout(400);
      await assertNoPlaintext(page, [token], `${action} after failed signOut`);
      assert.deepEqual(s.errors, []);
      await s.context.close();
    }
  });

  await test("[回归 P1-2] 390px pagehide 时在途 rotate 的响应作废：不回写明文，返回后只重读前缀等元数据", async () => {
    mock.reset();
    const s = await openSession(MOBILE, ROLES.member.cookie);
    const { page } = s;
    await openSettings(s);
    await waitCardState(page, "ready");
    s.armRotateHold();
    await card(page).locator('[data-action="artifact-token-rotate"]').click();
    await s.rotateArrivedPromise;
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
    s.releaseRotate();
    await page.waitForTimeout(600);
    assert.equal(await page.locator("[data-artifact-token-reveal]").count(), 0, "late rotate response must not reveal plaintext");
    const stored = Object.values(mock.storedRecords());
    assert.equal(stored.length, 1, "server did rotate");
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    await page.waitForFunction((prefix) => (document.querySelector(".artifact-token-card") || {}).textContent?.includes(prefix + "…"), stored[0].prefix);
    assert.equal((await card(page).locator(".badge").textContent()).trim(), "已生成");
    assert.equal(await page.locator("[data-artifact-token-reveal]").count(), 0);
    assert.ok(!/mhk_[0-9a-f]{20,}/.test(await page.evaluate(() => document.documentElement.outerHTML)), "no plaintext anywhere after restore");
    assert.deepEqual(s.errors, []);
    await s.context.close();
  });

  await test("[回归 P1-3] 390px 剪贴板 API 慢失败期间点「隐藏」：备用复制中止，旧明文绝不重新插回 DOM", async () => {
    mock.reset();
    const s = await openSession(MOBILE, ROLES.member.cookie);
    const { page } = s;
    await openSettings(s);
    await waitCardState(page, "ready");
    await card(page).locator('[data-action="artifact-token-rotate"]').click();
    await page.locator("[data-artifact-token-reveal]").waitFor();
    const token = /RELAY_ARTIFACT_TOKEN=(\S+)/.exec(await readEnvBlock(page))[1];
    await page.evaluate((tok) => {
      window.__reinserted = [];
      window.__execCopies = 0;
      navigator.clipboard.writeText = () => new Promise((_, reject) => setTimeout(() => reject(new Error("denied")), 500));
      const origExec = document.execCommand.bind(document);
      document.execCommand = (cmd, ...rest) => {
        if (cmd === "copy") window.__execCopies++;
        return origExec(cmd, ...rest);
      };
      // 插入那一刻同步检查（备用复制的 textarea 会在 finally 中被清空并移除，事后观察不到）
      const origAppend = Node.prototype.appendChild;
      Node.prototype.appendChild = function (n) {
        const text = (n && (n.value || "")) + (n && (n.textContent || ""));
        if (text.includes(tok)) window.__reinserted.push(n.nodeName);
        return origAppend.call(this, n);
      };
    }, token);
    await card(page).locator('[data-action="artifact-token-copy-token"]').click();
    await card(page).locator('[data-action="artifact-token-hide"]').click();
    await page.waitForTimeout(900);
    const probe = await page.evaluate(() => ({ reinserted: window.__reinserted, execCopies: window.__execCopies }));
    assert.deepEqual(probe.reinserted, [], `hidden plaintext was re-inserted into the DOM: ${probe.reinserted.join(",")}`);
    assert.equal(probe.execCopies, 0, "fallback copy must be aborted once the token was hidden");
    await assertNoPlaintext(page, [token], "after hide during slow clipboard failure");
    assert.deepEqual(s.errors, []);
    await s.context.close();
  });

  await test("[回归 P1-4] 390px 生成请求在途时关开设置：按钮保持「正在生成…」禁用、不发第二次 POST；结束后自动刷新元数据", async () => {
    mock.reset();
    const s = await openSession(MOBILE, ROLES.member.cookie);
    const { page } = s;
    await openSettings(s);
    await waitCardState(page, "ready");
    s.armRotateHold();
    await card(page).locator('[data-action="artifact-token-rotate"]').click();
    await s.rotateArrivedPromise;
    await closeSettings(page);
    await openSettings(s);
    await waitCardState(page, "ready");
    const btn = card(page).locator('[data-action="artifact-token-rotate"]');
    assert.equal(await btn.isDisabled(), true, "rotate must stay disabled while the previous rotate is pending");
    assert.ok((await btn.textContent()).includes("正在生成"), await btn.textContent());
    await btn.click({ force: true, timeout: 1500 }).catch(() => {});
    await page.waitForTimeout(300);
    assert.equal(rotateCalls(s).length, 1, "no second POST may be sent");
    await shot(page, "artifact-token-pending-reopen-390.png");
    s.releaseRotate();
    let stored = null;
    for (let i = 0; i < 40 && !stored; i++) {
      stored = Object.values(mock.storedRecords())[0] || null;
      if (!stored) await page.waitForTimeout(50);
    }
    assert.ok(stored, "server must have rotated");
    await page.waitForFunction((prefix) => (document.querySelector(".artifact-token-card") || {}).textContent?.includes(prefix + "…"), stored.prefix);
    assert.equal(await page.locator("[data-artifact-token-reveal]").count(), 0, "plaintext of the dropped response must never show");
    const again = card(page).locator('[data-action="artifact-token-rotate"]');
    assert.equal((await again.textContent()).trim(), "重新生成令牌");
    await again.click();
    await page.locator("#fh-dialog-backdrop").waitFor();
    await page.click("#fh-dialog-cancel");
    assert.equal(rotateCalls(s).length, 1, "confirmation is required now that a token exists");
    assert.deepEqual(s.errors, []);
    await s.context.close();
  });

  await test("390px CSRF：缺 X-Requested-With 的 rotate 被 403 拦截，卡片内显式报错且不出明文；恢复后可重试成功", async () => {
    mock.reset();
    const s = await openSession(MOBILE, ROLES.member.cookie);
    const { page } = s;
    await openSettings(s);
    await waitCardState(page, "ready");
    s.strip = ["x-requested-with", "sec-fetch-site"];
    await card(page).locator('[data-action="artifact-token-rotate"]').click();
    const alert = card(page).locator('.artifact-token-alert.is-error[role="alert"]');
    await alert.waitFor();
    assert.ok((await alert.textContent()).includes("请求被拒绝：请求来源校验失败"), await alert.textContent());
    assert.equal(await page.locator("[data-artifact-token-reveal]").count(), 0);
    assert.deepEqual(mock.storedRecords(), {}, "rejected request must not create a token");
    assert.equal(rotateCalls(s)[0].headers["x-requested-with"], "fetch", "the page itself did send the header (stripped by the simulated proxy)");
    assert.equal(await card(page).locator('[data-action="artifact-token-rotate"]').isEnabled(), true, "retry entry stays available");
    await assertCardLayout(page, MOBILE, "csrf-error 390");
    await shot(page, "artifact-token-csrf-error-390.png");
    s.strip = [];
    await card(page).locator('[data-action="artifact-token-rotate"]').click();
    await page.locator("[data-artifact-token-reveal]").waitFor();
    assert.equal(await alert.count(), 0, "error clears after a successful retry");
    assert.deepEqual(s.errors, []);
    await s.context.close();
  });

  await test("390px 读取失败显式报错 + 重新加载：HTTP 500 / 403 / 401 / 断网都不静默", async () => {
    mock.reset();
    const cases = [
      ["500", () => mock.failNext("my-token", 500), "网页托管服务异常（HTTP 500）"],
      ["403", () => mock.failNext("my-token", 403, { body: { statusCode: 403, error: "forbidden", message: "该账号未开通网页托管" } }), "请求被拒绝：该账号未开通网页托管"],
      ["401", () => mock.failNext("my-token", 401), "登录状态已失效，请刷新页面或重新登录后重试"],
      ["network", (s) => { s.networkFail = true; }, "网络异常，未能读取部署令牌状态"],
    ];
    for (const [tag, arm, expected] of cases) {
      const s = await openSession(MOBILE, ROLES.member.cookie);
      const { page } = s;
      await page.goto(`${base}/`);
      await page.locator(".topbar").waitFor();
      arm(s);
      await openSettings(s);
      await waitCardState(page, "error");
      const text = await card(page).locator('[role="alert"]').textContent();
      assert.ok(text.includes(expected), `${tag}: ${text}`);
      assert.equal(await page.locator('.modal-card [data-action="signout"]').count(), 1, `${tag}: rest of settings unaffected`);
      await assertCardLayout(page, MOBILE, `load-error-${tag}`);
      if (tag === "500") await shot(page, "artifact-token-load-error-390.png");
      s.networkFail = false;
      mock.clearFailures();
      await card(page).locator('[data-action="artifact-token-reload"]').click();
      await waitCardState(page, "ready");
      assert.ok((await card(page).textContent()).includes("尚未生成个人部署令牌"), `${tag}: reload recovers`);
      assert.deepEqual(s.errors, [], `${tag}: ${s.errors.join(" | ")}`);
      assert.equal(await page.locator(".topbar").count(), 1, `${tag}: still signed in`);
      assert.equal(s.authRefresh, 0, `${tag}: an artifact host error must never trigger a global session refresh`);
      await s.context.close();
    }
  });

  await test("1280px 生成失败显式报错：HTTP 500 与断网都保留可重试入口，重试成功后出明文", async () => {
    mock.reset();
    const s = await openSession(DESKTOP, ROLES.admin.cookie);
    const { page } = s;
    await openSettings(s);
    await waitCardState(page, "ready");
    mock.failNext("rotate", 500);
    await card(page).locator('[data-action="artifact-token-rotate"]').click();
    await card(page).locator('.artifact-token-alert.is-error').waitFor();
    assert.ok((await card(page).textContent()).includes("网页托管服务异常（HTTP 500），请稍后重试"));
    s.networkFail = true;
    await card(page).locator('[data-action="artifact-token-rotate"]').click();
    await page.waitForFunction(() => (document.querySelector(".artifact-token-alert.is-error") || {}).textContent?.includes("网络异常，令牌未能生成"));
    await assertCardLayout(page, DESKTOP, "rotate-error 1280");
    await shot(page, "artifact-token-rotate-error-1280.png");
    s.networkFail = false;
    await card(page).locator('[data-action="artifact-token-rotate"]').click();
    await page.locator("[data-artifact-token-reveal]").waitFor();
    assert.deepEqual(s.errors, []);
    await s.context.close();
  });

  await test("390px 服务端未返回 envTemplate：按当前站点拼出标准 2 行 .env；剪贴板 API 失败时回退复制", async () => {
    mock.reset();
    mock.setOmitEnvTemplate(true);
    const s = await openSession(MOBILE, ROLES.member.cookie);
    const { page } = s;
    await openSettings(s);
    await waitCardState(page, "ready");
    await card(page).locator('[data-action="artifact-token-rotate"]').click();
    await page.locator("[data-artifact-token-reveal]").waitFor();
    const env = await readEnvBlock(page);
    const token = /RELAY_ARTIFACT_TOKEN=(\S+)/.exec(env)[1];
    assert.equal(env, `RELAY_ARTIFACT_URL=${base}\nRELAY_ARTIFACT_TOKEN=${token}`);
    await page.evaluate(() => {
      window.__realReadText = navigator.clipboard.readText.bind(navigator.clipboard);
      navigator.clipboard.writeText = () => Promise.reject(new Error("denied"));
    });
    await card(page).locator('[data-action="artifact-token-copy-token"]').click();
    await page.waitForFunction(() => document.querySelector('[data-action="artifact-token-copy-token"]').textContent.includes("已复制"));
    assert.equal((await page.evaluate(() => window.__realReadText())).trim(), token, "execCommand fallback must still copy");
    assert.equal(await page.locator("textarea[aria-hidden='true']").count(), 0, "fallback textarea must be removed");
    // 两种复制路径都失败时，在卡片内明确提示手动复制
    await page.evaluate(() => {
      document.execCommand = () => false;
    });
    await card(page).locator('[data-action="artifact-token-copy-env"]').click();
    await card(page).locator('.artifact-token-alert.is-error').waitFor();
    assert.ok((await card(page).textContent()).includes("复制失败，请长按或拖选上方内容手动复制"));
    await card(page).locator('[data-action="artifact-token-hide"]').click();
    await assertNoPlaintext(page, [token], "fallback hide");
    assert.deepEqual(s.errors, []);
    await s.context.close();
    mock.setOmitEnvTemplate(false);
  });

  for (const status of [404, 501, 502, 503]) {
    await test(`390px 上游 ${status}（托管未部署 / 暂不可用）：卡片干净隐藏，设置页其余功能正常，零应用报错`, async () => {
      mock.reset();
      if (status === 404) mock.setMode("disabled");
      else mock.failNext("my-token", status, { times: 5 });
      const s = await openSession(MOBILE, ROLES.member.cookie);
      const { page } = s;
      await openSettings(s);
      for (let i = 0; i < 60 && s.calls.length < 1; i++) await page.waitForTimeout(50);
      await page.waitForTimeout(400);
      assert.equal(s.calls.length, 1, "exactly one probe");
      assert.equal(await card(page).count(), 0, "card must not render");
      assert.equal(await page.locator(".modal-card .notif-settings-card").count(), 1, "notifications card still rendered");
      await page.click('[data-action="toggle-notif-details"]');
      assert.equal(await page.locator('.modal-card [data-action="signout"]').count(), 1);
      assert.deepEqual(s.errors, [], s.errors.join(" | "));
      assert.deepEqual(appNoise(s), [], JSON.stringify(appNoise(s)));
      if (status === 404) await pageShot(page, "artifact-token-hidden-404-390.png");
      await s.context.close();
      mock.reset();
    });
  }

  ctxOff = await startFixtureServer({ env: { ENABLE_ARTIFACT_HOST: "false" } });
  for (const vp of [MOBILE, DESKTOP]) {
    await test(`${vp.tag}px ENABLE_ARTIFACT_HOST=false：设置页不渲染卡片、零请求、控制台零相关输出`, async () => {
      const s = await openSession(vp, ctxOff.familyCookie, { fixture: ctxOff, host: ctxOff.mockArtifactHost });
      const { page } = s;
      await openSettings(s, ctxOff);
      await page.waitForTimeout(600);
      assert.equal(await card(page).count(), 0);
      assert.equal(s.calls.length, 0, `no route hits expected, got ${JSON.stringify(s.calls.map((x) => x.path))}`);
      assert.deepEqual(s.requests, [], "no network request to /api/artifact-host at all");
      const related = s.console.filter((m) => /artifact/i.test(`${m.text} ${m.url}`));
      assert.deepEqual(related, [], JSON.stringify(related));
      assert.deepEqual(s.errors, []);
      assert.deepEqual(appNoise(s), [], JSON.stringify(appNoise(s)));
      const g = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.ok(g <= 0);
      await page.locator('[data-action="close-settings"]').click();
      await openSettings(s, ctxOff);
      await page.waitForTimeout(300);
      assert.equal(s.requests.length, 0, "reopening must not probe either");
      if (vp === MOBILE) await pageShot(page, "artifact-token-disabled-390.png");
      await s.context.close();
    });
  }

  console.log(`=== Artifact token settings UI: ${passed} passed ===`);
} finally {
  if (browser) await browser.close();
  await ctx.stop();
  if (ctxOff) await ctxOff.stop();
}
