// Gate 3：Pingvin OAuth 登录稳定性回归（纯 Node，无 Docker、无外部依赖）。
// 1. apply.py 在隔离的上游片段上打补丁后，真实执行补丁后的 OAuthController.auth / OAuthGuard / OAuthExceptionFilter：
//    state Cookie 属性完整（path / httpOnly / secure / sameSite=lax / 10 分钟）+ Cache-Control: no-store；
//    并发两次发起登录后第一次的 state 回调仍通过；消费后重放被拒；不匹配 / 篡改 / 过期 state 一律 403；
//    未消费 state 数量有上限；state 失效（且无 IdP error）302 回 Orange Hub 首页 /?auth_error=oauth_state。
// 2. avatars.js afterLogin 登录后不再自动二次跳转微软 OAuth 拉头像，手动 /api/avatars/connect/msa 仍可用。
// 3. Caddyfile /api/oauth/* 与 /api/auth/* 一样强制 no-store。
// 4. app.js 登录按钮防双击锁、pageshow 解锁、?auth_error=oauth_state 提示的接线契约（行为另由 Gate 4 oauth-login-ui.mjs 实测）。
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);
const BACKEND = "/opt/app/backend/dist/src";
const APP_URL = "https://hub.example.test";
const MAX_PENDING = 5;
const TTL_MS = 10 * 60 * 1000;

console.log("=== Gate 3: Pingvin OAuth state hardening, avatar hop removal & /api/oauth no-store ===");
let passed = 0;
const failures = [];
// Every case runs and reports on its own, so a regression shows exactly which guarantee broke.
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failures.push(name);
    console.log(`  [FAIL] ${name}\n         ${String((err && err.message) || err).split("\n")[0]}`);
  }
}

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");

// ---- Upstream-shaped fixtures (only the anchored lines of Pingvin Share 1.13.0, made executable) ----
const CONTROLLER_FIXTURE = [
  '"use strict";',
  "const nanoid_1 = { nanoid: (n) => require(\"crypto\").randomBytes(24).toString(\"base64url\").slice(0, n) };",
  "class OAuthController {",
  "    constructor(config, providers) {",
  "        this.config = config;",
  "        this.providers = providers;",
  "    }",
  "    async auth(provider, response) {",
  "        const state = (0, nanoid_1.nanoid)(16);",
  "        const url = await this.providers[provider].getAuthEndpoint(state);",
  '        response.cookie(`oauth_${provider}_state`, state, { sameSite: "lax" });',
  "        response.redirect(url);",
  "    }",
  "    async signedIn(response, token) {",
  "                this.authService.addTokensToResponse(response, token.refreshToken, token.accessToken);",
  '                response.redirect(this.config.get("general.appUrl"));',
  "    }",
  "}",
  "exports.OAuthController = OAuthController;",
].join("\n") + "\n";

const GUARD_FIXTURE = [
  '"use strict";',
  "class OAuthGuard {",
  "    canActivate(context) {",
  "        const request = context.switchToHttp().getRequest();",
  "        const provider = request.params.provider;",
  "        return request.query.state === request.cookies[`oauth_${provider}_state`];",
  "    }",
  "}",
  "exports.OAuthGuard = OAuthGuard;",
].join("\n") + "\n";

const FILTER_FIXTURE = [
  '"use strict";',
  "class OAuthExceptionFilter {",
  "    constructor(config) {",
  "        this.config = config;",
  '        this.errorKeys = { access_denied: "access_denied", expired_token: "expired_token" };',
  "    }",
  "    catch(exception, host) {",
  "        const ctx = host.switchToHttp();",
  "        const response = ctx.getResponse();",
  "        const request = ctx.getRequest();",
  '        const key = this.errorKeys[request.query.error] || "default";',
  '        const url = new URL(`${this.config.get("general.appUrl")}/error`);',
  '        url.searchParams.set("redirect", "/account");',
  '        url.searchParams.set("error", key);',
  "        response.redirect(url.toString());",
  "    }",
  "}",
  "exports.OAuthExceptionFilter = OAuthExceptionFilter;",
].join("\n") + "\n";

const CONTROLLER_REL = `${BACKEND}/oauth/oauth.controller.js`;
const GUARD_REL = `${BACKEND}/oauth/guard/oauth.guard.js`;
const FILTER_REL = `${BACKEND}/oauth/filter/oauthException.filter.js`;

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "oh-oauth-state-"));
// Pingvin's backend is CommonJS; never inherit a "type": "module" from an ancestor package.json.
fs.writeFileSync(path.join(tmpRoot, "package.json"), '{ "type": "commonjs" }\n');
const tmpIn = path.join(tmpRoot, "in");
const tmpOut = path.join(tmpRoot, "out");
const under = (root, rel) => path.join(root, ...rel.replace(/^\//, "").split("/"));
function writeFixture(rel, content) {
  fs.mkdirSync(path.dirname(under(tmpIn, rel)), { recursive: true });
  fs.writeFileSync(under(tmpIn, rel), content, "utf8");
}

// ---- Minimal Express response + browser cookie jar ----
function makeConfig(secureCookies) {
  const values = { "general.appUrl": APP_URL, "general.secureCookies": secureCookies };
  return { get: (key) => values[key] };
}
function makeRes(req) {
  const res = {
    req,
    headers: {},
    ops: [],
    location: null,
    set(k, v) { res.headers[k] = v; return res; },
    cookie(name, value, opts) { res.ops.push({ kind: "set", name, value, opts: { ...opts } }); return res; },
    clearCookie(name, opts) { res.ops.push({ kind: "clear", name, opts: { ...opts } }); return res; },
    redirect(url) { res.location = url; },
  };
  return res;
}
function applyToJar(jar, res) {
  for (const op of res.ops) {
    if (op.kind === "set") jar.set(op.name, op.value);
    else jar.delete(op.name);
  }
}
const cookiesOf = (jar) => Object.fromEntries(jar);
const stateCookies = (jar, provider = "microsoft") =>
  [...jar.keys()].filter((k) => k.startsWith(`oauth_${provider}_state_`));

try {
  writeFixture(CONTROLLER_REL, CONTROLLER_FIXTURE);
  writeFixture(GUARD_REL, GUARD_FIXTURE);
  writeFixture(FILTER_REL, FILTER_FIXTURE);
  const py = process.platform === "win32" ? "python" : "python3";
  let setupError = null;
  try {
  execFileSync(
    py,
    [
      "-B",
      path.join(ROOT, "patches/pingvin/apply.py"),
      "--input-dir", tmpIn,
      "--output-dir", tmpOut,
      "--copy-extras",
      "--only", [CONTROLLER_REL, GUARD_REL, FILTER_REL, `${BACKEND}/oauthState.js`].join(","),
    ],
    { stdio: "pipe", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", MSYS_NO_PATHCONV: "1" } }
  );
  } catch (err) {
    setupError = err;
  }
  let loaded = null;
  function mods() {
    if (setupError) throw setupError;
    if (!loaded) {
      loaded = {
        patchedController: fs.readFileSync(under(tmpOut, CONTROLLER_REL), "utf8"),
        patchedGuard: fs.readFileSync(under(tmpOut, GUARD_REL), "utf8"),
        patchedFilter: fs.readFileSync(under(tmpOut, FILTER_REL), "utf8"),
        OAuthController: require(under(tmpOut, CONTROLLER_REL)).OAuthController,
        OAuthGuard: require(under(tmpOut, GUARD_REL)).OAuthGuard,
        OAuthExceptionFilter: require(under(tmpOut, FILTER_REL)).OAuthExceptionFilter,
        oauthState: require(under(tmpOut, `${BACKEND}/oauthState.js`)),
      };
    }
    return loaded;
  }

  const issued = [];
  const providers = {
    microsoft: { getAuthEndpoint: async (state) => { issued.push(state); return `https://login.example.test/authorize?state=${state}`; } },
  };
  const controllerFor = (secure) => new (mods().OAuthController)(makeConfig(secure), providers);
  const guard = { canActivate: (context) => new (mods().OAuthGuard)().canActivate(context) };
  const filter = { catch: (exception, h) => new (mods().OAuthExceptionFilter)(makeConfig(true)).catch(exception, h) };
  const host = (req, res) => ({ switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }) });

  async function startLogin(jar, secure = true, controller = controllerFor(secure)) {
    const req = { cookies: cookiesOf(jar), headers: {} };
    const res = makeRes(req);
    await controller.auth("microsoft", res);
    return { req, res, state: issued[issued.length - 1] };
  }
  // IdP callback: OAuthGuard, and on rejection Nest's ForbiddenException -> OAuthExceptionFilter.
  function callback(jar, query) {
    const req = { params: { provider: "microsoft" }, query, cookies: cookiesOf(jar), headers: { "x-forwarded-proto": "https" } };
    const res = makeRes(req);
    const ok = guard.canActivate(host(req, res));
    applyToJar(jar, res);
    if (!ok) filter.catch({ getStatus: () => 403, message: "Forbidden resource" }, host(req, res));
    return { ok, res };
  }

  await test("apply.py patches controller / guard / filter on upstream anchors and ships oauthState.js", async () => {
    const { patchedController, patchedGuard, patchedFilter, oauthState } = mods();
    assert.ok(!patchedController.includes('response.cookie(`oauth_${provider}_state`, state, { sameSite: "lax" })'), "upstream single-slot cookie must be gone");
    assert.ok(patchedController.includes('require("../oauthState").issue(response, provider, state, Boolean(this.config.get("general.secureCookies")))'));
    assert.ok(patchedGuard.includes('require("../../oauthState").verifyAndConsume(request, context.switchToHttp().getResponse(), provider)'));
    assert.ok(!patchedGuard.includes("request.query.state === request.cookies"), "guard must not keep the single-slot comparison");
    assert.ok(patchedFilter.includes('require("../../oauthState").stateFailureRedirect(exception, request, this.config.get("general.appUrl"))'));
    assert.equal(oauthState.MAX_PENDING, MAX_PENDING);
    assert.equal(oauthState.STATE_TTL_MS, TTL_MS);
    const applyPy = read("patches/pingvin/apply.py");
    assert.match(applyPy, /"\{BACKEND\}\/oauth\/guard\/oauth\.guard\.js": "78d229d39df95f767cf9fc130054a3d427199e0ffe9222da227182bff435dc13"/, "oauth.guard.js upstream SHA-256 must be pinned");
    assert.match(applyPy, /"\{BACKEND\}\/oauth\/filter\/oauthException\.filter\.js": "dba2234722a214749f2cfe3fcf08ad9d8ccb50465d200a6e27ccc720e08eb3d7"/, "oauthException.filter.js upstream SHA-256 must be pinned");
    assert.ok(applyPy.includes('("oauthState.js", f"{BACKEND}/oauthState.js")'), "oauthState.js must be an extra file");
    assert.ok(read("patches/pingvin/Dockerfile.pingvin").includes("COPY oauthState.js /tmp/pingvin-patch/oauthState.js"), "Dockerfile.pingvin must copy oauthState.js");
    // Idempotency guard: re-applying on an already patched tree fails loudly instead of double-patching.
    assert.throws(
      () => execFileSync(py, ["-B", path.join(ROOT, "patches/pingvin/apply.py"), "--input-dir", tmpOut, "--output-dir", path.join(tmpRoot, "again"), "--only", GUARD_REL], { stdio: "pipe", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", MSYS_NO_PATHCONV: "1" } }),
      /anchor matched 0x/
    );
  });

  await test("auth sets a hardened per-state cookie (path=/, httpOnly, secure from general.secureCookies, lax, 10 min) with Cache-Control: no-store", async () => {
    for (const secure of [true, false]) {
      const jar = new Map();
      const { res, state } = await startLogin(jar, secure);
      assert.equal(res.headers["Cache-Control"], "no-store");
      assert.equal(res.location, `https://login.example.test/authorize?state=${state}`);
      const sets = res.ops.filter((o) => o.kind === "set");
      assert.equal(sets.length, 1);
      assert.equal(sets[0].name, `oauth_microsoft_state_${state}`);
      assert.match(sets[0].value, new RegExp(`^${state}\\.[0-9a-z]+\\.[0-9a-z]+$`), "value = <state>.<issuedAt36>.<seq36>");
      assert.deepEqual(sets[0].opts, { path: "/", httpOnly: true, secure, sameSite: "lax", maxAge: TTL_MS });
    }
  });

  await test("two concurrent sign-in starts: the FIRST state's callback still passes, then the second one too", async () => {
    const jar = new Map();
    // Both starts leave the browser before either response comes back (double tap during OIDC discovery).
    const first = await startLogin(jar);
    const second = await startLogin(jar);
    applyToJar(jar, first.res);
    applyToJar(jar, second.res);
    assert.notEqual(first.state, second.state);
    assert.deepEqual(stateCookies(jar).sort(), [`oauth_microsoft_state_${first.state}`, `oauth_microsoft_state_${second.state}`].sort());

    const cb1 = callback(jar, { state: first.state, code: "c1" });
    assert.equal(cb1.ok, true, "first state must still be accepted after a second start");
    assert.equal(jar.has(`oauth_microsoft_state_${first.state}`), false, "accepted state must be consumed immediately");
    assert.ok(cb1.res.ops.some((o) => o.kind === "clear" && o.name === `oauth_microsoft_state_${first.state}` && o.opts.path === "/"));
    const cb2 = callback(jar, { state: second.state, code: "c2" });
    assert.equal(cb2.ok, true);
    assert.deepEqual(stateCookies(jar), []);
  });

  await test("replay of a consumed state is rejected (403) and lands on the Orange Hub home with auth_error=oauth_state", async () => {
    const jar = new Map();
    const start = await startLogin(jar);
    applyToJar(jar, start.res);
    assert.equal(callback(jar, { state: start.state, code: "c" }).ok, true);
    const replay = callback(jar, { state: start.state, code: "c" });
    assert.equal(replay.ok, false);
    assert.equal(replay.res.location, `${APP_URL}/?auth_error=oauth_state`);
    assert.equal(replay.res.headers["Cache-Control"], "no-store");
    assert.ok(!String(replay.res.location).includes("/error"), "must never bounce to Pingvin /error (registers Pingvin's old /sw.js)");
  });

  await test("non-matching, tampered, malformed and expired states are still rejected (CSRF binding unchanged)", async () => {
    const jar = new Map();
    const start = await startLogin(jar);
    applyToJar(jar, start.res);
    const other = crypto.randomBytes(12).toString("base64url").slice(0, 16);
    for (const query of [
      { state: other },
      { state: "" },
      {},
      { state: [start.state] },
      { state: `${start.state};x` },
      { state: "x".repeat(200) },
    ]) {
      const r = callback(jar, query);
      assert.equal(r.ok, false, `must reject ${JSON.stringify(query)}`);
      assert.equal(r.res.location, `${APP_URL}/?auth_error=oauth_state`);
    }
    assert.equal(jar.has(`oauth_microsoft_state_${start.state}`), true, "a rejected callback must not consume someone else's pending state");

    // Cookie present under the state's own name but with a value bound to another state.
    const tampered = new Map([[`oauth_microsoft_state_${other}`, `${start.state}.${Date.now().toString(36)}`]]);
    assert.equal(callback(tampered, { state: other }).ok, false);
    // Expired (older than 10 minutes) even though the browser still sent it.
    const old = new Map([[`oauth_microsoft_state_${other}`, `${other}.${(Date.now() - TTL_MS - 1000).toString(36)}`]]);
    assert.equal(callback(old, { state: other }).ok, false);
    // A different provider's cookie never satisfies this provider.
    const cross = new Map([[`oauth_google_state_${other}`, `${other}.${Date.now().toString(36)}`]]);
    assert.equal(callback(cross, { state: other }).ok, false);
  });

  await test("an IdP error (e.g. access_denied) keeps upstream error handling instead of the home redirect", async () => {
    const jar = new Map();
    const r = callback(jar, { state: "abcdefghijklmnop", error: "access_denied" });
    assert.equal(r.ok, false);
    assert.ok(r.res.location.startsWith(`${APP_URL}/error?`), r.res.location);
    assert.ok(r.res.location.includes("error=access_denied"));
    // A non-403 failure (token exchange) after a valid state is upstream's business too.
    const start = await startLogin(jar);
    applyToJar(jar, start.res);
    const req = { params: { provider: "microsoft" }, query: { state: start.state }, cookies: cookiesOf(jar), headers: {} };
    const res = makeRes(req);
    assert.equal(guard.canActivate(host(req, res)), true);
    filter.catch({ getStatus: () => 400, message: "token exchange failed" }, host(req, res));
    assert.ok(res.location.startsWith(`${APP_URL}/error?`));
  });

  await test(`pending states are bounded (≤ ${MAX_PENDING}); oldest are expired first, newest still pass`, async () => {
    const jar = new Map();
    const states = [];
    for (let i = 0; i < MAX_PENDING + 3; i++) {
      const s = await startLogin(jar);
      applyToJar(jar, s.res);
      states.push(s.state);
      assert.ok(stateCookies(jar).length <= MAX_PENDING, `jar holds ${stateCookies(jar).length} state cookies`);
      await new Promise((r) => setTimeout(r, 2));
    }
    assert.equal(stateCookies(jar).length, MAX_PENDING);
    assert.equal(callback(jar, { state: states[0] }).ok, false, "oldest state must have been dropped");
    assert.equal(callback(jar, { state: states[states.length - 1] }).ok, true, "newest state must pass");
    assert.equal(callback(jar, { state: states[states.length - MAX_PENDING] }).ok, true, "oldest kept state must pass");
    // Expired / malformed leftovers are cleaned on the next start.
    const dirty = new Map([
      ["oauth_microsoft_state_AAAAAAAAAAAAAAAA", `AAAAAAAAAAAAAAAA.${(Date.now() - TTL_MS - 5000).toString(36)}`],
      ["oauth_microsoft_state_BBBBBBBBBBBBBBBB", "garbage"],
    ]);
    const s = await startLogin(dirty);
    applyToJar(dirty, s.res);
    assert.deepEqual(stateCookies(dirty), [`oauth_microsoft_state_${s.state}`]);
  });

  await test("a sign-in started before the deploy (legacy single upstream cookie) still completes exactly once", async () => {
    const legacy = crypto.randomBytes(12).toString("base64url").slice(0, 16);
    const jar = new Map([["oauth_microsoft_state", legacy]]);
    assert.equal(callback(jar, { state: legacy }).ok, true);
    assert.equal(jar.has("oauth_microsoft_state"), false);
    assert.equal(callback(jar, { state: legacy }).ok, false);
  });

  await test("states issued within the SAME millisecond are ordered by a monotonic seq: trimming drops only the oldest", async () => {
    const { oauthState } = mods();
    // Whatever order the browser sends the cookies in, the newest must survive.
    for (const reversed of [false, true]) {
    const now = Date.now();
    const jar = new Map();
    const states = [];
    for (let i = 0; i < MAX_PENDING + 3; i++) {
      const state = `sameMs${reversed ? "R" : "F"}${String(i).padStart(9, "0")}`;
      const req = { cookies: Object.fromEntries(reversed ? [...jar].reverse() : [...jar]), headers: {} };
      const res = makeRes(req);
      oauthState.issue(res, "microsoft", state, true, now);
      applyToJar(jar, res);
      states.push(state);
    }
    const kept = stateCookies(jar).map((n) => n.slice("oauth_microsoft_state_".length)).sort();
    assert.deepEqual(kept, states.slice(-MAX_PENDING).sort(), `kept ${kept.join(",")}`);
    const seqs = states.slice(-MAX_PENDING).map((s) => parseInt(jar.get(`oauth_microsoft_state_${s}`).split(".")[2], 36));
    assert.ok(seqs.every((v, i) => i === 0 || v > seqs[i - 1]), `seq must increase monotonically: ${seqs}`);
    assert.equal(callback(jar, { state: states[states.length - 1] }).ok, true, "newest same-ms state must pass");
    assert.equal(callback(jar, { state: states[0] }).ok, false, "oldest same-ms state must be the one dropped");
    }
  });

  await test("apply.py re-applied to an already patched oauthException.filter.js is a no-op (no duplicate const stateRedirect)", async () => {
    mods();
    const again = path.join(tmpRoot, "filter-again");
    execFileSync(py, ["-B", path.join(ROOT, "patches/pingvin/apply.py"), "--input-dir", tmpOut, "--output-dir", again, "--only", FILTER_REL], {
      stdio: "pipe",
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", MSYS_NO_PATHCONV: "1" },
    });
    const twice = fs.readFileSync(under(again, FILTER_REL), "utf8");
    assert.equal(twice, fs.readFileSync(under(tmpOut, FILTER_REL), "utf8"), "second run must leave the filter unchanged");
    assert.equal(twice.match(/const stateRedirect = /g).length, 1);
    execFileSync(process.execPath, ["--check", under(again, FILTER_REL)], { stdio: "pipe" });
  });

  // ---- avatars.js: no automatic second Microsoft OAuth hop after sign in ----
  await test("avatars.js afterLogin returns the app home for personal Microsoft accounts (no /api/avatars/connect/msa?auto=1 hop); manual connect still works", async () => {
    const sandbox = path.join(tmpRoot, "avatars");
    const src = path.join(sandbox, "dist", "src");
    const dataDir = path.join(sandbox, "data");
    fs.mkdirSync(src, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.copyFileSync(path.join(ROOT, "patches/pingvin/avatars.js"), path.join(src, "avatars.js"));
    fs.writeFileSync(path.join(src, "constants.js"), `exports.DATA_DIRECTORY = ${JSON.stringify(dataDir)};\n`);
    const stub = (name, body) => {
      const dir = path.join(sandbox, "node_modules", ...name.split("/"));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "index.js"), body);
    };
    stub("jsonwebtoken", "exports.verify = (token) => JSON.parse(Buffer.from(String(token), 'base64url').toString('utf8'));\n");
    stub("@nestjs/common", "exports.Logger = class { log() {} warn() {} error() {} };\n");
    fs.writeFileSync(
      path.join(dataDir, "avatar-msa.json"),
      JSON.stringify({ clientId: "client-id-placeholder", clientSecret: "client-secret-placeholder", redirectUri: `${APP_URL}/api/avatars/callback/msa` })
    );
    const avatars = require(path.join(src, "avatars.js"));
    const userId = "11111111-1111-4111-8111-111111111111";
    const prisma = { oAuthUser: { findFirst: async () => ({ userId }) } };

    const msaUser = { provider: "microsoft", providerId: "msa-1", avatarHint: avatars.hint("microsoft", { idp: "https://login.live.com", email: "person@example.com" }) };
    assert.equal(msaUser.avatarHint.msa, true, "fixture must be recognised as a personal Microsoft account");
    assert.equal(await avatars.afterLogin(prisma, msaUser, APP_URL), APP_URL, "personal MSA sign in must land on the app home directly");
    assert.equal(await avatars.afterLogin(prisma, { provider: "microsoft", providerId: "x", avatarHint: { msa: true } }, APP_URL), APP_URL);
    assert.equal(await avatars.afterLogin({ oAuthUser: { findFirst: async () => null } }, msaUser, APP_URL), APP_URL);

    // Google picture is still saved locally on sign in.
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { status: 200, headers: { "content-type": "image/png" } });
    try {
      const gUser = { provider: "google", providerId: "g-1", avatarHint: { picture: "https://images.example.test/p=s96-c" } };
      assert.equal(await avatars.afterLogin(prisma, gUser, APP_URL), APP_URL);
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.ok(fs.existsSync(path.join(dataDir, "avatars", `${userId}.img`)), "Google avatar must still be stored");

    // Explicit /api/avatars/connect/msa still starts the consumers OAuth flow; /me still serves the stored image.
    let handler = null;
    avatars.mount({ use: (prefix, fn) => { assert.equal(prefix, "/api/avatars"); handler = fn; } }, { get: (k) => ({ "general.appUrl": APP_URL, "internal.jwtSecret": "s" })[k] });
    const token = Buffer.from(JSON.stringify({ sub: userId, email: "person@example.com" })).toString("base64url");
    const mkReq = (p, query = {}) => ({ method: "GET", path: p, query, headers: {}, cookies: { access_token: token } });
    const connectRes = { redirect(url) { this.location = url; }, set() {}, status() { return this; }, end() {} };
    handler(mkReq("/connect/msa"), connectRes, () => assert.fail("connect/msa must be handled"));
    assert.ok(String(connectRes.location).startsWith("https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize?"), String(connectRes.location));
    const src2 = read("patches/pingvin/avatars.js");
    assert.ok(!src2.includes("/api/avatars/connect/msa?auto=1"), "avatars.js must not build the automatic post-login MSA hop");
  });

  // ---- Caddyfile: /api/oauth/* is no-store like /api/auth/* ----
  await test("Caddyfile routes /api/oauth/* through @pingvin_auth_api with Cache-Control no-store, Pragma no-cache, Vary Cookie", async () => {
    const caddy = read("Caddyfile");
    const block = caddy.match(/@pingvin_auth_api\s*\{\s*path_regexp\s+(\S+)\s*\}/);
    assert.ok(block, "Caddyfile must define @pingvin_auth_api with path_regexp");
    assert.equal(block[1], "(?i)^/+api/+(?:auth|oauth)(/|$)");
    const re = new RegExp(block[1].replace(/^\(\?i\)/, ""), "i");
    for (const p of ["/api/oauth/auth/microsoft", "/api/oauth/callback/microsoft", "//API//OAuth/auth/google", "/api/oauth", "/api/auth/token", "/api/auth/signIn"]) {
      assert.ok(re.test(p), `must match ${p}`);
    }
    for (const p of ["/api/oauthx", "/api/authz", "/api/family/auth/start", "/api/shares/x", "/oauth/api"]) {
      assert.ok(!re.test(p), `must not match ${p}`);
    }
    const handle = caddy.match(/handle\s+@pingvin_auth_api\s*\{[\s\S]*?\n    \}/);
    assert.ok(handle, "missing handle @pingvin_auth_api");
    for (const h of ['header_down Cache-Control "no-store"', 'header_down Pragma "no-cache"', 'header_down Vary "Cookie"', "reverse_proxy pingvin-share:3000"]) {
      assert.ok(handle[0].includes(h), `handle @pingvin_auth_api must keep ${h}`);
    }
  });

  // ---- app.js wiring (behaviour is exercised in the browser by oauth-login-ui.mjs) ----
  await test("app.js: web-oauth re-entry lock, pageshow unlock and ?auth_error=oauth_state notice are wired", async () => {
    const app = read("family-hub/public/app.js");
    const click = app.slice(app.indexOf('if (action === "web-oauth") {'), app.indexOf('} else if (action === "action-more-toggle")'));
    assert.ok(click.includes("if (isWebOAuthLocked()) {") && click.includes("e.preventDefault();") && click.includes("lockWebOAuth();"), "web-oauth click must be guarded by a short re-entry lock");
    assert.ok(click.indexOf("isWebOAuthLocked()") < click.indexOf("markPendingDeepLinkLoginStarted"), "lock check must run before a new sign-in starts");
    assert.match(app, /window\.addEventListener\("pageshow", \(\) => \{\s*releaseWebOAuthLock\(\);\s*\}\);/, "pageshow (bfcache restore) must release the lock");
    assert.match(app, /const WEB_OAUTH_LOCK_MS = \d+;/);
    assert.ok(app.includes('oauth_state: "登录状态已过期，请再点一次登录"'));
    assert.ok(app.includes('u.searchParams.delete("auth_error");'), "auth_error must be stripped from the URL");
    assert.ok(app.indexOf("consumeAuthErrorFromLocation();\n  applyInitialNavState();") > 0, "auth_error must be consumed before deep-link parsing");
    assert.ok(app.includes('<p class="gate-notice" role="status" aria-live="polite">${esc(state.authNotice)}</p>'));
    // Retry after a rejected state keeps this tab's pending deep link (fresh attempt id) instead of clearing it.
    assert.ok(app.includes('if (code === "oauth_state") authStateRetryRearm = true;'));
    assert.match(app, /\} else if \(authStateRetryRearm\) \{\s*authStateRetryRearm = false;\s*rearmPendingDeepLinkForRetry\(\);\s*\} else \{\s*clearPendingDeepLink\(\);/);
  });
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

if (failures.length) {
  console.log(`=== Pingvin OAuth state / avatar hop / no-store: ${passed} passed, ${failures.length} FAILED ===`);
  process.exit(1);
}
console.log(`=== Pingvin OAuth state / avatar hop / no-store: ${passed} passed ===`);
