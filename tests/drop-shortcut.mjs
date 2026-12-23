/**
 * Gate 3：小橘传书 × iOS 快捷指令（系统分享菜单直发）。
 * - 专属密钥生成 / 轮换 / 撤销，只存 sha256 哈希、明文只返回一次，数据库文件里搜不到明文；
 * - 权限硬隔离：密钥只能调用 /api/drop/shortcut/targets 与 /send，访问照片、相册、设置、管理、收件列表、
 *   删除、设备、实时流、推送与密钥管理本身全部 401 / 403；
 * - /targets 扁平输出（targets / labels / byLabel，我的设备 → 家人设备 → 家人）；
 * - /send 覆盖 JSON 文字 / 网址、multipart 图片 / 文件 / 纯文字、原始二进制（百分号与 UTF-8 请求头）、50 MB 越界、
 *   目标不存在 / 未选择，并同样触发 SSE 实时投递与 Web Push 锁屏通知（排除发送方本机）。
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { REPO_ROOT, startFixtureServer } from "./fixture-server.mjs";
import { makeBrowserSubscription, startMockPushService, verifyVapidHeader } from "./drop-push-mock.mjs";

console.log("=== Gate 3: Xiaoju Drop iOS Shortcuts (Bearer-scoped share-sheet endpoints) ===");

const require = createRequire(import.meta.url);
const push = require(path.join(REPO_ROOT, "family-hub", "drop-push.js"));
const MB = 1024 * 1024;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010806000000" +
    "1f15c4890000000d49444154789c6360f8cfc0f01f0005000201" +
    "e5273d5f0000000049454e44ae426082",
  "hex"
);

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  [PASS] ${name}`);
}

const mock = await startMockPushService();
const ctx = await startFixtureServer({
  env: {
    NODE_EXTRA_CA_CERTS: mock.certPath,
    DROP_PUSH_TEST_ENDPOINT_ORIGINS: mock.origin,
    DROP_SSE_HEARTBEAT_MS: "800",
    // 走旧变量名：新变量显式置空，宿主环境里的 DROP_SHORTCUT_ICLOUD_URL 不会干扰
    DROP_SHORTCUT_ICLOUD_URL: "",
    ORANGE_HUB_IOS_SHORTCUT_ICLOUD_URL: "https://www.icloud.com/shortcuts/0123456789abcdef0123456789abcdef",
  },
});
const base = ctx.baseUrl;
const who = {
  owner: { cookie: ctx.ownerCookie, id: ctx.owner.id },
  family: { cookie: ctx.familyCookie, id: ctx.familyUser.id },
  other: { cookie: ctx.restrictedCookie, id: ctx.restrictedUser.id },
};
const hdr = (u, extra = {}) => ({ Cookie: who[u].cookie, Origin: base, ...extra });
const devId = (tag) => `${tag}-${crypto.randomBytes(8).toString("hex")}`;
const D = { iphone: devId("own-iphone"), pc: devId("own-pc"), famPhone: devId("fam-phone"), otherPc: devId("oth-pc") };
const bearer = (t) => ({ Authorization: `Bearer ${t}` });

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
  assert.ok(r.status === 200 || r.status === 201);
  await r.arrayBuffer();
}
async function tokenApi(u, method, body, extra = {}) {
  const r = await fetch(`${base}/api/drop/shortcut/token`, {
    method,
    headers: hdr(u, { "Content-Type": "application/json", ...extra }),
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, headers: r.headers, body: await json(r) };
}
async function targets(token) {
  const r = await fetch(`${base}/api/drop/shortcut/targets`, { headers: bearer(token) });
  return { status: r.status, headers: r.headers, body: await json(r) };
}
async function sendJson(token, body) {
  const r = await fetch(`${base}/api/drop/shortcut/send`, {
    method: "POST",
    headers: { ...bearer(token), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: await json(r) };
}
async function sendForm(token, fields, file) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  if (file) fd.append("file", new Blob([file.buf], { type: file.type }), file.name);
  const r = await fetch(`${base}/api/drop/shortcut/send`, { method: "POST", headers: bearer(token), body: fd });
  return { status: r.status, body: await json(r) };
}
// 原始二进制直传；headers 可含 latin1 形式的 UTF-8 字节（快捷指令直接写中文请求头的真实情况）
function sendRaw(token, buf, headers, { chunked = false } = {}) {
  return new Promise((resolve, reject) => {
    const h = { ...bearer(token), ...headers };
    if (chunked) h["Transfer-Encoding"] = "chunked";
    else h["Content-Length"] = String(buf.length);
    const req = http.request(`${base}/api/drop/shortcut/send`, { method: "POST", headers: h }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode, body: body ? JSON.parse(body) : {} }));
    });
    req.on("error", (err) => (err.code === "ECONNRESET" || err.code === "EPIPE" ? resolve({ status: 0, error: err.code }) : reject(err)));
    if (chunked) {
      let sent = 0;
      const chunk = Buffer.alloc(MB, 3);
      (function pump() {
        while (sent < buf.length) {
          const n = Math.min(chunk.length, buf.length - sent);
          sent += n;
          if (!req.write(chunk.subarray(0, n))) return req.once("drain", pump);
        }
        req.end();
      })();
    } else {
      req.end(buf);
    }
  });
}
function openDb() {
  const db = new DatabaseSync(ctx.hubDbPath);
  db.exec("PRAGMA busy_timeout = 5000;");
  return db;
}
function openSse(cookie, deviceId) {
  return new Promise((resolve, reject) => {
    const events = [];
    const waiters = [];
    const req = http.get(`${base}/api/drop/events?deviceId=${encodeURIComponent(deviceId)}`, { headers: { Accept: "text/event-stream", Cookie: cookie } }, (res) => {
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let ev = "message";
          const data = [];
          for (const line of block.split("\n")) {
            if (line.startsWith("event:")) ev = line.slice(6).trim();
            else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
          }
          if (!data.length) continue;
          const e = { event: ev, data: JSON.parse(data.join("\n")) };
          events.push(e);
          for (const w of [...waiters]) if (w.pred(e)) waiters.splice(waiters.indexOf(w), 1) && w.ok(e);
        }
      });
      resolve({
        status: res.statusCode,
        waitFor(pred, ms = 4000) {
          const hit = events.find(pred);
          if (hit) return Promise.resolve(hit);
          return new Promise((ok, fail) => {
            const w = { pred, ok };
            waiters.push(w);
            setTimeout(() => {
              if (waiters.includes(w)) {
                waiters.splice(waiters.indexOf(w), 1);
                fail(new Error("SSE wait timeout"));
              }
            }, ms);
          });
        },
        close: () => req.destroy(),
      });
    });
    req.on("error", (e) => (e.code === "ECONNRESET" ? null : reject(e)));
  });
}

let token = "";
const subs = {};
let pushKey = "";
try {
  for (const [u, d, n] of [
    ["owner", D.iphone, "我的 iPhone"],
    ["owner", D.pc, "家用电脑"],
    ["family", D.famPhone, "三星手机"],
    ["other", D.otherPc, "书房电脑"],
  ]) {
    await register(u, d, n);
  }

  await test("一键添加：未配置即用内置通用模板；自定义合法链接优先（新旧变量名）；off / none / disabled 显式关闭；非法网址一律拒绝且不回落默认；请求头 UTF-8 / 百分号解码", async () => {
    const sc = require(path.join(REPO_ROOT, "family-hub", "drop-shortcut.js"));
    const DEFAULT = "https://www.icloud.com/shortcuts/2e0f98106369451ab1f65b9917c94e91";
    const CUSTOM = "https://www.icloud.com/shortcuts/0123456789abcdef0123456789abcdef";
    assert.equal(sc.DEFAULT_ICLOUD_URL, DEFAULT);
    // 开箱即用：未设置 / 留空（docker compose 的 ${VAR:-} 会传空串）/ 只有空白 → 内置通用模板
    for (const env of [undefined, {}, { DROP_SHORTCUT_ICLOUD_URL: "" }, { ORANGE_HUB_IOS_SHORTCUT_ICLOUD_URL: "" }, { DROP_SHORTCUT_ICLOUD_URL: "  ", ORANGE_HUB_IOS_SHORTCUT_ICLOUD_URL: "" }]) {
      assert.equal(sc.icloudShortcutUrl(env), DEFAULT, JSON.stringify(env));
      assert.equal(sc.resolveShortcutUrl(env).source, "default");
    }
    // 自定义合法链接优先；新名 DROP_SHORTCUT_ICLOUD_URL 优先于旧名
    assert.equal(sc.icloudShortcutUrl({ DROP_SHORTCUT_ICLOUD_URL: CUSTOM }), CUSTOM);
    assert.equal(sc.icloudShortcutUrl({ ORANGE_HUB_IOS_SHORTCUT_ICLOUD_URL: CUSTOM }), CUSTOM);
    assert.equal(sc.icloudShortcutUrl({ DROP_SHORTCUT_ICLOUD_URL: ` ${CUSTOM}/ ` }), `${CUSTOM}/`);
    assert.equal(sc.icloudShortcutUrl({ DROP_SHORTCUT_ICLOUD_URL: CUSTOM, ORANGE_HUB_IOS_SHORTCUT_ICLOUD_URL: DEFAULT }), CUSTOM);
    assert.equal(sc.resolveShortcutUrl({ DROP_SHORTCUT_ICLOUD_URL: CUSTOM }).source, "custom");
    // 显式关闭：不显示一键添加
    for (const off of ["off", "none", "disabled", "OFF", " Disabled ", "false", "0"]) {
      assert.equal(sc.icloudShortcutUrl({ DROP_SHORTCUT_ICLOUD_URL: off }), "", off);
      assert.equal(sc.icloudShortcutUrl({ ORANGE_HUB_IOS_SHORTCUT_ICLOUD_URL: off }), "", off);
      assert.equal(sc.resolveShortcutUrl({ DROP_SHORTCUT_ICLOUD_URL: off }).source, "disabled");
    }
    // 非法网址严格拒绝：既不放行，也不静默回落到默认模板
    for (const bad of [
      "http://www.icloud.com/shortcuts/0123456789abcdef",
      "https://evil.example/shortcuts/0123456789abcdef",
      "https://www.icloud.com/shortcuts/../x",
      "javascript:alert(1)",
      "https://www.icloud.com.evil.example/shortcuts/0123456789abcdef",
      "https://www.icloud.com/shortcuts/0123456789abcdef?next=https://evil.example",
      "https://www.icloud.com/shortcuts/short",
      "https://icloud.com/shortcuts/0123456789abcdef",
      "offline",
    ]) {
      for (const key of ["DROP_SHORTCUT_ICLOUD_URL", "ORANGE_HUB_IOS_SHORTCUT_ICLOUD_URL"]) {
        assert.equal(sc.icloudShortcutUrl({ [key]: bad }), "", `${key}=${bad}`);
        assert.equal(sc.resolveShortcutUrl({ [key]: bad }).source, "invalid", `${key}=${bad}`);
      }
    }
    // 新名非法时也不偷偷改用旧名或默认值
    assert.equal(sc.icloudShortcutUrl({ DROP_SHORTCUT_ICLOUD_URL: "https://evil.example/shortcuts/0123456789abcdef", ORANGE_HUB_IOS_SHORTCUT_ICLOUD_URL: CUSTOM }), "");
    // 安装后对外暴露的就是解析结果；非法配置只记一条不含取值的警告
    const warns = [];
    const origWarn = console.warn;
    console.warn = (...a) => warns.push(a.join(" "));
    try {
      const fakeApp = { get() {}, post() {}, delete() {} };
      assert.equal(sc.install(fakeApp, { wrap: (fn) => fn, env: {} }).shortcutUrl, DEFAULT);
      assert.equal(sc.install(fakeApp, { wrap: (fn) => fn, env: { DROP_SHORTCUT_ICLOUD_URL: CUSTOM } }).shortcutUrl, CUSTOM);
      assert.equal(sc.install(fakeApp, { wrap: (fn) => fn, env: { DROP_SHORTCUT_ICLOUD_URL: "none" } }).shortcutUrl, "");
      assert.deepEqual(warns, []);
      assert.equal(sc.install(fakeApp, { wrap: (fn) => fn, env: { DROP_SHORTCUT_ICLOUD_URL: "https://evil.example/x" } }).shortcutUrl, "");
      assert.equal(warns.length, 1);
      assert.ok(warns[0].includes("DROP_SHORTCUT_ICLOUD_URL") && !warns[0].includes("evil.example"), warns[0]);
    } finally {
      console.warn = origWarn;
    }
    assert.equal(sc.decodeHeaderText(encodeURIComponent("家用电脑")), "家用电脑");
    assert.equal(sc.decodeHeaderText(Buffer.from("三星手机", "utf8").toString("latin1")), "三星手机");
    assert.equal(sc.decodeHeaderText("Mac"), "Mac");
    assert.equal(sc.hashToken("ohs_x"), crypto.createHash("sha256").update("ohs_x").digest("hex"));
  });

  await test("密钥管理只认登录态：未登录 / 只带 Bearer 均 401，跨站 403，未登记设备 400；初始 hasToken=false", async () => {
    for (const method of ["GET", "POST", "DELETE"]) {
      const r = await fetch(`${base}/api/drop/shortcut/token`, {
        method,
        headers: { "Content-Type": "application/json", ...bearer("ohs_" + "a".repeat(43)) },
        body: method === "POST" ? JSON.stringify({ deviceId: D.iphone }) : undefined,
      });
      assert.equal(r.status, 401, method);
      assert.match(r.headers.get("cache-control") || "", /no-store/);
    }
    assert.equal((await tokenApi("owner", "POST", { deviceId: D.iphone }, { Origin: "https://evil.example" })).status, 403);
    assert.equal((await tokenApi("owner", "POST", { deviceId: devId("ghost") })).status, 400);
    assert.equal((await tokenApi("owner", "POST", { deviceId: D.famPhone })).status, 400, "cannot bind another member's device");
    const meta = await tokenApi("owner", "GET");
    assert.equal(meta.status, 200);
    assert.equal(meta.body.hasToken, false);
    assert.equal(meta.body.prefix, null);
    assert.equal(meta.body.shortcutUrl, "https://www.icloud.com/shortcuts/0123456789abcdef0123456789abcdef");
  });

  await test("生成：明文只在 POST 返回一次（ohs_ + 43 位）；GET 只有元数据；数据库只存 sha256 哈希，库文件里搜不到明文", async () => {
    const created = await tokenApi("owner", "POST", { deviceId: D.iphone });
    assert.equal(created.status, 201);
    assert.match(created.headers.get("cache-control") || "", /no-store/);
    token = created.body.token;
    assert.match(token, /^ohs_[A-Za-z0-9_-]{43}$/);
    assert.equal(created.body.prefix, token.slice(0, 8));
    assert.equal(created.body.hasToken, true);
    assert.equal(created.body.deviceName, "我的 iPhone");
    const meta = await tokenApi("owner", "GET");
    assert.equal(meta.body.hasToken, true);
    assert.equal(meta.body.prefix, token.slice(0, 8));
    assert.equal(typeof meta.body.createdAt, "number");
    assert.equal(meta.body.lastUsedAt, null);
    assert.ok(!("token" in meta.body), "GET never echoes plaintext");
    assert.ok(!JSON.stringify(meta.body).includes(token.slice(8)));
    const db = openDb();
    const row = db.prepare("SELECT * FROM drop_shortcut_tokens WHERE user_id = ?").get(who.owner.id);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    db.close();
    assert.equal(row.token_hash, crypto.createHash("sha256").update(token).digest("hex"));
    assert.equal(row.device_id, D.iphone);
    assert.ok(!Object.values(row).some((v) => String(v).includes(token.slice(8))), "no plaintext column");
    for (const f of [ctx.hubDbPath, `${ctx.hubDbPath}-wal`]) {
      if (fs.existsSync(f)) assert.ok(!fs.readFileSync(f).includes(Buffer.from(token.slice(8))), `${path.basename(f)} contains plaintext token`);
    }
    // 其他家人看不到我的密钥状态
    assert.equal((await tokenApi("family", "GET")).body.hasToken, false);
  });

  await test("权限硬隔离：持快捷指令密钥访问照片 / 相册 / 设置 / 管理 / 收件列表 / 删除 / 设备 / 实时流 / 推送 / 密钥管理全部拒绝", async () => {
    // 先用登录态造一条发给 iPhone 的条目，确认拿着密钥既不能看也不能删
    const seed = await fetch(`${base}/api/drop/items`, {
      method: "POST",
      headers: hdr("owner", { "Content-Type": "application/json" }),
      body: JSON.stringify({ text: "只能用登录态看", fromDeviceId: D.pc, toUserId: who.owner.id, toDeviceId: D.iphone }),
    });
    const seedId = (await seed.json()).item.id;
    const strictly401 = [
      ["GET", "/api/drop/items"],
      ["GET", `/api/drop/items?device=${D.iphone}`],
      ["GET", `/api/drop/items/${seedId}/content`],
      ["DELETE", `/api/drop/items/${seedId}`],
      ["POST", "/api/drop/items"],
      ["GET", "/api/drop/devices"],
      ["POST", "/api/drop/devices/register"],
      ["DELETE", `/api/drop/devices/${D.pc}`],
      ["GET", `/api/drop/events?deviceId=${D.iphone}`],
      ["GET", "/api/drop/shortcut/token"],
      ["POST", "/api/drop/shortcut/token"],
      ["DELETE", "/api/drop/shortcut/token"],
      ["GET", "/api/drop/push/vapid-public-key"],
      ["POST", "/api/drop/push/subscribe"],
      ["DELETE", "/api/drop/push/subscribe"],
      ["GET", "/api/family/mine"],
      ["GET", "/api/family/photos/timeline"],
      ["GET", "/api/family/photos/albums"],
      ["GET", "/api/family/photos/settings/duplicate-threshold"],
      ["GET", "/api/family/notifications/config"],
      ["GET", "/api/family/notifications/inbox"],
    ];
    for (const [method, ep] of strictly401) {
      const res = await fetch(`${base}${ep}`, {
        method,
        headers: { ...bearer(token), "Content-Type": "application/json" },
        body: method === "POST" ? JSON.stringify({ deviceId: D.iphone, text: "x", toUserId: who.owner.id }) : undefined,
      });
      assert.ok(res.status === 401 || res.status === 403, `${method} ${ep} -> ${res.status}`);
      await res.arrayBuffer();
    }
    // 公开的「我是谁」接口：带密钥也只是匿名身份，拿不到任何账号信息
    const me = await (await fetch(`${base}/api/family/me`, { headers: bearer(token) })).json();
    assert.equal(me.authenticated, false);
    assert.ok(!("user" in me));
    // Pingvin 侧路径在 family-hub 不存在：同样绝不可能 2xx
    for (const ep of ["/api/photos", "/api/albums", "/api/settings", "/api/admin/users", "/api/admin/config", "/api/users/me"]) {
      const res = await fetch(`${base}${ep}`, { headers: bearer(token) });
      assert.ok([401, 403, 404].includes(res.status), `${ep} -> ${res.status}`);
      await res.arrayBuffer();
    }
    // 条目仍在，未被删除
    const still = await (await fetch(`${base}/api/drop/items?device=${D.iphone}`, { headers: hdr("owner") })).json();
    assert.ok(still.items.some((i) => i.id === seedId));
    // 反过来：快捷指令端点不认登录态 Cookie，只认 Bearer
    const cookieOnly = await fetch(`${base}/api/drop/shortcut/targets`, { headers: hdr("owner") });
    assert.equal(cookieOnly.status, 401);
    assert.match(cookieOnly.headers.get("www-authenticate") || "", /^Bearer /);
    for (const bad of ["", "Bearer", `Basic ${token}`, `Bearer ${token}x`, `Bearer ${token.slice(0, -1)}`, `Bearer ohs_${"A".repeat(43)}`, `Bearer ${token} extra`]) {
      const r = await fetch(`${base}/api/drop/shortcut/targets`, { headers: bad ? { Authorization: bad } : {} });
      assert.equal(r.status, 401, JSON.stringify(bad));
      await r.arrayBuffer();
    }
  });

  await test("/targets 扁平列表：targets / labels / byLabel，我的设备 → 家人设备 → 家人，排除密钥绑定的本机，标签唯一友好", async () => {
    const r = await targets(token);
    assert.equal(r.status, 200);
    assert.match(r.headers.get("cache-control") || "", /no-store/);
    const t = r.body;
    assert.equal(t.ok, true);
    assert.equal(t.from.deviceName, "我的 iPhone");
    const groups = t.targets.map((x) => x.group);
    const firstFamily = groups.indexOf("family-device");
    const firstPerson = groups.indexOf("family");
    assert.ok(groups.lastIndexOf("my-device") < firstFamily && groups.lastIndexOf("family-device") < firstPerson, groups.join(","));
    const labels = t.targets.map((x) => x.label);
    assert.deepEqual(t.labels, labels);
    assert.equal(new Set(labels).size, labels.length, "labels unique");
    assert.equal(labels[0], "家用电脑");
    assert.ok(labels.some((l) => /^\S+ 的 三星手机$/.test(l)), labels.join(" / "));
    assert.ok(labels.some((l) => /^\S+ 的 书房电脑$/.test(l)));
    assert.ok(!labels.some((l) => l.includes("我的 iPhone")), "bound device excluded");
    for (const x of t.targets) assert.equal(t.byLabel[x.label], x.key);
    assert.equal(t.count, t.targets.length);
    assert.ok(t.targets.filter((x) => x.group === "family").length >= 2, "family members listed (send to all their devices)");
    // 使用即记录最近使用时间
    const meta = await tokenApi("owner", "GET");
    assert.equal(typeof meta.body.lastUsedAt, "number");
  });

  await test("推送准备：家用电脑、三星手机与 iPhone 本机都订阅锁屏通知", async () => {
    pushKey = (await (await fetch(`${base}/api/drop/push/vapid-public-key`, { headers: hdr("owner") })).json()).publicKey;
    for (const [u, d, p] of [
      ["owner", D.pc, "/s/pc"],
      ["owner", D.iphone, "/s/iphone"],
      ["family", D.famPhone, "/s/fam"],
    ]) {
      subs[d] = makeBrowserSubscription(mock.endpoint(p));
      const r = await fetch(`${base}/api/drop/push/subscribe`, {
        method: "POST",
        headers: hdr(u, { "Content-Type": "application/json" }),
        body: JSON.stringify({ deviceId: d, subscription: subs[d].json }),
      });
      assert.equal(r.status, 201);
    }
  });

  await test("/send JSON 文字（按标签选目标）：201 { ok, id, targetLabel, message }；电脑 SSE 实时收到、锁屏推送可解密，iPhone 本机不响", async () => {
    const sse = await openSse(who.owner.cookie, D.pc);
    assert.equal(sse.status, 200);
    const before = mock.received.length;
    const r = await sendJson(token, { target: "家用电脑", text: "从 iPhone 分享菜单发来" });
    assert.equal(r.status, 201);
    assert.deepEqual(Object.keys(r.body).sort(), ["id", "kind", "message", "ok", "targetLabel"]);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.kind, "text");
    assert.equal(r.body.targetLabel, "家用电脑");
    assert.equal(r.body.message, "已发给 家用电脑");
    const ev = await sse.waitFor((e) => e.event === "drop" && e.data.id === r.body.id);
    assert.equal(ev.data.text, "从 iPhone 分享菜单发来");
    assert.equal(ev.data.from.deviceId, D.iphone, "sent from the bound iPhone");
    assert.equal(ev.data.to.deviceId, D.pc);
    assert.equal(ev.data.toThisDevice, true);
    sse.close();
    const pushed = await mock.waitFor((e) => e.path === "/s/pc" && mock.received.indexOf(e) >= before);
    verifyVapidHeader(pushed.headers.authorization, { publicKey: pushKey, audience: mock.origin });
    const note = JSON.parse(push.decryptAes128gcm(pushed.body, subs[D.pc].privateKey, subs[D.pc].auth).toString("utf8"));
    assert.equal(note.title, "小橘传书");
    assert.equal(note.body, "我的 iPhone 发来文字：从 iPhone 分享菜单发来");
    await sleep(300);
    assert.deepEqual(mock.received.slice(before).map((e) => e.path), ["/s/pc"], "sender iPhone excluded");
  });

  await test("/send JSON：只有 url 发网址；text + url 合并；按 key 选家人；目标不存在 404、多目标却未选 400、空内容 400，均带 ok:false", async () => {
    const t = (await targets(token)).body;
    const famKey = t.targets.find((x) => x.group === "family-device" && x.label.endsWith("三星手机")).key;
    const before = mock.received.length;
    const u = await sendJson(token, { target: famKey, url: "https://example.com/article" });
    assert.equal(u.status, 201);
    const famItems = await (await fetch(`${base}/api/drop/items`, { headers: hdr("family") })).json();
    assert.equal(famItems.items.find((i) => i.id === u.body.id).text, "https://example.com/article");
    const pushed = await mock.waitFor((e) => e.path === "/s/fam" && mock.received.indexOf(e) >= before);
    assert.match(JSON.parse(push.decryptAes128gcm(pushed.body, subs[D.famPhone].privateKey, subs[D.famPhone].auth)).body, /发来文字：https:\/\/example\.com\/article$/);
    const both = await sendJson(token, { target: "家用电脑", text: "好文章", url: "https://example.com/a" });
    assert.equal(both.status, 201);
    const mine = await (await fetch(`${base}/api/drop/items?device=${D.pc}`, { headers: hdr("owner") })).json();
    assert.equal(mine.items.find((i) => i.id === both.body.id).text, "好文章\nhttps://example.com/a");
    const personKey = t.targets.find((x) => x.group === "family" && x.key === `user:${who.family.id}`);
    assert.ok(personKey, "family member target exists");
    const p = await sendJson(token, { target: personKey.label, text: "发给 TA 全部设备" });
    assert.equal(p.status, 201);
    const nf = await sendJson(token, { target: "不存在的设备", text: "x" });
    assert.equal(nf.status, 404);
    assert.equal(nf.body.ok, false);
    assert.equal(nf.body.error, "target_not_found");
    const missing = await sendJson(token, { text: "x" });
    assert.equal(missing.status, 400);
    assert.equal(missing.body.error, "invalid_target");
    const empty = await sendJson(token, { target: "家用电脑", text: "   " });
    assert.equal(empty.status, 400);
    assert.equal(empty.body.ok, false);
  });

  await test("/send multipart（快捷指令「表单」）：PNG 识别为图片、PDF 按文件保留中文名、只有 text 字段按文字发送", async () => {
    const before = mock.received.length;
    const img = await sendForm(token, { target: "家用电脑" }, { buf: PNG, type: "image/png", name: "IMG_0001.PNG" });
    assert.equal(img.status, 201);
    assert.equal(img.body.kind, "image");
    assert.equal(img.body.message, "已发给 家用电脑");
    const content = await fetch(`${base}/api/drop/items/${img.body.id}/content`, { headers: hdr("owner") });
    assert.equal(content.headers.get("content-type"), "image/png");
    assert.ok(Buffer.from(await content.arrayBuffer()).equals(PNG));
    const pushed = await mock.waitFor((e) => e.path === "/s/pc" && mock.received.indexOf(e) >= before);
    assert.equal(JSON.parse(push.decryptAes128gcm(pushed.body, subs[D.pc].privateKey, subs[D.pc].auth)).body, "我的 iPhone 发来图片：IMG_0001.PNG");
    const pdf = Buffer.concat([Buffer.from("%PDF-1.4\n"), crypto.randomBytes(2048)]);
    const f = await sendForm(token, { target: "家用电脑" }, { buf: pdf, type: "application/pdf", name: "体检报告.pdf" });
    assert.equal(f.status, 201);
    assert.equal(f.body.kind, "file");
    const list = await (await fetch(`${base}/api/drop/items?device=${D.pc}`, { headers: hdr("owner") })).json();
    const it = list.items.find((i) => i.id === f.body.id);
    assert.equal(it.filename, "体检报告.pdf");
    assert.equal(it.size, pdf.length);
    const txt = await sendForm(token, { target: "家用电脑", text: "表单里的文字", url: "https://example.com/x" });
    assert.equal(txt.status, 201);
    assert.equal(txt.body.kind, "text");
    const wrong = await sendForm(token, { target: "不存在" }, { buf: PNG, type: "image/png", name: "a.png" });
    assert.equal(wrong.status, 404);
  });

  await test("/send 原始二进制（快捷指令「文件」直传）：X-Drop-Target 支持百分号编码与 UTF-8 原始字节，X-Drop-Filename 保留中文名；text/plain 请求体按文字", async () => {
    const pct = await sendRaw(token, PNG, {
      "Content-Type": "image/png",
      "X-Drop-Target": encodeURIComponent("家用电脑"),
      "X-Drop-Filename": encodeURIComponent("屏幕截图.png"),
    });
    assert.equal(pct.status, 201, JSON.stringify(pct.body));
    assert.equal(pct.body.kind, "image");
    assert.equal(pct.body.targetLabel, "家用电脑");
    const utf8 = await sendRaw(token, Buffer.from("raw file body"), {
      "Content-Type": "application/octet-stream",
      "X-Drop-Target": Buffer.from("家用电脑", "utf8").toString("latin1"),
      "X-Drop-Filename": Buffer.from("笔记.txt", "utf8").toString("latin1"),
    });
    assert.equal(utf8.status, 201, JSON.stringify(utf8.body));
    assert.equal(utf8.body.kind, "file");
    const list = await (await fetch(`${base}/api/drop/items?device=${D.pc}`, { headers: hdr("owner") })).json();
    assert.equal(list.items.find((i) => i.id === pct.body.id).filename, "屏幕截图.png");
    assert.equal(list.items.find((i) => i.id === utf8.body.id).filename, "笔记.txt");
    const plain = await sendRaw(token, Buffer.from("纯文本请求体"), { "Content-Type": "text/plain; charset=utf-8", "X-Drop-Target": encodeURIComponent("家用电脑") });
    assert.equal(plain.status, 201);
    assert.equal(plain.body.kind, "text");
    const noTarget = await sendRaw(token, PNG, { "Content-Type": "image/png" });
    assert.equal(noTarget.status, 400);
    assert.equal(noTarget.body.error, "invalid_target");
    const q = await new Promise((resolve) => {
      const req = http.request(`${base}/api/drop/shortcut/send?target=${encodeURIComponent("家用电脑")}&filename=q.png`, {
        method: "POST",
        headers: { ...bearer(token), "Content-Type": "image/png", "Content-Length": String(PNG.length) },
      }, (res) => {
        let b = "";
        res.on("data", (c) => (b += c));
        res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(b) }));
      });
      req.end(PNG);
    });
    assert.equal(q.status, 201);
    const empty = await sendRaw(token, Buffer.alloc(0), { "Content-Type": "image/png", "X-Drop-Target": encodeURIComponent("家用电脑") });
    assert.equal(empty.status, 400);
    assert.equal(empty.body.error, "empty_file");
  });

  await test("50 MB 硬上限：multipart、声明长度原始上传与分块原始上传超限均 413 且 ok:false，不残留临时文件", async () => {
    const big = Buffer.alloc(50 * MB + 1, 1);
    const form = await sendForm(token, { target: "家用电脑" }, { buf: big, type: "application/octet-stream", name: "big.bin" });
    assert.equal(form.status, 413);
    assert.equal(form.body.ok, false);
    assert.equal(form.body.error, "file_too_large");
    const raw = await sendRaw(token, big, { "Content-Type": "application/octet-stream", "X-Drop-Target": encodeURIComponent("家用电脑") });
    assert.equal(raw.status, 413);
    assert.equal(raw.body.ok, false);
    const chunked = await sendRaw(token, Buffer.alloc(50 * MB + 4096), { "Content-Type": "application/octet-stream", "X-Drop-Target": encodeURIComponent("家用电脑") }, { chunked: true });
    assert.equal(chunked.status, 413);
    assert.equal(chunked.body.error, "file_too_large");
    await sleep(150);
    const dataDir = path.join(path.dirname(ctx.hubDbPath), "drop");
    assert.ok(!fs.readdirSync(dataDir).some((f) => f.startsWith(".tmp-")), "no temp upload files left");
  });

  await test("轮换：重新生成后旧密钥立即 401、新密钥可用；撤销后 401 且 hasToken=false", async () => {
    const old = token;
    const rotated = await tokenApi("owner", "POST", { deviceId: D.iphone });
    assert.equal(rotated.status, 201);
    assert.notEqual(rotated.body.token, old);
    assert.equal((await targets(old)).status, 401);
    assert.equal((await sendJson(old, { target: "家用电脑", text: "旧密钥" })).status, 401);
    token = rotated.body.token;
    assert.equal((await targets(token)).status, 200);
    const db = openDb();
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM drop_shortcut_tokens WHERE user_id = ?").get(who.owner.id).n, 1, "one token per member");
    db.close();
    const revoked = await tokenApi("owner", "DELETE");
    assert.equal(revoked.status, 200);
    assert.equal(revoked.body.revoked, true);
    assert.equal((await targets(token)).status, 401);
    assert.equal((await tokenApi("owner", "GET")).body.hasToken, false);
  });


  // ---------------- 复审 R1 回归 ----------------
  await test("复审 P1-01 同名设备：标签带稳定后缀、在线状态翻转后标签→目标不变；按标签 / byLabel 稳定编号都投递到原设备；裸名与已移除目标明确 404，绝不错投", async () => {
    token = (await tokenApi("owner", "POST", { deviceId: D.iphone })).body.token;
    const twinA = devId("twin-a");
    const twinB = devId("twin-b");
    await register("owner", twinA, "客厅电脑");
    await register("owner", twinB, "客厅电脑");
    const twinsOf = (t) => t.targets.filter((x) => x.key.endsWith(`:${twinA}`) || x.key.endsWith(`:${twinB}`));
    // A 在线、B 离线
    const sseA = await openSse(who.owner.cookie, twinA);
    await sleep(150);
    const t1 = (await targets(token)).body;
    const pair1 = twinsOf(t1);
    assert.equal(pair1.length, 2);
    const labelA = pair1.find((x) => x.key.endsWith(`:${twinA}`)).label;
    const labelB = pair1.find((x) => x.key.endsWith(`:${twinB}`)).label;
    assert.notEqual(labelA, labelB);
    for (const l of [labelA, labelB]) assert.match(l, /^客厅电脑 · [0-9a-f]{4,}$/, "同名设备带稳定后缀");
    assert.ok(!t1.labels.includes("客厅电脑"), "同名时不再出现会歧义的裸名");
    const keyA = t1.byLabel[labelA];
    // 在线状态翻转：B 在线、A 离线 → 排序变化，但同一标签仍指向同一设备
    sseA.close();
    const sseB = await openSse(who.owner.cookie, twinB);
    await sleep(300);
    const t2 = (await targets(token)).body;
    const order1 = pair1.map((x) => x.key);
    const order2 = twinsOf(t2).map((x) => x.key);
    assert.notDeepEqual(order2, order1, "前置：在线状态翻转后列表顺序确实变化");
    assert.equal(t2.byLabel[labelA], keyA, "标签→目标映射稳定");
    assert.equal(t2.byLabel[labelB], t1.byLabel[labelB]);
    sseB.close();
    const viaLabel = await sendJson(token, { target: labelA, text: "按标签发给 A" });
    assert.equal(viaLabel.status, 201);
    assert.equal(viaLabel.body.targetLabel, labelA);
    const viaKey = await sendJson(token, { target: keyA, text: "按 byLabel 编号发给 A" });
    assert.equal(viaKey.status, 201);
    const items = (await (await fetch(`${base}/api/drop/items`, { headers: hdr("owner") })).json()).items;
    for (const id of [viaLabel.body.id, viaKey.body.id]) assert.equal(items.find((i) => i.id === id).to.deviceId, twinA, "投递到原目标 A");
    const bare = await sendJson(token, { target: "客厅电脑", text: "裸名有歧义" });
    assert.equal(bare.status, 404);
    assert.equal(bare.body.ok, false);
    // 目标消失：按编号与按标签都明确报错，不会落到同名的另一台
    const rm = await fetch(`${base}/api/drop/devices/${twinA}`, { method: "DELETE", headers: hdr("owner") });
    assert.equal(rm.status, 200);
    for (const target of [keyA, labelA]) {
      const gone = await sendJson(token, { target, text: "A 已移除" });
      assert.equal(gone.status, 404, target);
      assert.equal(gone.body.error, "target_not_found");
    }
    const after = (await (await fetch(`${base}/api/drop/items`, { headers: hdr("owner") })).json()).items;
    assert.ok(!after.some((i) => i.to.deviceId === twinB && /A 已移除|裸名/.test(i.text || "")), "绝不错投到同名的 B");
    await fetch(`${base}/api/drop/devices/${twinB}`, { method: "DELETE", headers: hdr("owner") });
  });

  await test("复审 P2-04 multipart 完整性前置：缺少结束分隔符的纯文字表单、上传中途断开一律拒绝且不落库、不残留临时文件", async () => {
    const before = (await (await fetch(`${base}/api/drop/items`, { headers: hdr("owner") })).json()).items.length;
    const boundary = "----xjtrunc" + crypto.randomBytes(4).toString("hex");
    const body =
      `--${boundary}\r\nContent-Disposition: form-data; name="target"\r\n\r\n家用电脑\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="text"\r\n\r\n被截断的表单\r\n`;
    const trunc = await new Promise((resolve, reject) => {
      const req = http.request(`${base}/api/drop/shortcut/send`, {
        method: "POST",
        headers: { ...bearer(token), "Content-Type": `multipart/form-data; boundary=${boundary}`, "Content-Length": String(Buffer.byteLength(body)) },
      }, (res) => {
        let b = "";
        res.on("data", (c) => (b += c));
        res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(b || "{}") }));
      });
      req.on("error", reject);
      req.end(body);
    });
    assert.equal(trunc.status, 400);
    assert.equal(trunc.body.error, "bad_multipart");
    assert.equal(trunc.body.ok, false);
    // 文件上传到一半客户端断开
    const head = `--${boundary}\r\nContent-Disposition: form-data; name="target"\r\n\r\n家用电脑\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="half.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`;
    await new Promise((resolve) => {
      const req = http.request(`${base}/api/drop/shortcut/send`, {
        method: "POST",
        headers: { ...bearer(token), "Content-Type": `multipart/form-data; boundary=${boundary}`, "Content-Length": String(head.length + 4 * MB) },
      });
      req.on("error", () => resolve());
      req.on("response", (res) => {
        res.resume();
        resolve();
      });
      req.write(head);
      req.write(Buffer.alloc(256 * 1024, 7));
      setTimeout(() => {
        req.destroy();
        resolve();
      }, 200);
    });
    await sleep(400);
    const dataDir = path.join(path.dirname(ctx.hubDbPath), "drop");
    assert.ok(!fs.readdirSync(dataDir).some((f) => f.startsWith(".tmp-")), "no temp upload files left");
    const after = (await (await fetch(`${base}/api/drop/items`, { headers: hdr("owner") })).json()).items.length;
    assert.equal(after, before, "不完整的上传不落库");
    // 服务仍然健康
    assert.equal((await sendJson(token, { target: "家用电脑", text: "完整请求照常" })).status, 201);
  });

  await test("复审 P1-03 原始文件直传：客户端中途断开不落库、不残留临时文件；写盘失败（不可写路径 / 读流出错）被明确感知并清理，进程不崩", async () => {
    const before = (await (await fetch(`${base}/api/drop/items`, { headers: hdr("owner") })).json()).items.length;
    await new Promise((resolve) => {
      const req = http.request(`${base}/api/drop/shortcut/send`, {
        method: "POST",
        headers: { ...bearer(token), "Content-Type": "application/octet-stream", "X-Drop-Target": encodeURIComponent("家用电脑"), "Content-Length": String(8 * MB) },
      });
      req.on("error", () => resolve());
      req.on("response", (res) => {
        res.resume();
        resolve();
      });
      req.write(Buffer.alloc(512 * 1024, 9));
      setTimeout(() => {
        req.destroy();
        resolve();
      }, 200);
    });
    await sleep(400);
    const dataDir = path.join(path.dirname(ctx.hubDbPath), "drop");
    assert.ok(!fs.readdirSync(dataDir).some((f) => f.startsWith(".tmp-")), "no temp upload files left after abort");
    assert.equal((await (await fetch(`${base}/api/drop/items`, { headers: hdr("owner") })).json()).items.length, before);
    // 直接驱动落盘函数：不可写路径与读流中途出错都返回明确错误，临时文件被删除，绝不抛未处理异常
    const relay = require(path.join(REPO_ROOT, "family-hub", "drop-relay.js"));
    assert.equal(typeof relay.streamRawToFile, "function");
    const { Readable } = await import("node:stream");
    const uncaught = [];
    const onUncaught = (e) => uncaught.push(e);
    process.on("uncaughtException", onUncaught);
    try {
      const missing = path.join(dataDir, "no-such-dir", ".tmp-" + "a".repeat(32));
      const r1 = await relay.streamRawToFile(Readable.from([Buffer.alloc(1024, 1), Buffer.alloc(1024, 2)]), missing, 4096);
      assert.equal(r1.error, "write_failed");
      const tmp = path.join(dataDir, ".tmp-" + "b".repeat(32));
      const broken = new Readable({ read() {} });
      setTimeout(() => broken.push(Buffer.alloc(2048, 3)), 10);
      setTimeout(() => broken.destroy(Object.assign(new Error("aborted"), { code: "ECONNRESET" })), 40);
      const r2 = await relay.streamRawToFile(broken, tmp, 1024 * 1024);
      assert.equal(r2.error, "client_aborted");
      assert.ok(!fs.existsSync(tmp), "temp file removed on failure");
      const ok = path.join(dataDir, ".tmp-" + "c".repeat(32));
      const r3 = await relay.streamRawToFile(Readable.from([Buffer.from("hello "), Buffer.from("world")]), ok, 1024);
      assert.equal(r3.error, null);
      assert.equal(r3.size, 11);
      assert.equal(fs.readFileSync(ok, "utf8"), "hello world", "fully flushed before returning");
      fs.unlinkSync(ok);
      await sleep(50);
    } finally {
      process.off("uncaughtException", onUncaught);
    }
    assert.deepEqual(uncaught.map((e) => e.message), [], "no unhandled stream errors");
  });

  await test("复审 P2-01 账号库暂时异常：/targets 与 /send 返回 503 且绝不删除快捷指令密钥；恢复后照常；只有确认账号不存在才作废（进程内注入故障）", async () => {
    const express = require(path.join(REPO_ROOT, "family-hub", "node_modules", "express"));
    const relay = require(path.join(REPO_ROOT, "family-hub", "drop-relay.js"));
    const tmp = fs.mkdtempSync(path.join(path.dirname(ctx.hubDbPath), "shortcut-fault-"));
    const db = new DatabaseSync(path.join(tmp, "hub.db"));
    const users = { u1: { id: "u1", displayName: "我" }, u2: { id: "u2", displayName: "家人" } };
    let failLookup = false;
    const directoryDown = () => Object.assign(new Error("SQLITE_BUSY: database is locked"), { code: "directory_unavailable", status: 503 });
    const app = express();
    app.use(express.json());
    const svc = relay.install(app, {
      db: () => db,
      auth: (req) => (req.headers["x-test-user"] ? users[req.headers["x-test-user"]] : null),
      lookupUser: (id) => {
        if (failLookup) throw directoryDown();
        return users[id] || null;
      },
      listUsers: () => {
        if (failLookup) throw directoryDown();
        return Object.values(users);
      },
      wrap: (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next),
      env: { DROP_PUSH_ENABLED: "false" },
      hubDbPath: path.join(tmp, "hub.db"),
    });
    svc.start();
    const server = await new Promise((resolve) => {
      const srv = app.listen(0, "127.0.0.1", () => resolve(srv));
    });
    const u = `http://127.0.0.1:${server.address().port}`;
    const j = (r) => r.json();
    try {
      const phoneId = "phone-" + "1".repeat(16);
      const pcId = "pc-" + "2".repeat(16);
      for (const [user, id] of [["u1", phoneId], ["u1", pcId]]) {
        await fetch(`${u}/api/drop/devices/register`, { method: "POST", headers: { "x-test-user": user, "Content-Type": "application/json" }, body: JSON.stringify({ deviceId: id, name: id.startsWith("pc") ? "家用电脑" : "手机" }) });
      }
      const tk = (await j(await fetch(`${u}/api/drop/shortcut/token`, { method: "POST", headers: { "x-test-user": "u1", "Content-Type": "application/json" }, body: JSON.stringify({ deviceId: phoneId }) }))).token;
      assert.equal((await fetch(`${u}/api/drop/shortcut/targets`, { headers: bearer(tk) })).status, 200);
      failLookup = true;
      const t503 = await fetch(`${u}/api/drop/shortcut/targets`, { headers: bearer(tk) });
      assert.equal(t503.status, 503);
      assert.equal((await t503.json()).ok, false);
      const s503 = await fetch(`${u}/api/drop/shortcut/send`, { method: "POST", headers: { ...bearer(tk), "Content-Type": "application/json" }, body: JSON.stringify({ target: "家用电脑", text: "x" }) });
      assert.equal(s503.status, 503);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM drop_shortcut_tokens").get().n, 1, "暂时异常绝不删除密钥");
      failLookup = false;
      assert.equal((await fetch(`${u}/api/drop/shortcut/targets`, { headers: bearer(tk) })).status, 200, "恢复后同一把密钥照常可用");
      // 账号确实不存在：才作废
      delete users.u1;
      assert.equal((await fetch(`${u}/api/drop/shortcut/targets`, { headers: bearer(tk) })).status, 401);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM drop_shortcut_tokens").get().n, 0);
    } finally {
      svc.stop();
      await new Promise((r) => server.close(r));
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    // 生产 lookupUser：数据库异常必须抛出 directory_unavailable，而不是返回 null 冒充「账号不存在」
    const serverSrc = fs.readFileSync(path.join(REPO_ROOT, "family-hub", "server.js"), "utf8");
    const install = serverSrc.slice(serverSrc.indexOf("const dropService = dropRelay.install(app, {"), serverSrc.indexOf("listUsers:", serverSrc.indexOf("const dropService = dropRelay.install(app, {")));
    assert.ok(!/catch\s*\{\s*return null;\s*\}/.test(install), "lookupUser must not swallow directory errors as 'not found'");
    assert.ok(/code: "directory_unavailable"/.test(install), "lookupUser must rethrow as directory_unavailable");
  });


  // ---------------- 复审 R2 回归 ----------------
  await test("复审 R2 P1-01 加固：同名设备短后缀撞车时按目标编号排序后再加长，结果与列表遍历顺序（在线顺序）完全无关", async () => {
    const sc = require(path.join(REPO_ROOT, "family-hub", "drop-shortcut.js"));
    const h4 = (k) => crypto.createHash("sha256").update(k, "utf8").digest("hex").slice(0, 4);
    // 找两台 4 位后缀相同的同名设备（制造撞车）
    const seen = new Map();
    let pair = null;
    for (let i = 0; i < 200000 && !pair; i++) {
      const key = `dev:u1:device-${i}`;
      const h = h4(key);
      if (seen.has(h)) pair = [seen.get(h), key];
      else seen.set(h, key);
    }
    assert.ok(pair, "found a 4-hex suffix collision");
    const mk = (key) => ({ key, base: "客厅电脑", group: "my-device", online: false, userId: "u1", deviceId: key.split(":")[2] });
    const forward = sc.labelTargets([mk(pair[0]), mk(pair[1])]);
    const backward = sc.labelTargets([mk(pair[1]), mk(pair[0])]);
    const map = (list) => Object.fromEntries(list.map((t) => [t.key, t.label]));
    assert.deepEqual(map(forward), map(backward), "same labels regardless of traversal order");
    const labels = Object.values(map(forward));
    assert.equal(new Set(labels).size, 2);
    for (const l of labels) assert.match(l, /^客厅电脑 · [0-9a-f]{4,}$/);
  });

  await test("复审 R2 P1-03 收口：写流 finish 之后在关闭阶段报错，也判 write_failed 并删除临时文件，绝不返回成功", async () => {
    const relay = require(path.join(REPO_ROOT, "family-hub", "drop-relay.js"));
    const { Readable, Writable } = await import("node:stream");
    const dataDir = path.join(path.dirname(ctx.hubDbPath), "drop");
    const tmp = path.join(dataDir, ".tmp-" + "d".repeat(32));
    const uncaught = [];
    const onUncaught = (e) => uncaught.push(e);
    process.on("uncaughtException", onUncaught);
    try {
      // 内存写流：写入与 finish 都成功，关闭（destroy）阶段报错
      const makeStream = () =>
        new Writable({
          write(_chunk, _enc, cb) {
            cb();
          },
          final(cb) {
            cb();
          },
          destroy(_err, cb) {
            setTimeout(() => cb(Object.assign(new Error("EIO: close failed"), { code: "EIO" })), 5);
          },
        });
      const r = await relay.streamRawToFile(Readable.from([Buffer.from("hello")]), tmp, 1024, { createWriteStream: makeStream });
      assert.equal(r.error, "write_failed");
      assert.ok(!fs.existsSync(tmp), "temp file removed when close fails");
      await sleep(30);
    } finally {
      process.off("uncaughtException", onUncaught);
      try {
        fs.unlinkSync(tmp);
      } catch {}
    }
    assert.deepEqual(uncaught.map((e) => e.message), []);
  });

  await test("复审 R2 P2-05：multipart 落盘后解析目标时账号库 503（directory_unavailable），快捷指令与网页发送都返回 503 且临时文件 0 残留（进程内注入故障）", async () => {
    const express = require(path.join(REPO_ROOT, "family-hub", "node_modules", "express"));
    const relay = require(path.join(REPO_ROOT, "family-hub", "drop-relay.js"));
    const tmpRoot = fs.mkdtempSync(path.join(path.dirname(ctx.hubDbPath), "multipart-own-"));
    const db = new DatabaseSync(path.join(tmpRoot, "hub.db"));
    const users = { u1: { id: "u1", displayName: "我" }, u2: { id: "u2", displayName: "家人" } };
    let failTarget = false;
    const app = express();
    app.use(express.json());
    const svc = relay.install(app, {
      db: () => db,
      auth: (req) => (req.headers["x-test-user"] ? users[req.headers["x-test-user"]] : null),
      // 只在解析家人目标时失败：鉴权（查自己）照常通过，确保已经把文件落盘
      lookupUser: (id) => {
        if (failTarget && id === "u2") throw Object.assign(new Error("SQLITE_BUSY"), { code: "directory_unavailable", status: 503 });
        return users[id] || null;
      },
      listUsers: () => Object.values(users),
      wrap: (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next),
      env: { DROP_PUSH_ENABLED: "false" },
      hubDbPath: path.join(tmpRoot, "hub.db"),
    });
    svc.start();
    const server = await new Promise((resolve) => {
      const srv = app.listen(0, "127.0.0.1", () => resolve(srv));
    });
    const u = `http://127.0.0.1:${server.address().port}`;
    const dropDir = path.join(tmpRoot, "drop");
    try {
      const phoneId = "phone-" + "3".repeat(16);
      const famId = "fam-" + "4".repeat(16);
      for (const [user, id] of [["u1", phoneId], ["u2", famId]]) {
        await fetch(`${u}/api/drop/devices/register`, { method: "POST", headers: { "x-test-user": user, "Content-Type": "application/json" }, body: JSON.stringify({ deviceId: id, name: user === "u2" ? "三星手机" : "手机" }) });
      }
      const tk = (await (await fetch(`${u}/api/drop/shortcut/token`, { method: "POST", headers: { "x-test-user": "u1", "Content-Type": "application/json" }, body: JSON.stringify({ deviceId: phoneId }) })).json()).token;
      const targetKey = `dev:u2:${famId}`;
      failTarget = true;
      const fd = new FormData();
      fd.append("target", targetKey);
      fd.append("file", new Blob([Buffer.alloc(64 * 1024, 5)], { type: "application/octet-stream" }), "a.bin");
      const r1 = await fetch(`${u}/api/drop/shortcut/send`, { method: "POST", headers: bearer(tk), body: fd });
      assert.equal(r1.status, 503);
      const fd2 = new FormData();
      fd2.append("fromDeviceId", phoneId);
      fd2.append("toUserId", "u2");
      fd2.append("toDeviceId", famId);
      fd2.append("file", new Blob([Buffer.alloc(64 * 1024, 6)], { type: "application/octet-stream" }), "b.bin");
      const r2 = await fetch(`${u}/api/drop/items`, { method: "POST", headers: { "x-test-user": "u1" }, body: fd2 });
      assert.equal(r2.status, 503);
      await sleep(100);
      assert.deepEqual(fs.readdirSync(dropDir).filter((f) => f.startsWith(".tmp-")), [], "no temp upload files left");
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM drop_items").get().n, 0);
      failTarget = false;
      const fd3 = new FormData();
      fd3.append("target", targetKey);
      fd3.append("file", new Blob([Buffer.alloc(1024, 7)], { type: "application/octet-stream" }), "c.bin");
      assert.equal((await fetch(`${u}/api/drop/shortcut/send`, { method: "POST", headers: bearer(tk), body: fd3 })).status, 201, "恢复后照常");
    } finally {
      svc.stop();
      await new Promise((r) => server.close(r));
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  await test("移除密钥绑定的设备：该密钥随之作废（401），状态回到未生成", async () => {
    const fresh = (await tokenApi("family", "POST", { deviceId: D.famPhone })).body.token;
    assert.equal((await targets(fresh)).status, 200);
    const rm = await fetch(`${base}/api/drop/devices/${D.famPhone}`, { method: "DELETE", headers: hdr("family") });
    assert.equal(rm.status, 200);
    assert.equal((await targets(fresh)).status, 401);
    assert.equal((await tokenApi("family", "GET")).body.hasToken, false);
  });

  console.log(`=== Xiaoju Drop iOS Shortcuts: ${passed} passed ===`);
} finally {
  await ctx.stop();
  await mock.close();
}
