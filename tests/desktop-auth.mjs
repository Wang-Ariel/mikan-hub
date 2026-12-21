/**
 * Gate 3: 桌面客户端「浏览器一键登录」（PKCE S256 配对）契约与安全测试（真实 Express 服务、隔离 SQLite 夹具）。
 * start → /desktop-auth 确认页（未登录先登录再回来）→ approve / deny（严格同源 + 一次性表单令牌）→ poll 校验 verifier、
 * 一次性消费并通过标准 Set-Cookie 下发 Orange Hub 会话；覆盖防重放、并发消费、过期、拒绝、跨站与限流等负向用例。
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { startFixtureServer } from "./fixture-server.mjs";

console.log("=== Gate 3: Desktop browser sign-in (PKCE pairing) tests ===");

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  [PASS] ${name}`);
}

const ctx = await startFixtureServer();
const base = ctx.baseUrl;
const b64url = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const newVerifier = () => b64url(crypto.randomBytes(48)); // 64 chars
const challengeOf = (v) => b64url(crypto.createHash("sha256").update(v, "ascii").digest());

function openDb() {
  const db = new DatabaseSync(ctx.hubDbPath);
  db.exec("PRAGMA busy_timeout = 5000;");
  return db;
}

async function start(body, headers = {}) {
  const res = await fetch(`${base}/api/desktop/auth/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { res, body: await res.json().catch(() => ({})) };
}

async function newPair(deviceName = "书房电脑", extraHeaders = {}) {
  const verifier = newVerifier();
  const r = await start({ deviceName, platform: "windows", codeChallenge: challengeOf(verifier) }, extraHeaders);
  assert.equal(r.res.status, 201, JSON.stringify(r.body));
  return { verifier, ...r.body };
}

async function poll(pairId, codeVerifier) {
  const res = await fetch(`${base}/api/desktop/auth/poll`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pairId, codeVerifier }),
  });
  return { res, body: await res.json().catch(() => ({})) };
}

async function page(pairId, cookie) {
  const res = await fetch(`${base}/desktop-auth?pair=${encodeURIComponent(pairId)}`, { headers: cookie ? { Cookie: cookie } : {}, redirect: "manual" });
  return { res, html: await res.text() };
}

function csrfOf(html) {
  const m = html.match(/name="csrf" value="([^"]+)"/);
  return m ? m[1] : "";
}

async function decide(kind, pairId, csrf, { cookie = ctx.ownerCookie, origin = base, fetchSite = "same-origin" } = {}) {
  const headers = { "Content-Type": "application/x-www-form-urlencoded" };
  if (cookie) headers.Cookie = cookie;
  if (origin) headers.Origin = origin;
  if (fetchSite) headers["Sec-Fetch-Site"] = fetchSite;
  const res = await fetch(`${base}/api/desktop/auth/${kind}`, {
    method: "POST",
    headers,
    body: new URLSearchParams({ pair: pairId, csrf }).toString(),
    redirect: "manual",
  });
  return { res, html: await res.text() };
}

function setCookies(res) {
  return typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [res.headers.get("set-cookie") || ""];
}

try {
  await test("start：只接受 S256 的 43 位 base64url challenge；返回 5 分钟一次性 pairId 与确认页地址；跨站拒绝；全程 no-store", async () => {
    for (const bad of [
      {},
      { codeChallenge: "short" },
      { codeChallenge: challengeOf(newVerifier()) + "=" },
      { codeChallenge: challengeOf(newVerifier()), codeChallengeMethod: "plain" },
      { codeChallenge: 42 },
    ]) {
      const r = await start({ deviceName: "x", platform: "windows", ...bad });
      assert.equal(r.res.status, 400, JSON.stringify(bad));
      assert.match(r.res.headers.get("cache-control") || "", /no-store/);
    }
    const csrf = await start({ codeChallenge: challengeOf(newVerifier()) }, { Origin: "https://evil.example" });
    assert.equal(csrf.res.status, 403);
    const before = Date.now();
    const p = await newPair("  书房 电脑\u0007  ");
    assert.match(p.pairId, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(p.authorizeUrl, `/desktop-auth?pair=${p.pairId}`);
    assert.ok(p.expiresAt >= before + 5 * 60 * 1000 - 50 && p.expiresAt <= Date.now() + 5 * 60 * 1000 + 50, "5 分钟过期");
    assert.ok(Number(p.pollIntervalMs) >= 1000);
    const db = openDb();
    const row = db.prepare("SELECT device_name, platform, status, code_challenge FROM desktop_auth_pairs WHERE pair_id = ?").get(p.pairId);
    db.close();
    assert.equal(row.device_name, "书房 电脑", "设备名清洗控制字符与多余空白");
    assert.equal(row.status, "pending");
    assert.equal(row.code_challenge, challengeOf(p.verifier));
    const unknownPlat = await start({ codeChallenge: challengeOf(newVerifier()), platform: "toaster" });
    assert.equal(unknownPlat.res.status, 201, "未知平台按 other 处理");
  });

  await test("poll：未确认返回 pending；verifier 格式错误 / 不匹配一律 400 且不透露状态、不消费；未知 pairId 视为 expired", async () => {
    const p = await newPair();
    const pend = await poll(p.pairId, p.verifier);
    assert.equal(pend.res.status, 200);
    assert.deepEqual(pend.body, { status: "pending" });
    assert.ok(!setCookies(pend.res).some((c) => /access_token=/.test(c)), "未确认绝不下发会话");
    const wrong = await poll(p.pairId, newVerifier());
    assert.equal(wrong.res.status, 400);
    assert.equal(wrong.body.error, "invalid_code_verifier");
    assert.ok(!("status" in wrong.body), "verifier 错误时不透露配对状态");
    for (const v of ["", "short", "含中文".repeat(20), "a".repeat(129)]) assert.equal((await poll(p.pairId, v)).res.status, 400, `verifier ${v.slice(0, 8)}`);
    for (const id of ["", "../../etc", "a".repeat(42)]) assert.equal((await poll(id, p.verifier)).res.status, 400);
    assert.deepEqual((await poll(b64url(crypto.randomBytes(32)), p.verifier)).body, { status: "expired" });
  });

  let approvedSessionCookie = "";
  await test("确认页：已登录只显示「允许『设备名』登录 Orange Hub？」与两个按钮（设备名转义）；防嵌套 / CSP / no-store；无效配对 410", async () => {
    const p = await newPair('<img src=x onerror=alert(1)>"&PC');
    const { res, html } = await page(p.pairId, ctx.ownerCookie);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("cache-control") || "", /no-store/);
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.match(res.headers.get("content-security-policy") || "", /frame-ancestors 'none'/);
    assert.match(res.headers.get("content-security-policy") || "", /form-action 'self'/);
    assert.ok(!html.includes("<img src=x"), "设备名必须转义");
    assert.ok(html.includes("允许「&lt;img src=x onerror=alert(1)&gt;&quot;&amp;PC」登录 Orange Hub？"));
    assert.equal((html.match(/<button /g) || []).length, 2, "只有两个按钮");
    assert.ok(html.includes(">允许登录</button>") && html.includes(">取消</button>"));
    assert.ok(html.includes('action="/api/desktop/auth/approve"') && html.includes('action="/api/desktop/auth/deny"'));
    assert.ok(!/<script/i.test(html), "确认页不需要任何脚本");
    assert.match(csrfOf(html), /^[A-Za-z0-9_-]{43}$/);
    for (const bad of ["", "nope", b64url(crypto.randomBytes(32))]) {
      const r = await page(bad, ctx.ownerCookie);
      assert.equal(r.res.status, 410);
      assert.ok(r.html.includes("登录请求已失效"));
    }
  });

  await test("确认页提示异地请求：发起与确认来自不同网络时额外提醒「不是本人发起请点取消」，同一网络不提示", async () => {
    const p = await newPair("异地电脑", { "X-Forwarded-For": "203.0.113.9" });
    const other = await fetch(`${base}/desktop-auth?pair=${encodeURIComponent(p.pairId)}`, { headers: { Cookie: ctx.ownerCookie, "X-Forwarded-For": "198.51.100.7" } });
    assert.ok((await other.text()).includes("该登录请求来自与当前浏览器不同的网络"));
    const same = await fetch(`${base}/desktop-auth?pair=${encodeURIComponent(p.pairId)}`, { headers: { Cookie: ctx.ownerCookie, "X-Forwarded-For": "203.0.113.9" } });
    assert.ok(!(await same.text()).includes("不同的网络"));
  });

  await test("未登录打开确认页：只给出「去登录」入口、浏览页面本身不留任何回跳记号；经 /desktop-auth/login 发起的登录（flow nonce 匹配）完成后才带回确认页", async () => {
    const p = await newPair("客厅电脑");
    const anon = await page(p.pairId);
    assert.equal(anon.res.status, 200);
    assert.ok(anon.html.includes("请先登录 Orange Hub"));
    assert.ok(!anon.html.includes('name="csrf"'), "未登录不渲染确认表单");
    assert.ok(!setCookies(anon.res).some((c) => c.startsWith("family_desktop_pair=")), "仅浏览确认页不得写回跳记号（否则会劫持其他标签页的登录）");
    const links = [...anon.html.matchAll(/href="(\/desktop-auth\/login\?[^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, "&"));
    assert.ok(links.length >= 1, "提供经桌面配对发起的登录入口");
    // 点「去登录」：记下 pairId.nonce，并以同一 nonce 作为标准登录 flow 发起登录
    const start = await fetch(`${base}${links[0]}`, { redirect: "manual" });
    assert.equal(start.status, 302);
    const loc = new URL(start.headers.get("location"), base);
    assert.equal(loc.pathname, "/api/family/auth/start");
    const nonce = loc.searchParams.get("flow");
    assert.match(nonce || "", /^[A-Za-z0-9_-]{43}$/);
    const sc = setCookies(start).find((c) => c.startsWith("family_desktop_pair="));
    assert.ok(sc && /HttpOnly/i.test(sc) && /SameSite=Lax/i.test(sc) && /Max-Age=\d+/i.test(sc), sc);
    const pairCookie = sc.split(";")[0];
    assert.equal(decodeURIComponent(pairCookie.split("=")[1]), `${p.pairId}.${nonce}`);
    const flowStart = await fetch(`${base}${loc.pathname}${loc.search}`, { redirect: "manual" });
    const flowCookie = setCookies(flowStart).find((c) => c.startsWith("family_auth_flow="));
    assert.ok(flowCookie && flowCookie.split(";")[0] === `family_auth_flow=${nonce}`, "标准登录 flow 记号与 nonce 一致");
    await flowStart.arrayBuffer();
    const home = await fetch(`${base}/`, { headers: { Cookie: `${ctx.ownerCookie}; ${pairCookie}; family_auth_flow=${nonce}` }, redirect: "manual" });
    assert.equal(home.status, 302);
    assert.equal(home.headers.get("location"), `/desktop-auth?pair=${encodeURIComponent(p.pairId)}`);
    assert.ok(setCookies(home).some((c) => /^family_desktop_pair=;/.test(c)), "跳回后立即清除配对记号");
    assert.ok(setCookies(home).some((c) => /^family_auth_flow=;/.test(c)), "跳回后清除已用掉的 flow 记号");
    // 未登录访问 "/" 不跳转；失效 / 伪造配对不跳转
    const anonHome = await fetch(`${base}/`, { headers: { Cookie: `${pairCookie}; family_auth_flow=${nonce}` }, redirect: "manual" });
    assert.equal(anonHome.status, 200);
    await anonHome.text();
    for (const fake of [`family_desktop_pair=${b64url(crypto.randomBytes(32))}.${nonce}`, "family_desktop_pair=..%2F..%2Fevil"]) {
      const r = await fetch(`${base}/`, { headers: { Cookie: `${ctx.ownerCookie}; ${fake}; family_auth_flow=${nonce}` }, redirect: "manual" });
      assert.equal(r.status, 200, fake);
      await r.text();
    }
    // 无效配对不能发起登录
    assert.equal((await fetch(`${base}/desktop-auth/login?pair=${b64url(crypto.randomBytes(32))}&provider=google`, { redirect: "manual" })).status, 410);
  });

  await test("P1-5 存在未确认的桌面配对时，普通登录（无 flow 或其他标签页的 authFlowId）仍回到正常首页与原 authFlowId 目标，不被劫持到 /desktop-auth", async () => {
    const p = await newPair("别人的电脑");
    const otherFlow = b64url(crypto.randomBytes(24));
    const pendingNonce = b64url(crypto.randomBytes(32));
    for (const pairValue of [p.pairId, `${p.pairId}.${pendingNonce}`]) {
      const pairCookie = `family_desktop_pair=${encodeURIComponent(pairValue)}`;
      // 另一标签页带 authFlowId 的普通登录完成：回到首页并把 authFlowId 交还给页面
      const withFlow = await fetch(`${base}/`, { headers: { Cookie: `${ctx.ownerCookie}; ${pairCookie}; family_auth_flow=${otherFlow}` }, redirect: "manual" });
      assert.equal(withFlow.status, 200, `${pairValue}: 不得劫持带其他 authFlowId 的登录`);
      const html = await withFlow.text();
      assert.ok(html.includes(`"authFlowId":"${otherFlow}"`), "原 authFlowId 目标必须交还给首页");
      // 不带 flow 的普通登录：同样留在首页
      const plain = await fetch(`${base}/`, { headers: { Cookie: `${ctx.ownerCookie}; ${pairCookie}` }, redirect: "manual" });
      assert.equal(plain.status, 200, `${pairValue}: 不得劫持普通登录`);
      await plain.text();
    }
    // 该配对仍待确认，用户从桌面端重新打开确认页仍可继续
    assert.equal((await page(p.pairId, ctx.ownerCookie)).res.status, 200);
  });

  await test("允许登录：必须已登录、Origin 同源且存在、Sec-Fetch-Site 同源、表单令牌正确；成功后 poll 一次性下发 HttpOnly 会话并可调用 API", async () => {
    const p = await newPair("书房电脑");
    const csrf = csrfOf((await page(p.pairId, ctx.ownerCookie)).html);
    assert.equal((await decide("approve", p.pairId, csrf, { cookie: "" })).res.status, 401, "未登录");
    assert.equal((await decide("approve", p.pairId, csrf, { origin: "" })).res.status, 403, "缺 Origin");
    assert.equal((await decide("approve", p.pairId, csrf, { origin: "https://evil.example" })).res.status, 403, "跨站 Origin");
    assert.equal((await decide("approve", p.pairId, csrf, { fetchSite: "cross-site" })).res.status, 403, "Sec-Fetch-Site 跨站");
    assert.equal((await decide("approve", p.pairId, b64url(crypto.randomBytes(32)))).res.status, 403, "表单令牌错误");
    assert.equal((await decide("approve", p.pairId, "")).res.status, 403);
    assert.deepEqual((await poll(p.pairId, p.verifier)).body, { status: "pending" }, "负向尝试不改变状态");
    const ok = await decide("approve", p.pairId, csrf);
    assert.equal(ok.res.status, 200);
    assert.ok(ok.html.includes("已允许登录"));
    assert.equal((await decide("approve", p.pairId, csrf)).res.status, 410, "不能重复确认");
    assert.equal((await decide("deny", p.pairId, csrf)).res.status, 410, "已允许后不能再改为拒绝");
    assert.equal((await poll(p.pairId, newVerifier())).res.status, 400, "已允许也必须用正确 verifier");

    const got = await poll(p.pairId, p.verifier);
    assert.equal(got.res.status, 200);
    assert.equal(got.body.status, "approved");
    assert.equal(got.body.user.id, ctx.owner.id);
    assert.ok(got.body.user.name);
    assert.equal(got.body.user.email, ctx.owner.email);
    assert.match(got.res.headers.get("cache-control") || "", /no-store/);
    const sc = setCookies(got.res).find((c) => c.startsWith("access_token="));
    assert.ok(sc && /HttpOnly/i.test(sc) && /Path=\//i.test(sc) && /SameSite=Lax/i.test(sc) && /Max-Age=2592000/i.test(sc), sc);
    approvedSessionCookie = sc.split(";")[0];
    const payload = JSON.parse(Buffer.from(approvedSessionCookie.split(".")[1], "base64url").toString("utf8"));
    assert.equal(payload.sub, ctx.owner.id);
    assert.equal(payload.desktopApp, true);
    // 下发的就是标准 Orange Hub 会话：可直接调用瞬传与家庭 API
    const devs = await fetch(`${base}/api/drop/devices`, { headers: { Cookie: approvedSessionCookie } });
    assert.equal(devs.status, 200);
    assert.equal((await devs.json()).me.id, ctx.owner.id);
    const me = await fetch(`${base}/api/family/me`, { headers: { Cookie: approvedSessionCookie } });
    assert.equal(me.status, 200);
    await me.text();
    // 防重放：再次 poll 不再下发会话
    const replay = await poll(p.pairId, p.verifier);
    assert.deepEqual(replay.body, { status: "expired" });
    assert.ok(!setCookies(replay.res).some((c) => /access_token=/.test(c)));
  });

  await test("会话归属确认人：家人在自己浏览器确认，则桌面端登录为该家人；并发轮询只有一个能拿到会话", async () => {
    const p = await newPair("家人的电脑");
    const csrf = csrfOf((await page(p.pairId, ctx.familyCookie)).html);
    assert.equal((await decide("approve", p.pairId, csrf, { cookie: ctx.familyCookie })).res.status, 200);
    const results = await Promise.all(Array.from({ length: 6 }, () => poll(p.pairId, p.verifier)));
    const winners = results.filter((r) => r.body.status === "approved");
    assert.equal(winners.length, 1, "一次性消费：并发只有一个成功");
    assert.equal(winners[0].body.user.id, ctx.familyUser.id);
    for (const r of results.filter((x) => x !== winners[0])) {
      assert.equal(r.body.status, "expired");
      assert.ok(!setCookies(r.res).some((c) => /access_token=/.test(c)));
    }
  });

  await test("取消登录：poll 返回 denied 且不下发会话；拒绝后不能再允许", async () => {
    const p = await newPair("陌生电脑");
    const csrf = csrfOf((await page(p.pairId, ctx.ownerCookie)).html);
    assert.equal((await decide("deny", p.pairId, csrf, { origin: "https://evil.example" })).res.status, 403, "取消同样校验同源");
    const d = await decide("deny", p.pairId, csrf);
    assert.equal(d.res.status, 200);
    assert.ok(d.html.includes("已取消登录"));
    const r = await poll(p.pairId, p.verifier);
    assert.deepEqual(r.body, { status: "denied" });
    assert.ok(!setCookies(r.res).some((c) => /access_token=/.test(c)));
    assert.equal((await decide("approve", p.pairId, csrf)).res.status, 410);
    assert.equal((await page(p.pairId, ctx.ownerCookie)).res.status, 410);
  });

  await test("过期：超过 5 分钟后确认页 410、不能允许、poll 返回 expired；过期配对随后被清理", async () => {
    const p = await newPair("过期电脑");
    const csrf = csrfOf((await page(p.pairId, ctx.ownerCookie)).html);
    let db = openDb();
    db.prepare("UPDATE desktop_auth_pairs SET expires_at = ? WHERE pair_id = ?").run(Date.now() - 1, p.pairId);
    db.close();
    assert.equal((await page(p.pairId, ctx.ownerCookie)).res.status, 410);
    assert.equal((await decide("approve", p.pairId, csrf)).res.status, 410);
    assert.deepEqual((await poll(p.pairId, p.verifier)).body, { status: "expired" });
    // 已允许但在下发前过期，同样不能换取会话
    const q = await newPair("允许后过期");
    const csrf2 = csrfOf((await page(q.pairId, ctx.ownerCookie)).html);
    assert.equal((await decide("approve", q.pairId, csrf2)).res.status, 200);
    db = openDb();
    db.prepare("UPDATE desktop_auth_pairs SET expires_at = ? WHERE pair_id IN (?, ?)").run(Date.now() - 60 * 60 * 1000, p.pairId, q.pairId);
    db.close();
    const late = await poll(q.pairId, q.verifier);
    assert.deepEqual(late.body, { status: "expired" });
    assert.ok(!setCookies(late.res).some((c) => /access_token=/.test(c)));
    await newPair("触发清理");
    db = openDb();
    const left = db.prepare("SELECT COUNT(*) AS n FROM desktop_auth_pairs WHERE pair_id IN (?, ?)").get(p.pairId, q.pairId);
    db.close();
    assert.equal(Number(left.n), 0, "过期较久的配对被清理");
  });

  await test("限流：同一来源最多 20 个待确认请求，超出 429", async () => {
    const db = openDb();
    db.prepare("DELETE FROM desktop_auth_pairs").run();
    db.close();
    for (let i = 0; i < 20; i++) await newPair(`批量 ${i}`);
    const over = await start({ deviceName: "第 21 个", platform: "windows", codeChallenge: challengeOf(newVerifier()) });
    assert.equal(over.res.status, 429);
    assert.equal(over.body.error, "too_many_pending");
  });

  console.log(`=== Desktop browser sign-in tests: ${passed} passed ===`);
} finally {
  await ctx.stop();
}
