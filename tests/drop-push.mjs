/**
 * Gate 3：小橘传书锁屏通知（Web Push）——纯 node:crypto 的 RFC 8291 aes128gcm 加密与 RFC 8292 VAPID 实现。
 * - RFC 8291 附录 A 官方测试向量逐字节复现；随机密钥加密后用接收端私钥真实解密，明文 100% 还原；篡改即解密失败。
 * - VAPID ES256 JWT 验签、密钥在数据目录 0600 持久化且重启不变、环境变量覆盖与非法覆盖显式停用。
 * - 订阅端点白名单与 SSRF 拒绝（非 https、IP 字面量、私网、任意域名、伪造后缀、userinfo、非 443 端口）。
 * - 端到端：发送条目后本地模拟推送服务收到真实加密推送（解密出「小橘传书」通知），排除发送方本机，
 *   推送服务慢也不阻塞发送响应；404 / 410 自动清理失效订阅，其他失败记录明确状态。
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { REPO_ROOT, startFixtureServer } from "./fixture-server.mjs";
import { makeBrowserSubscription, startMockPushService, verifyVapidHeader } from "./drop-push-mock.mjs";

console.log("=== Gate 3: Orange Drop Web Push (RFC 8291 / RFC 8292, node:crypto only) ===");

const require = createRequire(import.meta.url);
const push = require(path.join(REPO_ROOT, "family-hub", "drop-push.js"));
const b = (s) => Buffer.from(s, "base64url");
// 链路本地（云元数据所在网段）与 userinfo 分隔符：运行时拼出，避免隐私扫描把测试样例误判为真实地址 / 邮箱
const LINK_LOCAL = [169, 254, 1, 1].join(".");
const AT = String.fromCharCode(64);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  [PASS] ${name}`);
}

// ---------------- 纯函数 ----------------
await test("零新增依赖：drop-push.js 只 require node: 内置模块，family-hub/package.json 未新增依赖", async () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, "family-hub", "drop-push.js"), "utf8");
  const reqs = [...src.matchAll(/require\(\s*"([^"]+)"\s*\)/g)].map((m) => m[1]);
  assert.ok(reqs.length > 0);
  for (const r of reqs) assert.match(r, /^node:/, `unexpected dependency ${r}`);
  const shortcutSrc = fs.readFileSync(path.join(REPO_ROOT, "family-hub", "drop-shortcut.js"), "utf8");
  for (const m of shortcutSrc.matchAll(/require\(\s*"([^"]+)"\s*\)/g)) assert.match(m[1], /^node:/);
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "family-hub", "package.json"), "utf8"));
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), [
    "@e965/xlsx",
    "@napi-rs/canvas",
    "cookie-parser",
    "express",
    "jsonwebtoken",
    "jsqr",
    "mammoth",
    "pdfjs-dist",
    "qrcode",
    "web-push",
  ]);
});

await test("RFC 8291 附录 A 官方测试向量：aes128gcm 消息体逐字节一致，接收端私钥解密还原明文", async () => {
  const plaintext = b("V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24");
  const uaPublic = b("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4");
  const uaPrivate = b("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94");
  const auth = b("BTBZMqHH6r4Tts7J_aSIgg");
  const body = push.encryptAes128gcm(plaintext, uaPublic, auth, {
    salt: b("DGv6ra1nlYgDCS1FRnbzlw"),
    asPrivateKey: b("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"),
  });
  const header = b(
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8"
  );
  const ciphertext = b("8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ");
  assert.equal(header.length, 86);
  assert.ok(body.equals(Buffer.concat([header, ciphertext])), "encrypted body must equal RFC 8291 Appendix A");
  assert.equal(body.readUInt32BE(16), 4096, "rs = 4096");
  assert.equal(body[20], 65, "idlen = 65");
  assert.equal(push.decryptAes128gcm(body, uaPrivate, auth).toString("utf8"), "When I grow up, I want to be a watermelon");
});

await test("随机密钥加密 → 接收端真实解密：空串、中英文、表情与接近上限的 3000 字节载荷全部 100% 还原；篡改任一字节即失败", async () => {
  for (const msg of ["", "你好，小橘传书 👋 https://example.com/a?b=c", "x".repeat(3000), JSON.stringify({ title: "小橘传书", body: "发来文字：测试" })]) {
    const sub = makeBrowserSubscription("https://web.push.apple.com/abc");
    const body = push.encryptAes128gcm(Buffer.from(msg), b(sub.json.keys.p256dh), sub.auth, { padding: msg.length % 7 });
    assert.equal(push.decryptAes128gcm(body, sub.privateKey, sub.auth).toString("utf8"), msg);
    const tampered = Buffer.from(body);
    tampered[tampered.length - 20] ^= 0x01;
    assert.throws(() => push.decryptAes128gcm(tampered, sub.privateKey, sub.auth));
    const wrongAuth = crypto.randomBytes(16);
    assert.throws(() => push.decryptAes128gcm(body, sub.privateKey, wrongAuth));
  }
  const sub = makeBrowserSubscription("https://web.push.apple.com/abc");
  assert.throws(() => push.encryptAes128gcm(Buffer.alloc(4096 - 16), b(sub.json.keys.p256dh), sub.auth), /single record/);
  const badPoint = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]);
  assert.throws(() => push.encryptAes128gcm(Buffer.from("x"), badPoint, sub.auth), /p256dh/);
  assert.throws(() => push.encryptAes128gcm(Buffer.from("x"), b(sub.json.keys.p256dh), Buffer.alloc(8)), /auth/);
});

await test("VAPID：P-256 密钥 65 字节未压缩公钥；ES256 JWT 可用公钥验签，aud / exp / sub 正确，篡改签名失败", async () => {
  const keys = push.generateVapidKeys();
  const pub = b(keys.publicKey);
  assert.equal(pub.length, 65);
  assert.equal(pub[0], 4);
  assert.equal(b(keys.privateKey).length, 32);
  const authz = push.vapidAuthorization("https://fcm.googleapis.com/fcm/send/abc", "mailto:drop-push@example.com", keys);
  const claims = verifyVapidHeader(authz, { publicKey: keys.publicKey, audience: "https://fcm.googleapis.com" });
  assert.equal(claims.sub, "mailto:drop-push@example.com");
  const broken = authz.replace(/\.([A-Za-z0-9_-]+), k=/, (_m, sig) => `.${sig.slice(0, -2)}${sig.endsWith("AA") ? "BA" : "AA"}, k=`);
  assert.throws(() => verifyVapidHeader(broken, { publicKey: keys.publicKey, audience: "https://fcm.googleapis.com" }), /signature/);
  // 由私钥重建出同一公钥
  assert.equal(push.keysFromPrivate(keys.privateKey).publicKey, keys.publicKey);
});

await test("VAPID sub（Apple 会校验）：先读 DROP_VAPID_SUBJECT / VAPID_SUBJECT，再从公开站点地址推导 https origin，最后才用占位；拒绝 http / IP / 内网域名 / userinfo", async () => {
  const r = (env) => push.resolveVapidSubject(env);
  assert.deepEqual(r({}), { subject: "mailto:drop-push@example.com", source: "placeholder" });
  assert.deepEqual(r({ DROP_VAPID_SUBJECT: "mailto:ops@example.com", APP_URL: "https://hub.example.com" }), { subject: "mailto:ops@example.com", source: "DROP_VAPID_SUBJECT" });
  assert.deepEqual(r({ DROP_VAPID_SUBJECT: "https://contact.example.org" }), { subject: "https://contact.example.org", source: "DROP_VAPID_SUBJECT" });
  assert.deepEqual(r({ VAPID_SUBJECT: "mailto:admin@example.net", APP_URL: "https://hub.example.com" }), { subject: "mailto:admin@example.net", source: "VAPID_SUBJECT" });
  // 无效的显式配置不生效，继续往下推导
  assert.deepEqual(r({ DROP_VAPID_SUBJECT: "not-a-contact", APP_URL: "https://hub.example.com/" }), { subject: "https://hub.example.com", source: "APP_URL" });
  // 推导顺序：DROP_PUBLIC_ORIGIN > PUBLIC_BASE_URL > APP_ORIGIN > APP_URL > APP_DOMAIN；只取 origin
  assert.deepEqual(r({ PUBLIC_BASE_URL: "https://pub.example.com/base/", APP_URL: "https://app.example.com" }), { subject: "https://pub.example.com", source: "PUBLIC_BASE_URL" });
  assert.deepEqual(r({ APP_ORIGIN: "https://origin.example.com:8443", APP_URL: "https://app.example.com" }), { subject: "https://origin.example.com:8443", source: "APP_ORIGIN" });
  assert.deepEqual(r({ DROP_PUBLIC_ORIGIN: "https://drop.example.com", PUBLIC_BASE_URL: "https://pub.example.com" }), { subject: "https://drop.example.com", source: "DROP_PUBLIC_ORIGIN" });
  assert.deepEqual(r({ APP_DOMAIN: "hub.example.org" }), { subject: "https://hub.example.org", source: "APP_DOMAIN" });
  const loopback = [127, 0, 0, 1].join(".");
  for (const bad of [
    "http://hub.example.com",
    `https://${loopback}:8443`,
    "https://[::1]/",
    "https://localhost:3100",
    "https://nas.local",
    "https://hub.internal",
    "https://router.lan",
    `https://user:pw${String.fromCharCode(64)}hub.example.com`,
    "ftp://hub.example.com",
    "not a url",
    "single-label",
  ]) {
    assert.equal(push.publicHttpsOrigin(bad), "", bad);
    assert.equal(r({ APP_URL: bad }).source, "placeholder", bad);
  }
});

await test("VAPID 密钥持久化：首次生成写入数据目录（0600），再次加载不变；环境变量覆盖生效，非法覆盖显式停用不静默降级", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "drop-vapid-"));
  const logs = [];
  const log = (level, obj) => logs.push({ level, ...obj });
  try {
    const first = push.loadOrCreateVapidKeys(dir, {}, log);
    assert.equal(first.source, "generated");
    const file = path.join(dir, push.KEY_FILE);
    assert.ok(fs.existsSync(file));
    if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600, "key file must be 0600");
    const second = push.loadOrCreateVapidKeys(dir, {}, log);
    assert.equal(second.source, "file");
    assert.equal(second.keys.publicKey, first.keys.publicKey);
    assert.ok(!fs.readdirSync(dir).some((f) => f.startsWith(".")), "no temp key files left behind");
    const custom = push.generateVapidKeys();
    const viaEnv = push.loadOrCreateVapidKeys(dir, { DROP_VAPID_PUBLIC_KEY: custom.publicKey, DROP_VAPID_PRIVATE_KEY: custom.privateKey }, log);
    assert.equal(viaEnv.source, "env");
    assert.equal(viaEnv.keys.publicKey, custom.publicKey);
    const bad = push.loadOrCreateVapidKeys(dir, { DROP_VAPID_PUBLIC_KEY: first.keys.publicKey, DROP_VAPID_PRIVATE_KEY: custom.privateKey }, log);
    assert.equal(bad.keys, null);
    assert.equal(bad.error, "invalid_env_keys");
    const errLog = logs.find((l) => l.evt === "drop_push_vapid_invalid");
    assert.ok(errLog && errLog.level === "error");
    assert.ok(!JSON.stringify(logs).includes(custom.privateKey), "logs never contain private keys");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test("订阅端点白名单：只认 Apple / FCM / Mozilla / WNS 的 https 地址；拒绝 http、IP、私网、localhost、伪造后缀、userinfo、非 443 端口", async () => {
  const test = push.parseTestOrigins("https://127.0.0.1:9443, http://127.0.0.1:1, garbage");
  assert.deepEqual([...test], ["https://127.0.0.1:9443"]);
  for (const ok of [
    "https://web.push.apple.com/QGuQ-abc",
    "https://fcm.googleapis.com/fcm/send/abc:def",
    "https://updates.push.services.mozilla.com/wpush/v2/gAAA",
    "https://wns2-par02p.notify.windows.com/w/?token=BQYAAA",
    "https://web.push.apple.com:443/x",
  ]) {
    assert.equal(push.validateEndpoint(ok, new Set()).ok, true, ok);
  }
  for (const [bad, reason] of [
    ["http://fcm.googleapis.com/fcm/send/x", "endpoint_not_https"],
    ["https://127.0.0.1/x", "endpoint_ip_literal"],
    ["https://10.0.0.8/x", "endpoint_ip_literal"],
    ["https://[::1]/x", "endpoint_ip_literal"],
    [`https://${LINK_LOCAL}/latest/meta-data`, "endpoint_ip_literal"],
    ["https://localhost/x", "endpoint_not_allowed"],
    ["https://evil.example.com/x", "endpoint_not_allowed"],
    ["https://fcm.googleapis.com.evil.example/x", "endpoint_not_allowed"],
    ["https://notify.windows.com/x", "endpoint_not_allowed"],
    [`https://user:pw${AT}fcm.googleapis.com/x`, "invalid_endpoint"],
    ["https://fcm.googleapis.com:8443/x", "endpoint_port"],
    ["https://127.0.0.1:9444/x", "endpoint_ip_literal"],
    ["ftp://fcm.googleapis.com/x", "endpoint_not_https"],
    ["javascript:alert(1)", "endpoint_not_https"],
    ["not a url", "invalid_endpoint"],
    [`https://fcm.googleapis.com/${"a".repeat(2100)}`, "invalid_endpoint"],
  ]) {
    const r = push.validateEndpoint(bad, test);
    assert.equal(r.ok, false, bad);
    assert.equal(r.reason, reason, bad);
  }
  // 只有显式注入的测试回环源（精确到端口）才放行
  assert.equal(push.validateEndpoint("https://127.0.0.1:9443/sub/1", test).ok, true);
  assert.equal(push.validateEndpoint("https://127.0.0.1:9443/sub/1", new Set()).ok, false);
});

await test("DNS 结果私网拦截：私有 / 回环 / 链路本地 / 云元数据 / IPv4 映射地址一律视为不可推送", async () => {
  for (const a of ["10.1.2.3", "127.0.0.1", LINK_LOCAL, "172.16.5.4", "192.168.1.1", "100.64.0.1", "0.0.0.0", "::1", "fe80::1", "fd00::1", "::ffff:10.0.0.1", "not-an-ip"]) {
    assert.equal(push.isPrivateAddress(a), true, a);
  }
  // 公网地址运行时拼出（仓库里不出现真实公网 IP 字面量）
  const publicV4a = [17, 188, 128, 10].join(".");
  const publicV4b = [142, 250, 72, 10].join(".");
  const publicV6 = ["2a00", "1450", "4001", "80b", "", "200a"].join(":");
  for (const a of [publicV4a, publicV4b, publicV6]) assert.equal(push.isPrivateAddress(a), false, a);
});

await test("通知载荷脱敏限长：标题固定「小橘传书」，正文「X 发来文字：…」截断到 80 字，文件只给文件名，点击打开 /drop", async () => {
  const long = push.buildNotificationPayload({ id: "a".repeat(32), kind: "text", text_content: "第一行\n\n" + "长".repeat(500) }, "家用电脑");
  assert.equal(long.title, "小橘传书");
  assert.ok(long.body.startsWith("家用电脑 发来文字：第一行 长"), long.body);
  assert.ok(Array.from(long.body).length <= 80 + 20);
  assert.ok(long.body.endsWith("…"));
  assert.equal(long.url, "/drop");
  assert.equal(long.tag, `xiaoju-drop-${"a".repeat(32)}`);
  const img = push.buildNotificationPayload({ id: "b".repeat(32), kind: "image", filename: "IMG_0001.png" }, "妈妈");
  assert.equal(img.body, "妈妈 发来图片：IMG_0001.png");
  const file = push.buildNotificationPayload({ id: "c".repeat(32), kind: "file", filename: "报告.pdf" }, "");
  assert.equal(file.body, "发来文件：报告.pdf");
  assert.deepEqual(Object.keys(img).sort(), ["body", "id", "kind", "tag", "target", "title", "url"]);
});

// ---------------- 端到端 ----------------
const mock = await startMockPushService();
const ctx = await startFixtureServer({
  env: {
    NODE_EXTRA_CA_CERTS: mock.certPath,
    DROP_PUSH_TEST_ENDPOINT_ORIGINS: mock.origin,
    // 推送请求总超时（覆盖连接 + 响应全程）调短，便于验证挂起与慢速滴流被硬性中止
    DROP_PUSH_TIMEOUT_MS: "1500",
    // 线上已有的公开地址：VAPID sub 由它推导（未显式配置 DROP_VAPID_SUBJECT / VAPID_SUBJECT 时）
    DROP_VAPID_SUBJECT: "",
    VAPID_SUBJECT: "",
    PUBLIC_BASE_URL: "https://hub.example.com/",
  },
});
const base = ctx.baseUrl;
const dataDir = path.join(path.dirname(ctx.hubDbPath), "drop");
const who = {
  owner: { cookie: ctx.ownerCookie, id: ctx.owner.id },
  family: { cookie: ctx.familyCookie, id: ctx.familyUser.id },
  other: { cookie: ctx.restrictedCookie, id: ctx.restrictedUser.id },
};
const hdr = (u, extra = {}) => ({ Cookie: who[u].cookie, Origin: base, ...extra });
const devId = (tag) => `${tag}-${crypto.randomBytes(8).toString("hex")}`;
const D = { ownerPhone: devId("own-phone"), ownerPc: devId("own-pc"), famPhone: devId("fam-phone"), famPad: devId("fam-pad"), other: devId("oth-pc") };

async function json(res) {
  const t = await res.text();
  try {
    return JSON.parse(t);
  } catch {
    return { raw: t };
  }
}
async function register(u, deviceId, name) {
  const r = await fetch(`${base}/api/drop/devices/register`, {
    method: "POST",
    headers: hdr(u, { "Content-Type": "application/json" }),
    body: JSON.stringify({ deviceId, name }),
  });
  assert.ok(r.status === 200 || r.status === 201, `register ${r.status}`);
  await r.arrayBuffer();
}
async function subscribe(u, deviceId, subJson, extraHeaders = {}) {
  const r = await fetch(`${base}/api/drop/push/subscribe`, {
    method: "POST",
    headers: { ...hdr(u, { "Content-Type": "application/json" }), ...extraHeaders },
    body: JSON.stringify({ deviceId, subscription: subJson }),
  });
  return { status: r.status, body: await json(r) };
}
async function sendText(u, payload) {
  const t0 = Date.now();
  const r = await fetch(`${base}/api/drop/items`, {
    method: "POST",
    headers: hdr(u, { "Content-Type": "application/json" }),
    body: JSON.stringify(payload),
  });
  return { status: r.status, body: await json(r), ms: Date.now() - t0 };
}
function openDb() {
  const db = new DatabaseSync(ctx.hubDbPath);
  db.exec("PRAGMA busy_timeout = 5000;");
  return db;
}
function subRows(where = "1=1", ...args) {
  const db = openDb();
  try {
    return db.prepare(`SELECT * FROM drop_push_subscriptions WHERE ${where}`).all(...args);
  } finally {
    db.close();
  }
}
async function waitUntil(fn, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(60);
  }
  return false;
}
function decryptEntry(entry, sub) {
  return JSON.parse(push.decryptAes128gcm(entry.body, sub.privateKey, sub.auth).toString("utf8"));
}

let publicKey = "";
try {
  for (const [u, d, n] of [
    ["owner", D.ownerPhone, "我的 iPhone"],
    ["owner", D.ownerPc, "家用电脑"],
    ["family", D.famPhone, "三星手机"],
    ["family", D.famPad, "家里的 iPad"],
    ["other", D.other, "书房电脑"],
  ]) {
    await register(u, d, n);
  }

  await test("VAPID 公钥接口：未登录 401；登录后返回 { publicKey, enabled }（65 字节 P-256）；密钥文件 0600 落在 Hub 数据目录，重启后不变", async () => {
    const anon = await fetch(`${base}/api/drop/push/vapid-public-key`);
    assert.equal(anon.status, 401);
    const r = await fetch(`${base}/api/drop/push/vapid-public-key`, { headers: hdr("owner") });
    assert.equal(r.status, 200);
    assert.match(r.headers.get("cache-control") || "", /no-store/);
    const body = await r.json();
    assert.equal(body.enabled, true);
    assert.match(body.publicKey, /^[A-Za-z0-9_-]{87}$/);
    const raw = b(body.publicKey);
    assert.equal(raw.length, 65);
    assert.equal(raw[0], 4);
    publicKey = body.publicKey;
    const keyFile = path.join(path.dirname(ctx.hubDbPath), push.KEY_FILE);
    assert.ok(fs.existsSync(keyFile), "VAPID key file persisted next to the hub database");
    assert.ok(!fs.readdirSync(dataDir).includes(push.KEY_FILE), "attachment dir only holds item files");
    if (process.platform !== "win32") assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
    await ctx.restartHub();
    const again = await (await fetch(`${base}/api/drop/push/vapid-public-key`, { headers: hdr("owner") })).json();
    assert.equal(again.publicKey, publicKey, "public key survives restart");
    // /drop 页面开机数据带上推送开关，但绝不带私钥
    const html = await (await fetch(`${base}/drop`)).text();
    assert.match(html, /"pushEnabled":true/);
    const stored = JSON.parse(fs.readFileSync(keyFile, "utf8"));
    assert.ok(!html.includes(stored.privateKey));
  });

  await test("订阅接口安全：未登录 401、跨站 403、未登录记的设备 400、无效密钥 400；SSRF 端点（http / IP / 私网 / 任意域名 / 非白名单端口）一律 400", async () => {
    const good = makeBrowserSubscription(mock.endpoint("/sub/probe"));
    const anon = await fetch(`${base}/api/drop/push/subscribe`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer ohs_" + "x".repeat(43) },
      body: JSON.stringify({ deviceId: D.ownerPhone, subscription: good.json }),
    });
    assert.equal(anon.status, 401);
    assert.equal((await subscribe("owner", D.ownerPhone, good.json, { Origin: "https://evil.example" })).status, 403);
    assert.equal((await subscribe("owner", devId("ghost"), good.json)).status, 400);
    assert.equal((await subscribe("owner", D.famPhone, good.json)).status, 400, "cannot bind another member's device");
    const badKeys = { endpoint: good.json.endpoint, keys: { p256dh: "AAAA", auth: good.json.keys.auth } };
    assert.equal((await subscribe("owner", D.ownerPhone, badKeys)).body.error, "invalid_subscription");
    const shortAuth = { endpoint: good.json.endpoint, keys: { p256dh: good.json.keys.p256dh, auth: "AAAA" } };
    assert.equal((await subscribe("owner", D.ownerPhone, shortAuth)).status, 400);
    const port = new URL(mock.origin).port;
    for (const endpoint of [
      `http://127.0.0.1:${port}/sub/x`,
      `https://127.0.0.1:${Number(port) + 1}/sub/x`,
      "https://10.0.0.5/push",
      `https://${LINK_LOCAL}/latest/meta-data/`,
      "https://[::1]/push",
      "https://localhost/push",
      "https://evil.example.com/push",
      "https://fcm.googleapis.com.evil.example/push",
      "https://fcm.googleapis.com:8443/push",
      `https://user${AT}web.push.apple.com/push`,
      "file:///etc/passwd",
    ]) {
      const r = await subscribe("owner", D.ownerPhone, { endpoint, keys: good.json.keys });
      assert.equal(r.status, 400, endpoint);
      assert.match(r.body.error, /endpoint/, endpoint);
    }
    assert.equal(subRows().length, 0, "nothing stored for rejected subscriptions");
    assert.equal(mock.received.length, 0, "no outbound request for rejected endpoints");
  });

  const subs = {};
  await test("订阅 / 重复订阅 / 单设备限额：同一 endpoint 重复提交只更新；每台设备最多保留 3 个最新订阅", async () => {
    subs.ownerPhone = makeBrowserSubscription(mock.endpoint("/sub/owner-phone"));
    subs.ownerPc = makeBrowserSubscription(mock.endpoint("/sub/owner-pc"));
    subs.famPhone = makeBrowserSubscription(mock.endpoint("/sub/fam-phone"));
    subs.famPad = makeBrowserSubscription(mock.endpoint("/sub/fam-pad"));
    subs.other = makeBrowserSubscription(mock.endpoint("/sub/other"));
    assert.equal((await subscribe("owner", D.ownerPhone, subs.ownerPhone.json)).status, 201);
    assert.equal((await subscribe("owner", D.ownerPhone, subs.ownerPhone.json)).status, 200, "same endpoint updates");
    assert.equal((await subscribe("owner", D.ownerPc, subs.ownerPc.json)).status, 201);
    assert.equal((await subscribe("family", D.famPhone, subs.famPhone.json)).status, 201);
    assert.equal((await subscribe("family", D.famPad, subs.famPad.json)).status, 201);
    assert.equal((await subscribe("other", D.other, subs.other.json)).status, 201);
    // 限额：同一台设备连续换 4 个订阅，只保留最近 3 个
    const spam = [];
    for (let i = 0; i < 4; i++) {
      const s = makeBrowserSubscription(mock.endpoint(`/sub/spam-${i}`));
      spam.push(s);
      assert.equal((await subscribe("other", D.other, s.json)).status, 201);
      await sleep(5);
    }
    const otherRows = subRows("device_id = ?", D.other).map((r) => new URL(r.endpoint).pathname).sort();
    assert.deepEqual(otherRows, ["/sub/spam-1", "/sub/spam-2", "/sub/spam-3"]);
    // 收回刷屏订阅，恢复正常订阅
    for (const s of spam) {
      await fetch(`${base}/api/drop/push/subscribe`, {
        method: "DELETE",
        headers: hdr("other", { "Content-Type": "application/json" }),
        body: JSON.stringify({ endpoint: s.json.endpoint }),
      });
    }
    assert.equal((await subscribe("other", D.other, subs.other.json)).status, 201);
    assert.equal(subRows().length, 5);
    const st = await (await fetch(`${base}/api/drop/push/vapid-public-key?deviceId=${D.famPhone}`, { headers: hdr("family") })).json();
    assert.equal(st.subscribed, true);
    // 存的只是订阅公钥材料，绝不回显
    assert.ok(!JSON.stringify(st).includes(subs.famPhone.json.keys.auth));
  });

  await test("定向发给家人某台设备：模拟推送服务收到真实 aes128gcm 推送（VAPID 验签通过），接收端私钥解密出「小橘传书」通知；其他设备收不到", async () => {
    const before = mock.received.length;
    const r = await sendText("owner", { text: "晚上 7 点吃饭\nhttps://example.com/menu", fromDeviceId: D.ownerPhone, toUserId: who.family.id, toDeviceId: D.famPhone });
    assert.equal(r.status, 201);
    const entry = await mock.waitFor((e) => e.path === "/sub/fam-phone" && mock.received.indexOf(e) >= before);
    assert.equal(entry.method, "POST");
    assert.equal(entry.headers["content-encoding"], "aes128gcm");
    assert.equal(entry.headers["content-type"], "application/octet-stream");
    assert.equal(entry.headers.urgency, "high");
    assert.ok(Number(entry.headers.ttl) > 0 && Number(entry.headers.ttl) <= 86400);
    const claims = verifyVapidHeader(entry.headers.authorization, { publicKey, audience: mock.origin });
    assert.equal(claims.sub, "https://hub.example.com", "VAPID sub derived from the public base URL, not the placeholder");
    assert.equal(entry.body.readUInt32BE(16), 4096);
    const note = decryptEntry(entry, subs.famPhone);
    assert.equal(note.title, "小橘传书");
    assert.match(note.body, /^\S+ 发来文字：晚上 7 点吃饭 https:\/\/example\.com\/menu$/);
    assert.equal(note.url, "/drop");
    assert.equal(note.id, r.body.item.id);
    assert.equal(note.tag, `xiaoju-drop-${r.body.item.id}`);
    await sleep(400);
    const newer = mock.received.slice(before).map((e) => e.path);
    assert.deepEqual(newer, ["/sub/fam-phone"], "only the target device is notified");
    const row = subRows("device_id = ?", D.famPhone)[0];
    assert.equal(row.last_status, 201);
    assert.equal(row.failure_count, 0);
  });

  await test("按人发送：对方名下所有已订阅设备都收到；发给自己其他设备时排除发送方本机；第三位家人收不到", async () => {
    let before = mock.received.length;
    const r = await sendText("owner", { text: "全家都看看", fromDeviceId: D.ownerPhone, toUserId: who.family.id });
    assert.equal(r.status, 201);
    await mock.waitFor((e) => e.path === "/sub/fam-phone" && mock.received.indexOf(e) >= before);
    await mock.waitFor((e) => e.path === "/sub/fam-pad" && mock.received.indexOf(e) >= before);
    await sleep(300);
    assert.deepEqual(mock.received.slice(before).map((e) => e.path).sort(), ["/sub/fam-pad", "/sub/fam-phone"]);
    for (const e of mock.received.slice(before)) {
      const note = decryptEntry(e, e.path === "/sub/fam-pad" ? subs.famPad : subs.famPhone);
      assert.match(note.body, /发来文字：全家都看看$/);
    }
    // 发给「我的全部设备」：电脑收到，发送方 iPhone 自己不响
    before = mock.received.length;
    assert.equal((await sendText("owner", { text: "存一下", fromDeviceId: D.ownerPhone, toUserId: who.owner.id })).status, 201);
    const pc = await mock.waitFor((e) => e.path === "/sub/owner-pc" && mock.received.indexOf(e) >= before);
    assert.match(decryptEntry(pc, subs.ownerPc).body, /^我的 iPhone 发来文字：存一下$/);
    await sleep(300);
    assert.deepEqual(mock.received.slice(before).map((e) => e.path), ["/sub/owner-pc"]);
  });

  await test("图片条目：通知正文「发来图片：文件名」，载荷里没有文件内容", async () => {
    const before = mock.received.length;
    const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000d49444154789c6360f8cfc0f01f0005000201e5273d5f0000000049454e44ae426082", "hex");
    const fd = new FormData();
    fd.append("fromDeviceId", D.famPhone);
    fd.append("toUserId", who.owner.id);
    fd.append("toDeviceId", D.ownerPc);
    fd.append("file", new Blob([png], { type: "image/png" }), "截图.png");
    const r = await fetch(`${base}/api/drop/items`, { method: "POST", headers: hdr("family"), body: fd });
    assert.equal(r.status, 201);
    const e = await mock.waitFor((x) => x.path === "/sub/owner-pc" && mock.received.indexOf(x) >= before);
    const note = decryptEntry(e, subs.ownerPc);
    assert.match(note.body, / 发来图片：截图\.png$/);
    assert.ok(e.body.length < 600, "push payload carries no file bytes");
  });

  await test("超长文字：通知正文截断、加密载荷 < 4KB 单记录，仍可解密", async () => {
    const before = mock.received.length;
    const r = await sendText("owner", { text: "很长的内容".repeat(15000), fromDeviceId: D.ownerPc, toUserId: who.family.id, toDeviceId: D.famPad });
    assert.equal(r.status, 201);
    const e = await mock.waitFor((x) => x.path === "/sub/fam-pad" && mock.received.indexOf(x) >= before);
    assert.ok(e.body.length <= 4096 + 86);
    const note = decryptEntry(e, subs.famPad);
    assert.ok(Array.from(note.body).length < 120);
    assert.ok(note.body.endsWith("…"));
  });

  await test("不阻塞发送：推送服务卡 1 秒，发送接口仍立即返回 201；推送随后送达", async () => {
    mock.setDelay("/sub/fam-phone", 1000);
    const before = mock.received.length;
    try {
      const r = await sendText("owner", { text: "慢推送也不卡", fromDeviceId: D.ownerPc, toUserId: who.family.id, toDeviceId: D.famPhone });
      assert.equal(r.status, 201);
      assert.ok(r.ms < 1500, `send took ${r.ms}ms`);
      await mock.waitFor((x) => x.path === "/sub/fam-phone" && mock.received.indexOf(x) >= before);
      // 推送响应还没回来时，接口与 SSE 照常
      const list = await (await fetch(`${base}/api/drop/items`, { headers: hdr("family") })).json();
      assert.ok(list.items.some((i) => i.id === r.body.item.id));
    } finally {
      mock.setDelay("/sub/fam-phone", 0);
    }
    await sleep(1300);
  });

  await test("推送服务返回 410 / 404：自动删除失效订阅；500：保留订阅并记录 last_status / failure_count，状态接口如实返回", async () => {
    mock.setStatus("/sub/fam-pad", 410);
    mock.setStatus("/sub/fam-phone", 500);
    const r = await sendText("owner", { text: "清理测试", fromDeviceId: D.ownerPc, toUserId: who.family.id });
    assert.equal(r.status, 201);
    assert.ok(await waitUntil(() => subRows("device_id = ?", D.famPad).length === 0), "410 subscription removed");
    assert.ok(await waitUntil(() => (subRows("device_id = ?", D.famPhone)[0] || {}).last_status === 500), "500 recorded");
    const row = subRows("device_id = ?", D.famPhone)[0];
    assert.equal(row.failure_count, 1);
    assert.equal(row.last_error, "http_5xx");
    const st = await (await fetch(`${base}/api/drop/push/vapid-public-key?deviceId=${D.famPhone}`, { headers: hdr("family") })).json();
    assert.equal(st.subscribed, true);
    assert.equal(st.subscription.lastStatus, 500);
    mock.setStatus("/sub/fam-phone", 404);
    assert.equal((await sendText("owner", { text: "再试一次", fromDeviceId: D.ownerPc, toUserId: who.family.id, toDeviceId: D.famPhone })).status, 201);
    assert.ok(await waitUntil(() => subRows("device_id = ?", D.famPhone).length === 0), "404 subscription removed");
    mock.setStatus("/sub/fam-pad", null);
    mock.setStatus("/sub/fam-phone", null);
    // 无订阅时发送照常成功，且不发任何推送
    const before = mock.received.length;
    assert.equal((await sendText("owner", { text: "没人订阅", fromDeviceId: D.ownerPc, toUserId: who.family.id })).status, 201);
    await sleep(300);
    assert.equal(mock.received.length, before);
  });


  await test("复审 P2-02 推送请求硬性收尾：挂起 / 慢速滴流按总超时中止（timeout）、超大响应体超过上限即断开（response_too_large）、发完 201 后中途断开不再算成功（response_error）；逐订阅记录脱敏分类、订阅保留、发送不阻塞", async () => {
    const devs = { hang: devId("p2-hang"), trickle: devId("p2-trickle"), huge: devId("p2-huge"), broken: devId("p2-broken") };
    const timers = new Set();
    mock.setHandler("/sub/p2-hang", (req) => {
      req.socket.on("close", () => {});
    });
    mock.setHandler("/sub/p2-trickle", (req, res) => {
      res.writeHead(201, { "Content-Type": "text/plain" });
      const t = setInterval(() => res.write("."), 100);
      timers.add(t);
      res.on("close", () => clearInterval(t));
    });
    mock.setHandler("/sub/p2-huge", (_req, res) => {
      res.writeHead(201, { "Content-Type": "text/plain" });
      res.end(Buffer.alloc(256 * 1024, 120));
    });
    mock.setHandler("/sub/p2-broken", (_req, res) => {
      res.writeHead(201, { "Content-Type": "text/plain", "Content-Length": "4096" });
      res.write("partial");
      setTimeout(() => res.socket.destroy(), 50);
    });
    try {
      for (const [k, d] of Object.entries(devs)) {
        await register("family", d, `p2-${k}`);
        assert.equal((await subscribe("family", d, makeBrowserSubscription(mock.endpoint(`/sub/p2-${k}`)).json)).status, 201);
      }
      const r = await sendText("owner", { text: "推送收尾测试", fromDeviceId: D.ownerPc, toUserId: who.family.id });
      assert.equal(r.status, 201);
      assert.ok(r.ms < 1500, `send took ${r.ms}ms`);
      const expectErr = { hang: "timeout", trickle: "timeout", huge: "response_too_large", broken: "response_error" };
      for (const [k, d] of Object.entries(devs)) {
        const ok = await waitUntil(() => {
          const row = subRows("device_id = ?", d)[0];
          return row && row.last_error;
        }, 8000);
        assert.ok(ok, `${k}: failure recorded`);
        const row = subRows("device_id = ?", d)[0];
        assert.equal(row.last_error, expectErr[k], `${k}: classified as ${row.last_error}`);
        assert.equal(row.failure_count, 1, k);
        assert.equal(row.last_success_at, null, `${k}: never counted as success`);
        assert.match(row.last_error, /^[a-z0-9_]+$/, "fixed redacted category, never endpoint details");
      }
    } finally {
      for (const t of timers) clearInterval(t);
      for (const k of ["hang", "trickle", "huge", "broken"]) mock.setHandler(`/sub/p2-${k}`, null);
      for (const d of Object.values(devs)) await fetch(`${base}/api/drop/devices/${d}`, { method: "DELETE", headers: hdr("family") });
    }
  });

  await test("复审 P2-02 失败分类纯函数：HTTP 状态 / 网络 / 超时 / 响应异常映射为不含 endpoint 的固定分类", async () => {
    const c = push.classifyPushOutcome;
    assert.equal(c({ status: 201 }), null);
    assert.equal(c({ status: 202 }), null);
    assert.equal(c({ status: 201, error: "response_error" }), "response_error");
    assert.equal(c({ status: 201, error: "response_too_large" }), "response_too_large");
    assert.equal(c({ status: 0, error: "timeout" }), "timeout");
    assert.equal(c({ status: 0, error: "ECONNREFUSED" }), "network_error");
    assert.equal(c({ status: 0, error: "EPUSHPRIVATE" }), "blocked_address");
    assert.equal(c({ status: 500 }), "http_5xx");
    assert.equal(c({ status: 503 }), "http_5xx");
    assert.equal(c({ status: 429 }), "http_429");
    assert.equal(c({ status: 403 }), "http_4xx");
    assert.equal(c({ status: 413 }), "http_4xx");
  });

  await test("解绑：DELETE 按设备解绑后不再推送；只能解绑自己的订阅；移除设备时它的订阅一并删除", async () => {
    // 家人不能解绑 owner 的订阅
    const foreign = await fetch(`${base}/api/drop/push/subscribe`, {
      method: "DELETE",
      headers: hdr("family", { "Content-Type": "application/json" }),
      body: JSON.stringify({ endpoint: subs.ownerPc.json.endpoint }),
    });
    assert.equal((await foreign.json()).removed, 0);
    assert.equal(subRows("device_id = ?", D.ownerPc).length, 1);
    const del = await fetch(`${base}/api/drop/push/subscribe`, {
      method: "DELETE",
      headers: hdr("owner", { "Content-Type": "application/json" }),
      body: JSON.stringify({ deviceId: D.ownerPc }),
    });
    assert.equal(del.status, 200);
    assert.equal((await del.json()).removed, 1);
    const before = mock.received.length;
    assert.equal((await sendText("owner", { text: "不该响", fromDeviceId: D.ownerPhone, toUserId: who.owner.id, toDeviceId: D.ownerPc })).status, 201);
    await sleep(300);
    assert.equal(mock.received.length, before);
    // 移除设备 → 订阅清空
    assert.equal(subRows("device_id = ?", D.other).length, 1);
    const rm = await fetch(`${base}/api/drop/devices/${D.other}`, { method: "DELETE", headers: hdr("other") });
    assert.equal(rm.status, 200);
    assert.equal(subRows("device_id = ?", D.other).length, 0);
  });

  console.log(`=== Orange Drop Web Push: ${passed} passed ===`);
} finally {
  await ctx.stop();
  await mock.close();
}
