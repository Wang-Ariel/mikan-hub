// Gate 3：设置页「网页托管部署令牌（个人专属 Token）」契约测试（不需要浏览器）。
// 1. Mock Artifact Host（贴近 relay-artifact-host v1.2.0）的真实 HTTP 契约：GET 永不回明文、未登录 401、
//    rotate 的同源 CSRF 校验、新令牌立即作废旧令牌、按账号隔离、关闭模式 404。
// 2. 门户 /api/family/me 的 features.artifacts 随 ENABLE_ARTIFACT_HOST 开关；未启用时 Caddy 兜底与门户直连都回 404，
//    即前端隐藏卡片所依据的信号。
// 3. 前端静态契约：两个请求都带 X-Requested-With: fetch；明文不落 localStorage / sessionStorage / Cookie / URL；
//    关闭设置、切换账号、pagehide 都会清空；隐藏状态码集合与零噪音分支；Service Worker 不缓存该接口。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  ARTIFACT_HOST_TOKEN_RE,
  REPO_ROOT,
  signTestJwt,
  startFixtureServer,
  startMockArtifactHostServer,
} from "./fixture-server.mjs";

console.log("=== Gate 3: Artifact Host personal deploy token (mock contract + portal signal + frontend static contract) ===");
let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  [PASS] ${name}`);
}

const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), "utf8").replace(/\r\n/g, "\n");
const member = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", username: "member", email: "Member@Example.com", isAdmin: 0 };
const admin = { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", username: "admin", email: "admin@example.com", isAdmin: 1 };
const cookieOf = (u) => `access_token=${signTestJwt(u)}`;

// ---------- 1. Mock Artifact Host HTTP 契约 ----------
const host = await startMockArtifactHostServer({ users: [member, admin] });
const GET_URL = `${host.url}/api/artifact-host/my-token`;
const ROTATE_URL = `${host.url}/api/artifact-host/my-token/rotate`;
const sameOrigin = { Origin: host.url, "X-Requested-With": "fetch" };

async function getToken(user) {
  const res = await fetch(GET_URL, { headers: user ? { Cookie: cookieOf(user) } : {} });
  const text = await res.text();
  return { res, text, body: res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : null };
}
async function rotate(user, headers = sameOrigin) {
  const res = await fetch(ROTATE_URL, {
    method: "POST",
    headers: { ...(user ? { Cookie: cookieOf(user) } : {}), "Content-Type": "application/json", ...headers },
    body: "{}",
  });
  const text = await res.text();
  return { res, text, body: res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : null };
}

try {
  await test("未登录或 Cookie 无效：GET 与 rotate 都回 401，绝不生成令牌", async () => {
    for (const r of [await getToken(null), await rotate(null)]) {
      assert.equal(r.res.status, 401);
      assert.equal(r.body.error, "unauthorized");
    }
    const forged = await fetch(GET_URL, { headers: { Cookie: `access_token=${signTestJwt(member)}x` } });
    assert.equal(forged.status, 401);
    assert.deepEqual(host.storedRecords(), {});
  });

  await test("首次 GET：hasToken=false、前缀与时间为 null，带 owner / user，且 no-store", async () => {
    const { res, body } = await getToken(member);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("cache-control") || "", /no-store/);
    assert.deepEqual(
      { hasToken: body.hasToken, prefix: body.prefix, createdAt: body.createdAt, lastUsedAt: body.lastUsedAt },
      { hasToken: false, prefix: null, createdAt: null, lastUsedAt: null }
    );
    assert.equal(body.owner, "member@example.com");
    assert.deepEqual(body.user, { id: member.id, username: "member", email: member.email, displayName: "member" });
    assert.ok(!("token" in body), "GET 永不返回明文字段");
  });

  await test("rotate 的同源 CSRF 防护：缺 Origin/Referer、跨站来源、缺 X-Requested-With 与 Sec-Fetch-Site 都回 403", async () => {
    const cases = [
      ["无来源", { "X-Requested-With": "fetch" }],
      ["跨站 Origin", { Origin: "https://evil.example.net", "X-Requested-With": "fetch" }],
      ["跨站 Referer", { Referer: "https://evil.example.net/settings", "X-Requested-With": "fetch" }],
      ["同源但缺两种标头", { Origin: host.url }],
      ["同源但 Sec-Fetch-Site 为 cross-site", { Origin: host.url, "Sec-Fetch-Site": "cross-site" }],
    ];
    for (const [label, headers] of cases) {
      const r = await rotate(member, headers);
      assert.equal(r.res.status, 403, `${label} 必须被拒绝`);
      assert.equal(r.body.error, "csrf_rejected", label);
      assert.ok(!/mhk_/.test(r.text), `${label} 不得返回任何令牌`);
    }
    assert.deepEqual(host.storedRecords(), {}, "被拒绝的请求不得生成或作废令牌");
  });

  let first;
  await test("同源 + X-Requested-With: fetch：生成 mhk_<64 hex>，仅本次 no-store 返回明文与 2 行 envTemplate", async () => {
    const r = await rotate(member);
    assert.equal(r.res.status, 200);
    assert.match(r.res.headers.get("cache-control") || "", /no-store/);
    assert.match(r.body.token, ARTIFACT_HOST_TOKEN_RE);
    assert.equal(r.body.prefix, r.body.token.slice(0, 8));
    assert.ok(!Number.isNaN(Date.parse(r.body.createdAt)));
    assert.equal(r.body.owner, "member@example.com");
    assert.equal(r.body.envTemplate, `RELAY_ARTIFACT_URL=${host.url}\nRELAY_ARTIFACT_TOKEN=${r.body.token}\n`);
    first = r.body;
    const stored = JSON.stringify(host.storedRecords());
    assert.ok(!stored.includes(first.token), "服务端只保存哈希，不保存明文");
  });

  await test("GET 之后只给前缀与时间：明文绝不再出现；Bearer 使用后刷新最近使用时间", async () => {
    const before = await getToken(member);
    assert.equal(before.body.hasToken, true);
    assert.equal(before.body.prefix, first.prefix);
    assert.equal(before.body.createdAt, first.createdAt);
    assert.equal(before.body.lastUsedAt, null);
    assert.ok(!before.text.includes(first.token));
    assert.equal(host.useToken(first.token), "member@example.com");
    const after = await getToken(member);
    assert.ok(after.body.lastUsedAt && !Number.isNaN(Date.parse(after.body.lastUsedAt)));
    assert.ok(!after.text.includes(first.token));
  });

  await test("Sec-Fetch-Site: same-origin 或仅 Referer 同源也被接受；新令牌立即作废旧令牌", async () => {
    const viaSecFetch = await rotate(member, { Origin: host.url, "Sec-Fetch-Site": "same-origin" });
    assert.equal(viaSecFetch.res.status, 200);
    const viaReferer = await rotate(member, { Referer: `${host.url}/#tab=mine`, "X-Requested-With": "fetch" });
    assert.equal(viaReferer.res.status, 200);
    assert.notEqual(viaReferer.body.token, viaSecFetch.body.token);
    assert.equal(host.useToken(first.token), null, "第一枚令牌已作废");
    assert.equal(host.useToken(viaSecFetch.body.token), null, "上一枚令牌已作废");
    assert.equal(host.useToken(viaReferer.body.token), "member@example.com");
    const now = await getToken(member);
    assert.equal(now.body.prefix, viaReferer.body.prefix);
  });

  await test("按账号隔离：管理员生成令牌不影响成员令牌，owner 各自归属", async () => {
    const memberPrefix = (await getToken(member)).body.prefix;
    assert.equal((await getToken(admin)).body.hasToken, false);
    const r = await rotate(admin);
    assert.equal(r.res.status, 200);
    assert.equal(r.body.owner, "admin@example.com");
    assert.equal((await getToken(member)).body.prefix, memberPrefix);
    assert.equal((await getToken(admin)).body.prefix, r.body.prefix);
    assert.equal(host.useToken(r.body.token), "admin@example.com");
  });

  await test("方法错配回 405；关闭模式与 Caddy 兜底一致回 404；故障注入只影响指定次数；可省略 envTemplate", async () => {
    assert.equal((await fetch(ROTATE_URL, { headers: { Cookie: cookieOf(member) } })).status, 405);
    assert.equal((await fetch(GET_URL, { method: "POST", headers: { Cookie: cookieOf(member), ...sameOrigin } })).status, 405);
    host.failNext("my-token", 503);
    assert.equal((await getToken(member)).res.status, 503);
    assert.equal((await getToken(member)).res.status, 200);
    host.setOmitEnvTemplate(true);
    const bare = await rotate(member);
    assert.equal(bare.res.status, 200);
    assert.ok(!("envTemplate" in bare.body));
    host.setOmitEnvTemplate(false);
    host.setMode("disabled");
    for (const r of [await getToken(member), await rotate(member)]) {
      assert.equal(r.res.status, 404);
      assert.equal(r.text, "Hosted artifacts module is disabled");
    }
    host.setMode("enabled");
  });
} finally {
  await host.close();
}

// ---------- 2. 门户开关信号与未启用时的 404 兜底 ----------
await test("Caddyfile：未装 artifact-host 扩展时 /api/artifact-host/* 兜底回 404；模板把它反代到独立上游", async () => {
  const caddy = read("Caddyfile");
  const guard = caddy.slice(caddy.indexOf("@artifact_disabled_api"));
  assert.match(guard, /^@artifact_disabled_api \{\n\s+path \/api\/artifact-host \/api\/artifact-host\/\*\n\s+\}/);
  assert.match(guard, /respond "Hosted artifacts module is disabled" 404/);
  const tpl = read("caddy/templates/artifact-host.caddy.template");
  assert.match(tpl, /path \/api\/artifact-host \/api\/artifact-host\/\*/);
  assert.match(tpl, /reverse_proxy \{\$ARTIFACT_HOST_UPSTREAM:artifact-host:4100\}/);
});

for (const enabled of [true, false]) {
  await test(`ENABLE_ARTIFACT_HOST=${enabled}：/api/family/me 的 features.artifacts=${enabled}；门户直连该接口回 404（前端据此隐藏）`, async () => {
    const ctx = await startFixtureServer(enabled ? {} : { env: { ENABLE_ARTIFACT_HOST: "false" } });
    try {
      const me = await fetch(`${ctx.baseUrl}/api/family/me`, { headers: { Cookie: ctx.familyCookie } }).then((r) => r.json());
      assert.equal(me.authenticated, true);
      assert.equal(me.features.artifacts, enabled);
      const anon = await fetch(`${ctx.baseUrl}/api/family/me`).then((r) => r.json());
      assert.equal(anon.features.artifacts, enabled);
      const direct = await fetch(`${ctx.baseUrl}/api/artifact-host/my-token`, { headers: { Cookie: ctx.familyCookie } });
      assert.equal(direct.status, 404);
      assert.ok(ctx.mockArtifactHost && typeof ctx.mockArtifactHost.handle === "function", "fixture 必须提供同源 mock artifact host");
    } finally {
      await ctx.stop();
    }
  });
}

// ---------- 3. 前端静态契约 ----------
const appJs = read("family-hub/public/app.js");
const swJs = read("family-hub/public/family-sw.js");
const blockStart = appJs.indexOf("// === 网页托管部署令牌（个人专属 Token）===");
const blockEnd = appJs.indexOf("  // 小橘传书 /drop 极简 PWA 只服务 iPhone / iPad");
const block = appJs.slice(blockStart, blockEnd);
// 只检查代码行（去掉整行注释），注释里允许出现被禁止的 API 名称。
const blockCode = block
  .split("\n")
  .filter((line) => !line.trim().startsWith("//"))
  .join("\n");
const fnBody = (name) => {
  const start = appJs.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `missing function ${name}`);
  return appJs.slice(start, appJs.indexOf("\n  }\n", start));
};

await test("前端：两个请求都走同源 /api/artifact-host/my-token(/rotate)，带 X-Requested-With: fetch 与 no-store", async () => {
  assert.ok(blockStart > 0 && blockEnd > blockStart, "artifact token block must be a contiguous section before the drop helpers");
  assert.ok(block.includes('const ARTIFACT_TOKEN_API = "/api/artifact-host/my-token";'));
  const load = fnBody("loadArtifactToken");
  const rotateFn = fnBody("rotateArtifactToken");
  assert.match(load, /requestArtifactToken\(ARTIFACT_TOKEN_API, \{[\s\S]*?"X-Requested-With": "fetch"/);
  assert.match(rotateFn, /requestArtifactToken\(`\$\{ARTIFACT_TOKEN_API\}\/rotate`, \{\s*method: "POST",[\s\S]*?"X-Requested-With": "fetch"/);
  const req = fnBody("requestArtifactToken");
  assert.ok(req.includes('credentials: "same-origin", cache: "no-store"'), "同源 Cookie + no-store");
  assert.ok(!/https?:\/\//.test(blockCode), "令牌接口只能同源相对路径");
});

await test("前端：明文令牌不写入 localStorage / sessionStorage / Cookie / URL，也不打印到控制台", async () => {
  for (const banned of ["localStorage", "sessionStorage", "document.cookie", "history.pushState", "history.replaceState", "location.hash", "location.search", "location.href", "console."]) {
    assert.ok(!blockCode.includes(banned), `artifact token block must not touch ${banned}`);
  }
  assert.ok(appJs.includes("    artifactToken: null,"), "state.artifactToken 只存在于内存 state");
  const persist = fnBody("persistNavState");
  assert.ok(!persist.includes("artifactToken"), "导航状态持久化不得包含令牌状态");
});

await test("前端：关闭设置、切换账号 / 登出、pagehide、「我已复制，隐藏」都会清空明文", async () => {
  const clear = fnBody("clearAllClientCaches");
  assert.ok(clear.includes('if (typeof resetArtifactTokenState === "function") resetArtifactTokenState();'));
  const settings = appJs.slice(appJs.indexOf("function renderSettingsModal()"), appJs.indexOf("function renderPhotoPickerListInnerHtml()"));
  assert.match(settings, /if \(!state\.settingsOpen \|\| !state\.me \|\| !state\.me\.authenticated\) \{[\s\S]*?resetArtifactTokenState\(\);[\s\S]*?return "";/);
  assert.ok(settings.includes("${renderArtifactTokenCard()}"));
  assert.match(appJs, /action === "close-settings"[^\n]*\n\s+state\.settingsOpen = false;\n\s+resetArtifactTokenState\(\);/);
  assert.match(appJs, /action === "artifact-token-hide"\) \{[\s\S]{0,200}wipeArtifactTokenSecret\(\)/);
  assert.match(block, /window\.addEventListener\("pagehide", \(\) => \{\n\s+artifactTokenGen \+= 1;\n\s+wipeArtifactTokenSecret\(\);/);
  const rotateFn = fnBody("rotateArtifactToken");
  assert.ok(rotateFn.includes("isArtifactTokenRequestCurrent(gen, ownerKey, t)"), "迟到的 rotate 响应（已关闭 / 已切号）必须被丢弃");
});

await test("前端：未启用托管时零噪音隐藏（features.artifacts === false 不发请求；404/501/502/503 只隐藏卡片）", async () => {
  assert.ok(block.includes("const ARTIFACT_TOKEN_HIDDEN_STATUSES = new Set([404, 501, 502, 503]);"));
  const load = fnBody("loadArtifactToken");
  const featureIdx = load.indexOf("features.artifacts === false");
  assert.ok(featureIdx > 0 && featureIdx < load.indexOf("requestArtifactToken("), "features.artifacts === false 必须在发请求前短路");
  assert.match(load, /ARTIFACT_TOKEN_HIDDEN_STATUSES\.has\(res\.status\)\) \{\n\s+t\.status = "hidden";/);
  const card = fnBody("renderArtifactTokenCard");
  assert.match(card, /if \(!t \|\| t\.status === "idle" \|\| t\.status === "hidden"\) return "";/);
});

await test("前端：令牌接口不经 apiFetch，401 只在卡片内报错，不触发全局会话恢复 / 清空应用状态", async () => {
  assert.ok(!blockCode.includes("apiFetch("), "artifact token requests must not go through apiFetch");
  assert.ok(!blockCode.includes("recoverFromHttp401") && !blockCode.includes("tryRefreshToken"));
  assert.ok(fnBody("requestArtifactToken").includes("fetchWithTimeout(url,"));
  assert.ok(fnBody("describeArtifactTokenError").includes('if (status === 401) return "登录状态已失效'));
});

await test("前端：非预期错误必须显式展示并可重试；已有令牌时重新生成先二次确认", async () => {
  const card = fnBody("renderArtifactTokenCard");
  assert.ok(card.includes('data-action="artifact-token-reload"') && card.includes('role="alert"'));
  const describe = fnBody("describeArtifactTokenError");
  for (const s of ["401", "403", "429", ">= 500"]) assert.ok(describe.includes(s), `error copy must cover ${s}`);
  const load = fnBody("loadArtifactToken");
  assert.ok(load.includes('t.error = "网络异常，未能读取部署令牌状态";'));
  const rotateFn = fnBody("rotateArtifactToken");
  assert.match(rotateFn, /if \(t\.info\.hasToken\) \{\s*const ok = await showConfirmDialog\(/);
  assert.ok(rotateFn.indexOf("showConfirmDialog") < rotateFn.indexOf("requestArtifactToken("));
  for (const label of ["网页托管部署令牌", "生成我的部署令牌", "重新生成令牌", "复制 .env 配置", "仅复制 Token", "我已复制，隐藏", "尚未生成个人部署令牌"]) {
    assert.ok(block.includes(label), `missing UI copy: ${label}`);
  }
});

await test("Service Worker 不缓存 /api/artifact-host/*（只缓存缩略图、头像与 /assets/family/）", async () => {
  const fetchHandler = swJs.slice(swJs.indexOf('self.addEventListener("fetch"'), swJs.indexOf("const SW_SHARE_ID_RE"));
  assert.ok(fetchHandler.includes('if (event.request.method !== "GET") return;'));
  assert.ok(fetchHandler.includes('if (!url.pathname.startsWith("/assets/family/")) return;'));
  for (const re of ["THUMB_ASSET_PATH_RE", "THUMB_PERSON_PATH_RE", "THUMB_VIEW_PATH_RE", "AVATAR_PATH_RE"]) {
    const m = new RegExp(`const ${re} = (/.*/[a-z]*);`).exec(swJs);
    assert.ok(m, `missing ${re}`);
    const rx = new Function(`return ${m[1]};`)();
    assert.equal(rx.test("/api/artifact-host/my-token"), false, `${re} must not match the token endpoint`);
  }
});

// ---------- 复审回归（REQUEST_CHANGES @ 051aff1）：P1-1 ~ P1-4 与 P2 ----------
await test("[回归 P1-1] 切号 / 退出：首次 await 之前同步作废请求并移除明文 DOM；退出确认在点击的同一任务内清空", async () => {
  const wipe = fnBody("wipeArtifactTokenSecret");
  assert.ok(wipe.indexOf("purgeArtifactTokenSecretDom();") >= 0 && wipe.indexOf("purgeArtifactTokenSecretDom();") < wipe.indexOf("if (!t || !t.reveal) return false;"),
    "wipe must remove rendered plaintext nodes synchronously, even when the in-memory reveal is already gone");
  assert.ok(fnBody("purgeArtifactTokenSecretDom").includes('document.querySelectorAll("[data-artifact-token-reveal]").forEach((el) => el.remove());'));
  const signOut = fnBody("handleSignOut")
    .split("\n")
    .filter((l) => !l.trim().startsWith("//"))
    .join("\n");
  const firstAwait = signOut.indexOf("await ");
  const reset = signOut.indexOf("resetArtifactTokenState();");
  assert.ok(reset > 0 && reset < firstAwait, "handleSignOut must reset the token card before its first await");
  assert.match(appJs, /confirmLabel: "确认退出",[\s\S]{0,200}onConfirmNow: \(\) => resetArtifactTokenState\(\),/);
  assert.match(appJs, /if \(dlg && typeof dlg\.onConfirmNow === "function"\) dlg\.onConfirmNow\(\);\n\s+state\.confirmDialog = null;/);
});

await test("[回归 P1-2] pagehide 递增请求代数使在途 rotate 失效；bfcache 恢复只重读元数据", async () => {
  const hide = block.slice(block.indexOf('window.addEventListener("pagehide"'));
  assert.ok(hide.indexOf("artifactTokenGen += 1;") < hide.indexOf("wipeArtifactTokenSecret();"));
  assert.match(block, /window\.addEventListener\("pageshow", \(e\) => \{\n\s+if \(e && e\.persisted && state\.settingsOpen[^\n]*\n\s+loadArtifactToken\(\{ force: true \}\);/);
  const rotateFn = fnBody("rotateArtifactToken");
  const stale = rotateFn.indexOf("if (!isArtifactTokenRequestCurrent(gen, ownerKey, t)) {");
  assert.ok(stale > 0 && stale < rotateFn.indexOf("t.reveal = {"), "stale rotate responses must return before writing any plaintext");
});

await test("[回归 P1-3] 剪贴板 API 失败后，备用 textarea 复制前先确认明文仍在展示", async () => {
  const write = fnBody("writeClipboardText");
  const guard = write.indexOf('if (typeof canFallback === "function" && !canFallback()) return false;');
  assert.ok(guard > 0 && guard < write.indexOf('document.createElement("textarea")'));
  const copy = fnBody("copyArtifactToken");
  assert.ok(copy.includes("await writeClipboardText(text, stillShown);"));
  assert.match(copy, /const stillShown = \(\) =>\s+state\.artifactToken === t && t\.reveal === reveal && gen === artifactTokenGen && ownerKey === getCurrentAccountKey\(\) && state\.settingsOpen;/);
});

await test("[回归 P1-4] 在途 rotate 按账号跨设置页重开跟踪：按钮保持加载态、不重复 POST，结束后强制重读元数据", async () => {
  assert.ok(appJs.includes("  const artifactTokenPendingRotates = new Map();"), "in-flight rotates are keyed per account");
  assert.ok(fnBody("isArtifactTokenRotatePending").includes("return Boolean(key) && artifactTokenPendingRotates.has(key);"));
  const rotateFn = fnBody("rotateArtifactToken");
  assert.ok(rotateFn.includes("if (!t || t.busy || isArtifactTokenRotatePending() ||"), "entry guard");
  assert.ok(rotateFn.includes("if (!ok || state.artifactToken !== t || t.busy || isArtifactTokenRotatePending() ||"), "post-confirm guard");
  assert.ok(rotateFn.indexOf("artifactTokenPendingRotates.set(ownerKey, pending);") < rotateFn.indexOf("await requestArtifactToken("));
  assert.ok(rotateFn.includes("if (artifactTokenPendingRotates.get(ownerKey) === pending) artifactTokenPendingRotates.delete(ownerKey);"));
  assert.ok(rotateFn.includes("loadArtifactToken({ force: true });"));
  assert.ok(fnBody("loadArtifactToken").includes('if ((opts && opts.force) || !(t.status === "ready" && t.info)) t.status = "loading";'));
  const card = fnBody("renderArtifactTokenCard");
  assert.ok(card.includes("const busy = t.busy || isArtifactTokenRotatePending();"));
  assert.ok(!/\$\{t\.busy \?/.test(card), "buttons must use the cross-reopen busy flag");
});

await test("[回归 P2] 副标题精简为一行：「供 Eureka 发布网页，自动归属当前账号」", async () => {
  assert.ok(block.includes('<p class="artifact-token-desc">供 Eureka 发布网页，自动归属当前账号</p>'));
  assert.ok(!block.includes("发布后自动归属到你的账号"));
});

// ---------- 二轮复审回归（@ f3080eb）：跨标签页 A → B → A 切号时在途 rotate 互不覆盖 ----------
// 从 app.js 抽出真实的令牌卡片函数，在隔离沙箱里注入可控的网络 / 账号桩，按事件顺序逐步重放。
function loadRotateHarness() {
  const pick = (name) => {
    const m = new RegExp(`(?:async )?function ${name}\\(`).exec(appJs);
    assert.ok(m, `missing function ${name}`);
    const end = appJs.indexOf("\n  }\n", m.index);
    return appJs.slice(m.index, end + 4);
  };
  const decl = /^\s*(?:let|const) artifactTokenPendingRotate\w*\s*=[^\n]*$/m.exec(appJs);
  assert.ok(decl, "missing in-flight rotate tracker declaration");
  const fns = [
    "createArtifactTokenState",
    "purgeArtifactTokenSecretDom",
    "wipeArtifactTokenSecret",
    "resetArtifactTokenState",
    "isArtifactTokenRotatePending",
    "isArtifactTokenRequestCurrent",
    "rotateArtifactToken",
  ].map(pick);
  const env = { state: { settingsOpen: true, me: null, artifactToken: null }, posts: [], loads: [] };
  const factory = new Function(
    "env",
    [
      "const state = env.state;",
      'const ARTIFACT_TOKEN_API = "/api/artifact-host/my-token";',
      "const ARTIFACT_TOKEN_VALUE_RE = /^[A-Za-z0-9_.-]{8,256}$/;",
      'const ARTIFACT_TOKEN_ENV_PATH = "~/.eureka/relay-artifact.env";',
      'const getCurrentAccountKey = () => (state.me && state.me.user ? state.me.user.id : "");',
      "const render = () => {};",
      "const showConfirmDialog = async () => true;",
      'const describeArtifactTokenError = (status) => "HTTP " + status;',
      "const loadArtifactToken = () => { env.loads.push(getCurrentAccountKey()); };",
      "const requestArtifactToken = (url) => new Promise((resolve) => env.posts.push({ owner: getCurrentAccountKey(), url, resolve }));",
      "let artifactTokenGen = 0;",
      "let artifactTokenCopiedTimer = null;",
      decl[0],
      ...fns,
      "return { rotateArtifactToken, resetArtifactTokenState, isArtifactTokenRotatePending };",
    ].join("\n")
  );
  return { env, h: factory(env) };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));
const okRotate = (owner, hex) => ({
  status: 200,
  ok: true,
  data: { token: `mhk_${hex.repeat(64)}`, prefix: `mhk_${hex.repeat(4)}`, createdAt: "2026-12-27T00:00:00.000Z", owner },
});

await test("[回归 二轮 P1] 跨标签页 A → B → A 切号：在途 rotate 按账号独立跟踪，B 不覆盖 A、A 不重复 POST，完成只清自己的条目", async () => {
  const { env, h } = loadRotateHarness();
  // 切到某账号并打开设置：卡片已读到「尚未生成」（服务端还没提交在途的那次生成）
  const showAccount = (uid) => {
    env.state.me = { authenticated: true, user: { id: uid } };
    h.resetArtifactTokenState();
    Object.assign(env.state.artifactToken, {
      status: "ready",
      info: { hasToken: false, prefix: "", owner: uid, createdAt: "", lastUsedAt: "" },
    });
  };
  const postsBy = (uid) => env.posts.filter((p) => p.owner === uid).length;

  showAccount("A");
  h.rotateArtifactToken();
  await flush();
  assert.equal(postsBy("A"), 1);

  showAccount("B"); // 另一标签页切到 B，B 也开始生成
  assert.equal(h.isArtifactTokenRotatePending(), false, "B has nothing in flight yet");
  h.rotateArtifactToken();
  await flush();
  assert.equal(postsBy("B"), 1);

  showAccount("A"); // 再切回 A：A 的生成仍在服务端处理中
  assert.equal(h.isArtifactTokenRotatePending(), true, "A's in-flight rotate must survive B's rotate");
  h.rotateArtifactToken();
  await flush();
  assert.equal(postsBy("A"), 1, "A must not send a second POST that would void the first token");

  env.posts.find((p) => p.owner === "B").resolve(okRotate("b", "b"));
  await flush();
  assert.equal(h.isArtifactTokenRotatePending(), true, "B finishing must not clear A's entry");
  assert.equal(env.state.artifactToken.reveal, null, "B's plaintext must never land on A's card");
  assert.deepEqual(env.loads, [], "B's stale completion must not reload A's metadata");

  env.posts.find((p) => p.owner === "A").resolve(okRotate("a", "a"));
  await flush();
  assert.equal(h.isArtifactTokenRotatePending(), false, "A's own completion clears A's entry");
  assert.equal(env.state.artifactToken.reveal, null, "the dropped response's plaintext is never shown");
  assert.deepEqual(env.loads, ["A"], "A re-reads non-secret metadata once its stale rotate settles");

  h.rotateArtifactToken();
  await flush();
  assert.equal(postsBy("A"), 2, "once settled, A may rotate again");

  showAccount("B");
  assert.equal(h.isArtifactTokenRotatePending(), false, "B's entry was cleared when B's request finished");
});

console.log(`=== Artifact token settings contract: ${passed} passed ===`);
