/**
 * Gate 3: 跨设备瞬传（Orange Drop）原生契约与安全测试（真实 Express 服务、隔离 SQLite 夹具）。
 * 零令牌：只复用登录态；设备静默登记 / 改名 / 移除 / 在线态；网页 /drop 入口已移除；
 * 「我的设备 / 家人设备 / 家人」三组目标，familyMembers 列出尚无设备的家人；
 * 定向发给某台设备（toDeviceId）或某位家人名下任意设备（只传 toUserId），只有发件人与目标接收人可见、可下载、可删除；
 * 以及 24 小时清理、50 MB 上限、并发配额、旧版令牌表清理、Service Worker 不缓存与 Caddy 路由。
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import vm from "node:vm";
import { DatabaseSync } from "node:sqlite";
import { REPO_ROOT, startFixtureServer } from "./fixture-server.mjs";

console.log("=== Gate 3: Orange Drop relay tests ===");

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  [PASS] ${name}`);
}

const MB = 1024 * 1024;
const QUOTA = 8 * MB;
const ctx = await startFixtureServer({
  env: {
    DROP_TOTAL_QUOTA_BYTES: String(QUOTA),
    DROP_SSE_HEARTBEAT_MS: "800",
    DROP_SWEEP_INTERVAL_MS: "1000",
    // 未配置一键添加链接：/drop 默认带上内置的开源通用快捷指令模板
    DROP_SHORTCUT_ICLOUD_URL: "",
    ORANGE_HUB_IOS_SHORTCUT_ICLOUD_URL: "",
  },
});
const base = ctx.baseUrl;
const dataDir = path.join(path.dirname(ctx.hubDbPath), "drop");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010806000000" +
    "1f15c4890000000d49444154789c6360f8cfc0f01f0005000201" +
    "e5273d5f0000000049454e44ae426082",
  "hex"
);
const UA = {
  iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148",
  windows: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36",
  harmony: "Mozilla/5.0 (Phone; OpenHarmony 5.0; HarmonyOS 5.0) AppleWebKit/537.36 ArkWeb/4.1 Mobile",
};

const who = {
  owner: { cookie: ctx.ownerCookie, id: ctx.owner.id },
  family: { cookie: ctx.familyCookie, id: ctx.familyUser.id },
  other: { cookie: ctx.restrictedCookie, id: ctx.restrictedUser.id },
};
const hdr = (u, extra = {}) => ({ Cookie: who[u].cookie, Origin: base, ...extra });
const devId = (tag) => `${tag}-${crypto.randomBytes(8).toString("hex")}`;

async function json(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

async function register(u, deviceId, { ua, name, platform } = {}) {
  const res = await fetch(`${base}/api/drop/devices/register`, {
    method: "POST",
    headers: hdr(u, { "Content-Type": "application/json", ...(ua ? { "User-Agent": ua } : {}) }),
    body: JSON.stringify({ deviceId, name, platform }),
  });
  return { res, body: await json(res) };
}

async function devices(u, thisDevice = "") {
  return json(await fetch(`${base}/api/drop/devices?device=${encodeURIComponent(thisDevice)}`, { headers: hdr(u) }));
}

async function sendText(u, fromDevice, toUser, toDevice, text) {
  const res = await fetch(`${base}/api/drop/items`, {
    method: "POST",
    headers: hdr(u, { "Content-Type": "application/json" }),
    body: JSON.stringify({ text, fromDevice, toUser, toDevice }),
  });
  return { res, body: await json(res) };
}

// 原生客户端字段名：fromDeviceId / toUserId / toDeviceId（任选其一的目标）
async function sendNative(u, payload) {
  const res = await fetch(`${base}/api/drop/items`, {
    method: "POST",
    headers: hdr(u, { "Content-Type": "application/json" }),
    body: JSON.stringify(payload),
  });
  return { res, body: await json(res) };
}

async function sendFileTo(u, fields, buf, name, type = "application/octet-stream") {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  fd.append("file", new Blob([buf], { type }), name);
  const res = await fetch(`${base}/api/drop/items`, { method: "POST", headers: hdr(u), body: fd });
  return { res, body: await json(res) };
}

async function sendFile(u, fromDevice, toUser, toDevice, buf, name, type = "application/octet-stream") {
  const fd = new FormData();
  fd.append("fromDevice", fromDevice);
  fd.append("toUser", toUser);
  fd.append("toDevice", toDevice);
  fd.append("file", new Blob([buf], { type }), name);
  const res = await fetch(`${base}/api/drop/items`, { method: "POST", headers: hdr(u), body: fd });
  return { res, body: await json(res) };
}

async function list(u, thisDevice = "") {
  return json(await fetch(`${base}/api/drop/items?device=${encodeURIComponent(thisDevice)}`, { headers: hdr(u) }));
}

function listDataFiles() {
  return fs.existsSync(dataDir) ? fs.readdirSync(dataDir) : [];
}

function openDb() {
  const db = new DatabaseSync(ctx.hubDbPath);
  db.exec("PRAGMA busy_timeout = 5000;");
  return db;
}

// 极简 SSE 客户端：记录事件，可等待满足条件的事件出现。
function openSse(headers, device = "", route = "stream") {
  return new Promise((resolve, reject) => {
    const events = [];
    let comments = 0;
    const waiters = [];
    const url =
      route === "events"
        ? `${base}/api/drop/events${device ? `?deviceId=${encodeURIComponent(device)}` : ""}`
        : `${base}/api/drop/stream${device ? `?device=${encodeURIComponent(device)}` : ""}`;
    const req = http.get(url, { headers: { Accept: "text/event-stream", ...headers } }, (res) => {
      const conn = {
        status: res.statusCode,
        headers: res.headers,
        events,
        get comments() {
          return comments;
        },
        ended: false,
        waitFor(pred, timeoutMs = 4000) {
          const hit = events.find(pred);
          if (hit) return Promise.resolve(hit);
          return new Promise((ok, fail) => {
            const w = { pred, ok };
            waiters.push(w);
            setTimeout(() => {
              const i = waiters.indexOf(w);
              if (i >= 0) {
                waiters.splice(i, 1);
                fail(new Error("SSE wait timeout"));
              }
            }, timeoutMs);
          });
        },
        close() {
          req.destroy();
        },
      };
      if (conn.status !== 200) {
        res.resume();
        return resolve(conn);
      }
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
            if (line.startsWith(":")) comments++;
            else if (line.startsWith("event:")) ev = line.slice(6).trim();
            else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
          }
          if (!data.length) continue;
          const e = { event: ev, data: JSON.parse(data.join("\n")) };
          events.push(e);
          for (const w of [...waiters]) {
            if (w.pred(e)) {
              waiters.splice(waiters.indexOf(w), 1);
              w.ok(e);
            }
          }
        }
      });
      res.on("end", () => (conn.ended = true));
      res.on("close", () => (conn.ended = true));
      resolve(conn);
    });
    req.on("error", (err) => {
      if (err.code !== "ECONNRESET") reject(err);
    });
  });
}

// 手写 multipart：可先发一部分再继续（用于并发配额），或分块不带长度（用于超限拦截）。
function rawMultipart(headers, fields, fileSize, { chunked = false, holdFirst = false } = {}) {
  const boundary = "----dropboundary" + crypto.randomBytes(6).toString("hex");
  let head = "";
  for (const [k, v] of Object.entries(fields)) head += `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`;
  head += `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="big.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`;
  const tail = `\r\n--${boundary}--\r\n`;
  const total = Buffer.byteLength(head) + fileSize + Buffer.byteLength(tail);
  const h = { ...headers, "Content-Type": `multipart/form-data; boundary=${boundary}` };
  if (chunked) h["Transfer-Encoding"] = "chunked";
  else h["Content-Length"] = String(total);
  const req = http.request(`${base}/api/drop/items`, { method: "POST", headers: h });
  const done = new Promise((resolve, reject) => {
    req.on("response", (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(body || "{}") }));
    });
    req.on("error", reject);
  });
  req.write(head);
  const first = Math.min(64 * 1024, fileSize);
  req.write(Buffer.alloc(first, 5));
  const finish = () =>
    new Promise((ok) => {
      let sent = first;
      const chunk = Buffer.alloc(MB, 5);
      (function pump() {
        while (sent < fileSize) {
          const n = Math.min(chunk.length, fileSize - sent);
          sent += n;
          if (!req.write(chunk.subarray(0, n))) return req.once("drain", pump);
        }
        req.end(tail);
        ok();
      })();
    });
  if (!holdFirst) finish();
  return { done, finish };
}

const D = {
  ownerPhone: devId("own-phone"),
  ownerPc: devId("own-pc"),
  ownerOld: devId("own-old"),
  familyPhone: devId("fam-phone"),
  otherPc: devId("oth-pc"),
};

try {
  await test("未登录全部 401（携带 Bearer 也一样）；令牌与客户端脚本路由已移除；极简 PWA /drop 名为小橘传书且不挂主导航、不缓存", async () => {
    for (const [method, ep] of [
      ["GET", "/api/drop/items"],
      ["GET", "/api/drop/devices"],
      ["POST", "/api/drop/devices/register"],
      ["POST", "/api/drop/items"],
      ["PATCH", `/api/drop/devices/${D.ownerPhone}`],
      ["DELETE", `/api/drop/devices/${D.ownerPhone}`],
      ["GET", `/api/drop/items/${"a".repeat(32)}/content`],
      ["GET", `/api/drop/items/${"a".repeat(32)}/file`],
      ["DELETE", `/api/drop/items/${"a".repeat(32)}`],
    ]) {
      const res = await fetch(`${base}${ep}`, {
        method,
        headers: { "Content-Type": "application/json", Authorization: "Bearer odt_" + "x".repeat(43) },
        body: method === "POST" || method === "PATCH" ? "{}" : undefined,
      });
      assert.equal(res.status, 401, `${method} ${ep}`);
      assert.match(res.headers.get("cache-control") || "", /no-store/);
    }
    assert.equal((await openSse({})).status, 401);
    assert.equal((await openSse({}, "", "events")).status, 401);
    for (const ep of ["/api/drop/tokens", "/api/drop/client/orange-drop.ps1", "/api/drop/items/latest"]) {
      const r = await fetch(`${base}${ep}`, { headers: hdr("owner") });
      assert.ok(r.status === 404, `${ep} should be gone, got ${r.status}`);
      await r.arrayBuffer();
    }
    // iPhone 主屏幕专用的极简 PWA /drop：对外名称「小橘传书」，不加载主应用、不缓存
    const page = await fetch(`${base}/drop`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("cache-control") || "", /no-store/);
    const html = await page.text();
    assert.match(html, /<meta name="robots" content="noindex, nofollow"/);
    assert.match(html, /<title>小橘传书<\/title>/);
    assert.match(html, /<meta name="apple-mobile-web-app-title" content="小橘传书" \/>/);
    assert.match(html, /\/assets\/family\/drop\.js\?v=[a-f0-9]{10}/);
    assert.ok(!html.includes("app.js"), "/drop 不加载主应用（不挂主导航）");
    assert.ok(!html.includes("瞬传"), "对外名称统一为小橘传书");
    assert.ok(html.includes('"shortcutUrl":"https://www.icloud.com/shortcuts/2e0f98106369451ab1f65b9917c94e91"'), "未配置时 /drop 内置通用快捷指令模板");
    const manifest = await (await fetch(`${base}/drop/manifest.webmanifest`)).json();
    assert.equal(manifest.start_url, "/drop");
    assert.equal(manifest.name, "小橘传书");
    assert.equal(manifest.short_name, "小橘传书");
  });

  const toUserItems = {};
  await test("按人直发：familyMembers 列出尚无设备的家人；只传 toUserId 即可发给对方名下任意设备，仅收发双方可见", async () => {
    const empty = await devices("owner");
    assert.deepEqual(Object.keys(empty).sort(), ["currentDeviceId", "family", "familyDevices", "familyMembers", "me", "mine", "myDevices", "thisDeviceId"]);
    assert.equal(empty.currentDeviceId, null);
    assert.deepEqual(empty.myDevices, []);
    assert.deepEqual(empty.familyDevices, []);
    const fam0 = empty.familyMembers.find((m) => m.userId === who.family.id);
    assert.ok(fam0 && fam0.name && fam0.devicesCount === 0, "尚无设备的家人也要列出");
    assert.ok(empty.familyMembers.some((m) => m.userId === who.other.id && m.devicesCount === 0));
    assert.ok(!empty.familyMembers.some((m) => m.userId === who.owner.id), "familyMembers 不含自己");
    for (const m of empty.familyMembers) assert.deepEqual(Object.keys(m).sort(), ["devicesCount", "name", "userId"]);

    const reg = await register("owner", D.ownerPc, { ua: UA.windows });
    assert.equal(reg.res.status, 201);
    assert.equal(reg.body.me.id, who.owner.id, "登记响应带当前账号，原生端据此识别换号");
    const t = await sendNative("owner", { fromDeviceId: D.ownerPc, toUserId: who.family.id, text: "给家人的话（对方还没有设备）" });
    assert.equal(t.res.status, 201, JSON.stringify(t.body));
    assert.equal(t.body.item.to.userId, who.family.id);
    assert.equal(t.body.item.to.deviceId, null);
    assert.equal(t.body.item.to.deviceName, "");
    assert.equal(t.body.item.toAnyDevice, true);
    toUserItems.text = t.body.item.id;
    const f = await sendFileTo("owner", { fromDeviceId: D.ownerPc, toUserId: who.family.id }, Buffer.from("给家人的文件"), "家人.txt", "text/plain");
    assert.equal(f.res.status, 201, JSON.stringify(f.body));
    assert.equal(f.body.item.toAnyDevice, true);
    // 收件人尚无设备也能在列表看到并下载；其他家人一律看不到
    const famList = await list("family");
    for (const id of [t.body.item.id, f.body.item.id]) {
      const it = famList.items.find((x) => x.id === id);
      assert.ok(it && it.incoming && !it.outgoing, "收件人可见");
      assert.equal(it.toThisDevice, false, "未登记设备时不算发给本机");
      assert.ok(!(await list("other")).items.some((x) => x.id === id), "其他家人不可见");
      assert.equal((await fetch(`${base}/api/drop/items/${id}/content`, { headers: hdr("other") })).status, 404);
      assert.equal((await fetch(`${base}/api/drop/items/${id}`, { method: "DELETE", headers: hdr("other") })).status, 404);
    }
    const dl = await fetch(`${base}${f.body.item.contentUrl}`, { headers: hdr("family") });
    assert.equal(dl.status, 200);
    assert.equal(await dl.text(), "给家人的文件");
    assert.equal((await fetch(`${base}/api/drop/items/${f.body.item.id}`, { method: "DELETE", headers: hdr("family") })).status, 200, "收件人可删除");

    // 只传 toDeviceId：唯一匹配即可；同一标识出现在两个账号下则拒绝猜测
    const own2 = devId("own-tmp2");
    await register("owner", own2, { platform: "android" });
    const byDev = await sendNative("owner", { fromDeviceId: D.ownerPc, toDeviceId: own2, text: "只带设备标识" });
    assert.equal(byDev.res.status, 201);
    assert.equal(byDev.body.item.to.userId, who.owner.id);
    assert.equal(byDev.body.item.to.deviceId, own2);
    assert.equal(byDev.body.item.toAnyDevice, false);
    await register("other", own2, { platform: "linux" });
    const amb = await sendNative("owner", { fromDeviceId: D.ownerPc, toDeviceId: own2, text: "x" });
    assert.equal(amb.res.status, 409);
    assert.equal(amb.body.error, "ambiguous_target");
    assert.equal((await sendNative("owner", { fromDeviceId: D.ownerPc, toUserId: who.owner.id, toDeviceId: own2, text: "带上接收人即可消歧" })).res.status, 201);
    assert.equal((await sendNative("owner", { fromDeviceId: D.ownerPc, toUserId: "no-such-user", text: "x" })).res.status, 404);
    assert.equal((await sendNative("owner", { fromDeviceId: D.ownerPc, text: "x" })).res.status, 400, "必须指定设备或家人");
    assert.equal((await sendNative("owner", { fromDeviceId: D.ownerPc, toDeviceId: "../../etc", text: "x" })).res.status, 400);
    assert.equal((await sendNative("owner", { fromDeviceId: devId("ghost"), toUserId: who.family.id, text: "x" })).res.status, 400, "发件设备必须已登记");
    assert.equal((await sendNative("family", { fromDeviceId: D.ownerPc, toUserId: who.family.id, text: "冒用" })).res.status, 400, "不能冒用他人设备发件");
    await fetch(`${base}/api/drop/devices/${own2}`, { method: "DELETE", headers: hdr("owner") });
    await fetch(`${base}/api/drop/devices/${own2}`, { method: "DELETE", headers: hdr("other") });
    for (const it of (await list("owner")).items) {
      if (it.id !== toUserItems.text) await fetch(`${base}/api/drop/items/${it.id}`, { method: "DELETE", headers: hdr("owner") });
    }
  });

  await test("设备自动登记：按系统识别默认名、重复登记保留名称、跨站拒绝、同一 deviceId 不能跨账号接管", async () => {
    const a = await register("owner", D.ownerPhone, { ua: UA.iphone });
    assert.equal(a.res.status, 201);
    assert.equal(a.body.device.name, "iPhone");
    assert.equal(a.body.device.platform, "iphone");
    const b = await register("owner", D.ownerPc, { ua: UA.windows });
    assert.equal(b.body.device.name, "Windows 电脑");
    const h = await register("family", D.familyPhone, { ua: UA.harmony });
    assert.equal(h.body.device.name, "鸿蒙手机");
    assert.equal((await register("other", D.otherPc, { platform: "mac" })).body.device.name, "Mac");
    assert.equal((await register("owner", D.ownerOld, { platform: "android", name: "旧手机" })).body.device.name, "旧手机");
    const again = await register("owner", D.ownerPhone, { ua: UA.iphone, name: "不会覆盖" });
    assert.equal(again.res.status, 200);
    assert.equal(again.body.device.name, "iPhone", "重复登记不改名");
    for (const bad of ["short", "../../etc", "a".repeat(65), "含中文的设备标识符号号号号号号"]) {
      assert.equal((await register("owner", bad)).res.status, 400, bad);
    }
    const csrf = await fetch(`${base}/api/drop/devices/register`, {
      method: "POST",
      headers: { Cookie: who.owner.cookie, Origin: "https://evil.example", "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: devId("evil") }),
    });
    assert.equal(csrf.status, 403);
    // 家人用同一个 deviceId 登记只会得到自己名下的一台设备，不会接管主账号的设备
    const takeover = await register("family", D.ownerPhone, { platform: "windows", name: "冒名" });
    assert.equal(takeover.res.status, 201);
    const ownerView = await devices("owner", D.ownerPhone);
    assert.equal(ownerView.myDevices.find((d) => d.id === D.ownerPhone).name, "iPhone");
    const del = await fetch(`${base}/api/drop/devices/${D.ownerPhone}`, { method: "DELETE", headers: hdr("family") });
    assert.equal(del.status, 200, "家人删除的是自己名下的同名设备");
    assert.ok((await devices("owner")).myDevices.some((d) => d.id === D.ownerPhone), "主账号设备不受影响");
  });

  await test("设备列表：myDevices / familyDevices（平铺带成员名）/ familyMembers（带设备数），本机标记；改名与移除只对自己的设备生效", async () => {
    const v = await devices("owner", D.ownerPhone);
    assert.equal(v.currentDeviceId, D.ownerPhone);
    assert.equal(v.myDevices[0].id, D.ownerPhone, "本机排在最前");
    assert.equal(v.myDevices[0].isThis, true);
    assert.deepEqual(v.myDevices.map((d) => d.id).sort(), [D.ownerPhone, D.ownerPc, D.ownerOld].sort());
    const famDev = v.familyDevices.find((d) => d.id === D.familyPhone);
    assert.ok(famDev && famDev.userId === who.family.id && famDev.userName && famDev.name === "鸿蒙手机");
    assert.ok(v.familyDevices.some((d) => d.userId === who.other.id));
    assert.ok(!v.familyDevices.some((d) => d.userId === who.owner.id), "家人设备不含自己");
    assert.equal(v.familyMembers.find((m) => m.userId === who.family.id).devicesCount, 1);
    assert.equal(v.familyMembers.find((m) => m.userId === who.other.id).devicesCount, 1);
    assert.equal((await devices("owner", "not-a-registered-device")).currentDeviceId, null);
    const famSide = await devices("family");
    assert.equal(famSide.familyMembers.find((m) => m.userId === who.owner.id).devicesCount, 3);

    const ren = await fetch(`${base}/api/drop/devices/${D.ownerPhone}`, {
      method: "PATCH",
      headers: hdr("owner", { "Content-Type": "application/json" }),
      body: JSON.stringify({ name: "  我的 iPhone  " }),
    });
    assert.equal(ren.status, 200);
    assert.equal((await ren.json()).device.name, "我的 iPhone");
    const empty = await fetch(`${base}/api/drop/devices/${D.ownerPhone}`, {
      method: "PATCH",
      headers: hdr("owner", { "Content-Type": "application/json" }),
      body: JSON.stringify({ name: "   " }),
    });
    assert.equal(empty.status, 400);
    // 家人不能改名 / 移除我的设备
    const famRen = await fetch(`${base}/api/drop/devices/${D.ownerPc}`, {
      method: "PATCH",
      headers: hdr("family", { "Content-Type": "application/json" }),
      body: JSON.stringify({ name: "被改了" }),
    });
    assert.equal(famRen.status, 404);
    assert.equal((await fetch(`${base}/api/drop/devices/${D.ownerPc}`, { method: "DELETE", headers: hdr("family") })).status, 404);
    // 移除自己的旧设备
    assert.equal((await fetch(`${base}/api/drop/devices/${D.ownerOld}`, { method: "DELETE", headers: hdr("owner") })).status, 200);
    assert.ok(!(await devices("owner")).myDevices.some((d) => d.id === D.ownerOld));
    assert.equal((await fetch(`${base}/api/drop/devices/${D.ownerOld}`, { method: "DELETE", headers: hdr("owner") })).status, 404);
    // 家人视角看到改名后的名字
    const famView = await devices("family");
    assert.ok(famView.familyDevices.some((d) => d.userId === who.owner.id && d.name === "我的 iPhone"));
  });

  await test("设备上限：每个账号最多 20 台，超出 429，移除后可再登记", async () => {
    const ids = [];
    for (let i = 0; i < 19; i++) {
      const id = devId(`cap${i}`);
      ids.push(id);
      assert.equal((await register("other", id, { platform: "linux" })).res.status, 201);
    }
    const over = await register("other", devId("cap-over"), { platform: "linux" });
    assert.equal(over.res.status, 429);
    for (const id of ids) await fetch(`${base}/api/drop/devices/${id}`, { method: "DELETE", headers: hdr("other") });
    assert.equal((await devices("other")).myDevices.length, 1);
  });

  let phoneSse;
  let pcSse;
  let famSse;
  let otherSse;
  await test("在线状态：有活跃 SSE 即在线（家人也能看到绿点），断开后离线；只能用自己名下的设备建连", async () => {
    phoneSse = await openSse({ Cookie: who.owner.cookie }, D.ownerPhone);
    assert.equal(phoneSse.status, 200);
    await phoneSse.waitFor((e) => e.event === "ready" && e.data.deviceId === D.ownerPhone);
    famSse = await openSse({ Cookie: who.family.cookie }, D.familyPhone);
    otherSse = await openSse({ Cookie: who.other.cookie }, D.otherPc);
    await famSse.waitFor((e) => e.event === "ready");
    await otherSse.waitFor((e) => e.event === "ready");
    const famView = await devices("family", D.familyPhone);
    const ownerDevs = famView.familyDevices.filter((d) => d.userId === who.owner.id);
    assert.equal(ownerDevs.find((d) => d.id === D.ownerPhone).online, true);
    assert.equal(ownerDevs.find((d) => d.id === D.ownerPc).online, false);
    // 主账号电脑上线 → 其他在线页面收到 devices 变化通知
    pcSse = await openSse({ Cookie: who.owner.cookie }, D.ownerPc);
    await famSse.waitFor((e) => e.event === "devices", 3000);
    assert.equal((await devices("family")).familyDevices.find((d) => d.userId === who.owner.id && d.id === D.ownerPc).online, true);
    // 用别人的设备 id 建连被拒
    assert.equal((await openSse({ Cookie: who.family.cookie }, D.ownerPc)).status, 404);
    await sleep(1000);
    assert.ok(phoneSse.comments >= 1, "应收到心跳");
    // 连接断开后变为离线
    const flicker = devId("own-flicker");
    await register("owner", flicker, { platform: "ipad" });
    const fl = await openSse({ Cookie: who.owner.cookie }, flicker);
    await fl.waitFor((e) => e.event === "ready");
    assert.equal((await devices("owner")).myDevices.find((d) => d.id === flicker).online, true);
    fl.close();
    await sleep(400);
    assert.equal((await devices("owner")).myDevices.find((d) => d.id === flicker).online, false);
    await fetch(`${base}/api/drop/devices/${flicker}`, { method: "DELETE", headers: hdr("owner") });
    const tmp = await openSse({ Cookie: who.owner.cookie }, D.ownerOld);
    assert.equal(tmp.status, 404, "已移除的设备不能建连");
  });

  const created = {};
  await test("定向发给自己的另一台设备：只有自己可见；目标设备实时收到并标记「发给本机」，家人完全收不到", async () => {
    const r = await sendText("owner", D.ownerPc, who.owner.id, D.ownerPhone, "https://example.com/a?b=1 电脑发到手机");
    assert.equal(r.res.status, 201);
    const it = r.body.item;
    assert.equal(it.kind, "text");
    assert.equal(it.from.deviceId, D.ownerPc);
    assert.equal(it.to.deviceId, D.ownerPhone);
    assert.equal(it.to.deviceName, "我的 iPhone");
    assert.equal(it.outgoing, true);
    assert.equal(it.incoming, true);
    created.selfText = it.id;
    const ev = await phoneSse.waitFor((e) => e.event === "drop" && e.data.id === it.id);
    assert.equal(ev.data.toThisDevice, true);
    const pcEv = await pcSse.waitFor((e) => e.event === "drop" && e.data.id === it.id);
    assert.equal(pcEv.data.toThisDevice, false);
    await sleep(300);
    assert.ok(!famSse.events.some((e) => e.data && e.data.id === it.id), "家人不得收到");
    assert.ok(!otherSse.events.some((e) => e.data && e.data.id === it.id));
    for (const u of ["family", "other"]) {
      assert.ok(!(await list(u)).items.some((x) => x.id === it.id), `${u} 列表泄露`);
      assert.equal((await fetch(`${base}${it.contentUrl}`, { headers: hdr(u) })).status, 404);
      assert.equal((await fetch(`${base}/api/drop/items/${it.id}`, { method: "DELETE", headers: hdr(u) })).status, 404);
    }
    const mineList = await list("owner", D.ownerPhone);
    assert.equal(mineList.items.find((x) => x.id === it.id).toThisDevice, true);
  });

  await test("定向发给某位家人的设备：只有发件人与该家人可见、可下载、可删除，其他家庭成员看不到也收不到", async () => {
    const payload = crypto.randomBytes(300 * 1024);
    const r = await sendFile("owner", D.ownerPc, who.family.id, D.familyPhone, payload, "家庭 账单.pdf", "application/pdf");
    assert.equal(r.res.status, 201);
    const it = r.body.item;
    assert.equal(it.kind, "file");
    assert.equal(it.to.userId, who.family.id);
    assert.equal(it.incoming, false);
    created.famFile = it.id;
    const fev = await famSse.waitFor((e) => e.event === "drop" && e.data.id === it.id);
    assert.equal(fev.data.toThisDevice, true);
    assert.equal(fev.data.incoming, true);
    assert.equal(fev.data.from.deviceName, "Windows 电脑");
    await sleep(300);
    assert.ok(!otherSse.events.some((e) => e.data && e.data.id === it.id), "其他家庭成员不得收到");
    assert.ok(!(await list("other")).items.some((x) => x.id === it.id));
    assert.equal((await fetch(`${base}${it.contentUrl}`, { headers: hdr("other") })).status, 404);
    assert.equal((await fetch(`${base}/api/drop/items/${it.id}`, { method: "DELETE", headers: hdr("other") })).status, 404);
    const got = await fetch(`${base}${it.contentUrl}`, { headers: hdr("family") });
    assert.equal(got.status, 200);
    assert.match(got.headers.get("content-disposition") || "", /attachment; filename="[^"]*"; filename\*=UTF-8''%E5%AE%B6%E5%BA%AD%20%E8%B4%A6%E5%8D%95\.pdf/);
    assert.equal(got.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(Buffer.from(await got.arrayBuffer()), payload);
    assert.equal((await fetch(`${base}${it.contentUrl}`, { headers: hdr("owner") })).status, 200, "发件人可下载");
    // 接收人可删除，删除后双方实时移除、磁盘立即清理
    const db = openDb();
    const key = db.prepare("SELECT storage_key FROM drop_items WHERE id = ?").get(it.id).storage_key;
    db.close();
    assert.equal((await fetch(`${base}/api/drop/items/${it.id}`, { method: "DELETE", headers: hdr("family") })).status, 200);
    await pcSse.waitFor((e) => e.event === "drop-delete" && e.data.id === it.id);
    assert.ok(!fs.existsSync(path.join(dataDir, key)));
    // 家人回发给主账号手机，发件人自己也能删除
    const back = await sendText("family", D.familyPhone, who.owner.id, D.ownerPhone, "收到啦");
    assert.equal(back.res.status, 201);
    await phoneSse.waitFor((e) => e.event === "drop" && e.data.id === back.body.item.id && e.data.toThisDevice);
    assert.ok(!(await list("other")).items.some((x) => x.id === back.body.item.id));
    assert.equal((await fetch(`${base}/api/drop/items/${back.body.item.id}`, { method: "DELETE", headers: hdr("family") })).status, 200);
  });

  await test("按人直发的实时投递：对方名下每台在线设备都收到并标记「发给本机」，登记设备后历史条目也算发给本机，其他家人收不到", async () => {
    const famList = await list("family", D.familyPhone);
    assert.equal(famList.items.find((x) => x.id === toUserItems.text).toThisDevice, true, "登记设备后，按人发送的条目对每台设备都算发给本机");
    const r = await sendNative("owner", { fromDeviceId: D.ownerPhone, toUserId: who.family.id, text: "https://example.com/to-family 按人发送" });
    assert.equal(r.res.status, 201);
    const ev = await famSse.waitFor((e) => e.event === "drop" && e.data.id === r.body.item.id);
    assert.equal(ev.data.toThisDevice, true);
    assert.equal(ev.data.toAnyDevice, true);
    assert.equal(ev.data.from.deviceId, D.ownerPhone);
    await sleep(300);
    assert.ok(!otherSse.events.some((e) => e.data && e.data.id === r.body.item.id), "其他家人不得收到");
    const self = await sendNative("owner", { fromDeviceId: D.ownerPhone, toUserId: who.owner.id, text: "发给我所有设备" });
    assert.equal(self.res.status, 201);
    const pcEv = await pcSse.waitFor((e) => e.event === "drop" && e.data.id === self.body.item.id);
    assert.equal(pcEv.data.toThisDevice, true);
    for (const id of [r.body.item.id, self.body.item.id, toUserItems.text]) {
      await fetch(`${base}/api/drop/items/${id}`, { method: "DELETE", headers: hdr("owner") });
    }
  });

  await test("Track B（Windows 原生客户端）契约 1:1 对齐：/events 与 /stream、/file 与 /content、deviceName 登记、(toUserId, toDeviceId) 精准投递、仅 toUserId 全设备投递", async () => {
    // 1) 登记兼容 { deviceId, deviceName, name, platform }：deviceName 优先
    const win = devId("tb-win");
    const reg = await fetch(`${base}/api/drop/devices/register`, {
      method: "POST",
      headers: hdr("owner", { "Content-Type": "application/json" }),
      body: JSON.stringify({ deviceId: win, deviceName: "书房 Windows", name: "备用名", platform: "windows" }),
    });
    assert.equal(reg.status, 201);
    const regBody = await reg.json();
    assert.equal(regBody.device.name, "书房 Windows");
    assert.equal(regBody.device.platform, "windows");
    assert.equal(regBody.me.id, who.owner.id);
    const onlyName = devId("tb-name");
    assert.equal((await register("owner", onlyName, { name: "只有 name", platform: "windows" })).body.device.name, "只有 name");
    await fetch(`${base}/api/drop/devices/${onlyName}`, { method: "DELETE", headers: hdr("owner") });

    // 2) SSE：新路径 /api/drop/events?deviceId=… 与旧路径 /api/drop/stream?device=… 都可用
    const ev = await openSse({ Cookie: who.owner.cookie }, win, "events");
    assert.equal(ev.status, 200);
    assert.match(ev.headers["content-type"] || "", /text\/event-stream/);
    const ready = await ev.waitFor((e) => e.event === "ready");
    assert.equal(ready.data.deviceId, win);
    assert.equal((await openSse({ Cookie: who.family.cookie }, win, "events")).status, 404, "不能用别人名下的设备建连");
    const legacy = await openSse({ Cookie: who.owner.cookie }, D.ownerPc);
    await legacy.waitFor((e) => e.event === "ready");
    // devices 事件：设备上线 / 改名时推送
    const famDev = devId("tb-fam");
    await register("family", famDev, { platform: "android" });
    await ev.waitFor((e) => e.event === "devices", 3000);

    // 3) (toUserId, toDeviceId) 精准投递：同一 deviceId 同时存在于两个账号时也只投给指定账号的那台
    await register("other", famDev, { platform: "linux" });
    const precise = await sendNative("owner", { fromDeviceId: win, toUserId: who.family.id, toDeviceId: famDev, text: "精准投递" });
    assert.equal(precise.res.status, 201);
    assert.equal(precise.body.item.to.userId, who.family.id);
    assert.equal(precise.body.item.to.deviceId, famDev);
    assert.ok(!(await list("other")).items.some((x) => x.id === precise.body.item.id), "同名设备的另一账号收不到");
    const famList = await list("family", famDev);
    assert.equal(famList.items.find((x) => x.id === precise.body.item.id).toThisDevice, true);
    const preciseFile = await sendFileTo("owner", { fromDeviceId: win, toUserId: who.family.id, toDeviceId: famDev }, Buffer.from("multipart 精准投递"), "精准.txt", "text/plain");
    assert.equal(preciseFile.res.status, 201);
    assert.equal(preciseFile.body.item.to.deviceId, famDev);
    // 仅 { toUserId }：按家人全设备投递（JSON 与 multipart）
    const anyText = await sendNative("owner", { fromDeviceId: win, toUserId: who.family.id, text: "全设备投递" });
    assert.equal(anyText.body.item.toAnyDevice, true);
    assert.equal(anyText.body.item.to.deviceId, null);
    const anyFile = await sendFileTo("owner", { fromDeviceId: win, toUserId: who.family.id }, Buffer.from("全设备文件"), "全设备.txt", "text/plain");
    assert.equal(anyFile.res.status, 201);
    assert.equal(anyFile.body.item.toAnyDevice, true);
    // 发给自己另一台设备：/events 收到 drop 事件
    const toWin = await sendNative("owner", { fromDeviceId: D.ownerPc, toUserId: who.owner.id, toDeviceId: win, text: "发到 Windows" });
    const dropEv = await ev.waitFor((e) => e.event === "drop" && e.data.id === toWin.body.item.id);
    assert.equal(dropEv.data.toThisDevice, true);

    // 4) 下载：/file 与旧 /content 字节一致，均带准确 Content-Length（文件与文字）
    for (const it of [preciseFile.body.item, toWin.body.item]) {
      const a = await fetch(`${base}/api/drop/items/${it.id}/file`, { headers: hdr("owner") });
      const b = await fetch(`${base}/api/drop/items/${it.id}/content`, { headers: hdr("owner") });
      assert.equal(a.status, 200);
      assert.equal(b.status, 200);
      const ab = Buffer.from(await a.arrayBuffer());
      const bb = Buffer.from(await b.arrayBuffer());
      assert.deepEqual(ab, bb);
      assert.equal(Number(a.headers.get("content-length")), ab.length, "Content-Length 必须准确");
      assert.equal(Number(b.headers.get("content-length")), bb.length);
    }
    const dl = await fetch(`${base}/api/drop/items/${preciseFile.body.item.id}/file?download=1`, { headers: hdr("family") });
    assert.match(dl.headers.get("content-disposition") || "", /^attachment;/);
    await dl.arrayBuffer();
    assert.equal((await fetch(`${base}/api/drop/items/${preciseFile.body.item.id}/file`, { headers: hdr("other") })).status, 404, "/file 同样严格隔离");

    // 5) 删除：/events 收到 delete，旧 /stream 同时收到 delete 与兼容的 drop-delete
    assert.equal((await fetch(`${base}/api/drop/items/${toWin.body.item.id}`, { method: "DELETE", headers: hdr("owner") })).status, 200);
    await ev.waitFor((e) => e.event === "delete" && e.data.id === toWin.body.item.id);
    await legacy.waitFor((e) => e.event === "delete" && e.data.id === toWin.body.item.id);
    await legacy.waitFor((e) => e.event === "drop-delete" && e.data.id === toWin.body.item.id);
    await sleep(200);
    assert.ok(!ev.events.some((e) => e.event === "drop-delete"), "新路径只用 delete 事件名");
    // 心跳
    await sleep(1000);
    assert.ok(ev.comments >= 1, "/events 必须有心跳");
    // device_removed：在别处移除该 Windows 设备
    assert.equal((await fetch(`${base}/api/drop/devices/${win}`, { method: "DELETE", headers: hdr("owner") })).status, 200);
    await ev.waitFor((e) => e.event === "device_removed" && e.data.deviceId === win);
    await sleep(200);
    assert.equal(ev.ended, true);
    legacy.close();
    for (const it of [precise, preciseFile, anyText, anyFile]) await fetch(`${base}/api/drop/items/${it.body.item.id}`, { method: "DELETE", headers: hdr("owner") });
    await fetch(`${base}/api/drop/devices/${famDev}`, { method: "DELETE", headers: hdr("family") });
    await fetch(`${base}/api/drop/devices/${famDev}`, { method: "DELETE", headers: hdr("other") });
  });

  await test("Track B 桌面登录 poll：只有 approved 才下发 Set-Cookie 并返回 { status, user: { id, name, email } }，其余明确为 pending / denied / expired", async () => {
    const b64url = (buf) => Buffer.from(buf).toString("base64url");
    const start = async () => {
      const verifier = b64url(crypto.randomBytes(48));
      const challenge = b64url(crypto.createHash("sha256").update(verifier, "ascii").digest());
      const r = await fetch(`${base}/api/desktop/auth/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceName: "Track B Windows", platform: "windows", codeChallenge: challenge }),
      });
      assert.equal(r.status, 201);
      return { verifier, ...(await r.json()) };
    };
    const poll = async (p) => {
      const r = await fetch(`${base}/api/desktop/auth/poll`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pairId: p.pairId, codeVerifier: p.verifier }) });
      const setCookie = typeof r.headers.getSetCookie === "function" ? r.headers.getSetCookie() : [r.headers.get("set-cookie") || ""];
      return { status: r.status, body: await r.json(), cookies: setCookie.filter(Boolean) };
    };
    const decide = async (p, kind) => {
      const html = await (await fetch(`${base}${p.authorizeUrl}`, { headers: { Cookie: who.owner.cookie } })).text();
      const csrf = (html.match(/name="csrf" value="([^"]+)"/) || [])[1] || "";
      const r = await fetch(`${base}/api/desktop/auth/${kind}`, {
        method: "POST",
        headers: { Cookie: who.owner.cookie, Origin: base, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ pair: p.pairId, csrf }).toString(),
      });
      assert.equal(r.status, 200);
      await r.text();
    };
    const a = await start();
    const pending = await poll(a);
    assert.deepEqual(pending.body, { status: "pending" });
    assert.equal(pending.cookies.length, 0);
    await decide(a, "approve");
    const ok = await poll(a);
    assert.equal(ok.status, 200);
    assert.deepEqual(Object.keys(ok.body).sort(), ["status", "user"]);
    assert.equal(ok.body.status, "approved");
    assert.deepEqual(Object.keys(ok.body.user).sort(), ["email", "id", "name"]);
    assert.equal(ok.body.user.id, who.owner.id);
    assert.ok(ok.cookies.length === 1 && /^access_token=/.test(ok.cookies[0]) && /HttpOnly/i.test(ok.cookies[0]));
    const replay = await poll(a);
    assert.deepEqual(replay.body, { status: "expired" });
    assert.equal(replay.cookies.length, 0);
    const d = await start();
    await decide(d, "deny");
    const denied = await poll(d);
    assert.deepEqual(denied.body, { status: "denied" });
    assert.equal(denied.cookies.length, 0);
    const gone = await poll({ pairId: b64url(crypto.randomBytes(32)), verifier: a.verifier });
    assert.deepEqual(gone.body, { status: "expired" });
    assert.equal(gone.cookies.length, 0);
  });

  await test("P1-4 家人目录查询失败：GET /api/drop/devices 显式 503 family_unavailable，绝不静默返回空家人列表（进程内注入故障）", async () => {
    const require = createRequire(path.join(REPO_ROOT, "family-hub", "package.json"));
    const express = require("express");
    const dropRelay = require(path.join(REPO_ROOT, "family-hub", "drop-relay.js"));
    const tmp = fs.mkdtempSync(path.join(path.dirname(ctx.hubDbPath), "drop-fault-"));
    const db = new DatabaseSync(path.join(tmp, "hub.db"));
    const users = { u1: { id: "u1", displayName: "我" }, u2: { id: "u2", displayName: "没有设备的家人" } };
    let failDirectory = false;
    const app = express();
    app.use(express.json());
    const svc = dropRelay.install(app, {
      db: () => db,
      auth: (req) => (req.headers["x-test-user"] ? users[req.headers["x-test-user"]] : null),
      lookupUser: (id) => users[id] || null,
      listUsers: () => {
        if (failDirectory) throw new Error("SQLITE_BUSY: database is locked");
        return Object.values(users);
      },
      wrap: (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next),
      env: {},
      hubDbPath: path.join(tmp, "hub.db"),
    });
    svc.start();
    const server = await new Promise((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const url = `http://127.0.0.1:${server.address().port}/api/drop/devices`;
    try {
      const ok = await (await fetch(url, { headers: { "x-test-user": "u1" } })).json();
      assert.deepEqual(ok.familyMembers, [{ userId: "u2", name: "没有设备的家人", devicesCount: 0 }]);
      failDirectory = true;
      const bad = await fetch(url, { headers: { "x-test-user": "u1" } });
      assert.equal(bad.status, 503, "家人目录查询失败必须显式报错");
      const body = await bad.json();
      assert.equal(body.error, "family_unavailable");
      assert.ok(!("familyMembers" in body) && !("familyDevices" in body), "失败时不得返回会被误当真的空列表");
      assert.match(bad.headers.get("cache-control") || "", /no-store/);
      failDirectory = false;
      assert.equal((await fetch(url, { headers: { "x-test-user": "u1" } })).status, 200, "故障恢复后正常返回");
    } finally {
      svc.stop();
      await new Promise((r) => server.close(r));
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test("P2-1 平滑升级：GET /api/drop/devices 同时保留旧字段别名 { thisDeviceId, mine, family }（旧缓存 /drop 页面不白屏）", async () => {
    const v = await devices("owner", D.ownerPhone);
    assert.equal(v.thisDeviceId, v.currentDeviceId);
    assert.deepEqual(v.mine, v.myDevices);
    assert.ok(Array.isArray(v.family));
    for (const g of v.family) {
      assert.ok(g.userId && g.userName && Array.isArray(g.devices) && g.devices.length > 0, "旧 family 分组结构：{ userId, userName, devices }");
      assert.deepEqual(
        g.devices.map((d) => d.id).sort(),
        v.familyDevices.filter((d) => d.userId === g.userId).map((d) => d.id).sort()
      );
    }
    assert.ok(v.family.some((g) => g.userId === who.family.id && g.devices.some((d) => d.id === D.familyPhone)));
  });

  await test("P2-3 只拉收件：GET /api/drop/items?direction=incoming（或 inbox=1）只返回发给本人的条目，自己的大量发件不会挤掉离线收件", async () => {
    const sent = [];
    for (let i = 0; i < 5; i++) sent.push((await sendNative("owner", { fromDeviceId: D.ownerPc, toUserId: who.family.id, text: `发件 ${i}` })).body.item.id);
    const got = (await sendNative("family", { fromDeviceId: D.familyPhone, toUserId: who.owner.id, text: "收件" })).body.item.id;
    for (const q of ["direction=incoming", "inbox=1"]) {
      const r = await json(await fetch(`${base}/api/drop/items?${q}&limit=3&device=${D.ownerPhone}`, { headers: hdr("owner") }));
      assert.ok(r.items.length >= 1 && r.items.every((x) => x.incoming), `${q}: 只含收件`);
      assert.ok(r.items.some((x) => x.id === got), `${q}: 收件不被发件挤掉`);
    }
    const all = await list("owner");
    assert.ok(sent.every((id) => all.items.some((x) => x.id === id)), "默认仍返回收发全部");
    for (const id of [...sent, got]) await fetch(`${base}/api/drop/items/${id}`, { method: "DELETE", headers: hdr("owner") });
  });

  await test("P2-3（SQL 下推）同账号设备 A 收到 1 条后设备 B 又收到 100 条：A 用 ?direction=incoming&device=A 仍能拉到自己的那条（设备过滤在 LIMIT 之前）", async () => {
    const forA = (await sendNative("family", { fromDeviceId: D.familyPhone, toUserId: who.owner.id, toDeviceId: D.ownerPhone, text: "只发给设备 A" })).body.item.id;
    const anyDev = (await sendNative("family", { fromDeviceId: D.familyPhone, toUserId: who.owner.id, text: "发给我全部设备" })).body.item.id;
    const forB = [];
    for (let i = 0; i < 100; i++) {
      const r = await sendNative("family", { fromDeviceId: D.familyPhone, toUserId: who.owner.id, toDeviceId: D.ownerPc, text: `只发给设备 B #${i}` });
      assert.equal(r.res.status, 201);
      forB.push(r.body.item.id);
    }
    const a = await json(await fetch(`${base}/api/drop/items?direction=incoming&limit=100&device=${D.ownerPhone}`, { headers: hdr("owner") }));
    assert.ok(a.items.some((x) => x.id === forA), "设备 A 自己的收件不得被设备 B 的 100 条挤掉");
    assert.ok(a.items.some((x) => x.id === anyDev), "发给本人全部设备的条目设备 A 也要收到");
    assert.ok(a.items.every((x) => x.toThisDevice), "按设备拉收件时只返回发给本机（或本人全部设备）的条目");
    assert.ok(!a.items.some((x) => forB.includes(x.id)), "发给设备 B 的条目不出现在 A 的收件里");
    const b = await json(await fetch(`${base}/api/drop/items?inbox=1&limit=100&device=${D.ownerPc}`, { headers: hdr("owner") }));
    assert.equal(b.items.length, 100, "设备 B 按 limit 拿满 100 条");
    assert.ok(b.items.every((x) => x.toThisDevice));
    const db = openDb();
    db.prepare("DELETE FROM drop_items WHERE id IN (" + [forA, anyDev, ...forB].map(() => "?").join(",") + ")").run(forA, anyDev, ...forB);
    db.close();
  });

  await test("Android 版本号：0.1.4 / baseVersionCode 相对 b1811ed（0.1.3 / 4）精确 +1，加 CI 的 ANDROID_VERSION_CODE_OFFSET=13 后为 18", async () => {
    const gradle = fs.readFileSync(path.join(REPO_ROOT, "android", "app", "build.gradle.kts"), "utf8");
    const baseCode = Number((gradle.match(/val baseVersionCode = (\d+)/) || [])[1]);
    assert.equal(baseCode, 4 + 1, "baseVersionCode 必须比 b1811ed 的 4 精确 +1");
    assert.match(gradle, /versionName = "0\.1\.4"/);
    assert.equal(baseCode + 13, 18, "CI 偏移量 13 下 versionCode 严格单调递增到 18（上一版 17）");
    assert.match(gradle, /resValue\("string", "drop_share_label", "小橘传书"\)/, "系统分享菜单名统一为「小橘传书」");
    assert.match(gradle, /resValue\("string", "app_name", appName\)/, "主 App 名称仍由 APP_NAME 决定");
  });

  await test("越权发送：冒用他人设备作为发件设备、发往不存在或张冠李戴的设备、跨站请求一律拒绝", async () => {
    assert.equal((await sendText("family", D.ownerPc, who.owner.id, D.ownerPhone, "冒用")).res.status, 400, "发件设备必须是本人的");
    assert.equal((await sendText("owner", devId("nope"), who.owner.id, D.ownerPhone, "x")).res.status, 400);
    assert.equal((await sendText("owner", D.ownerPc, who.owner.id, devId("ghost"), "x")).res.status, 404);
    assert.equal((await sendText("owner", D.ownerPc, who.family.id, D.ownerPhone, "x")).res.status, 404, "设备与用户不匹配");
    assert.equal((await sendText("owner", D.ownerPc, "", "", "x")).res.status, 400, "必须指定设备或家人");
    assert.equal((await sendText("owner", D.ownerPc, who.owner.id, D.ownerOld, "x")).res.status, 404, "已移除的设备不能再接收");
    const csrf = await fetch(`${base}/api/drop/items`, {
      method: "POST",
      headers: { Cookie: who.owner.cookie, Origin: "https://evil.example", "Content-Type": "application/json" },
      body: JSON.stringify({ text: "x", fromDevice: D.ownerPc, toUser: who.owner.id, toDevice: D.ownerPhone }),
    });
    assert.equal(csrf.status, 403);
    const csrfDel = await fetch(`${base}/api/drop/items/${created.selfText}`, { method: "DELETE", headers: { Cookie: who.owner.cookie, Origin: "https://evil.example" } });
    assert.equal(csrfDel.status, 403);
    for (const bad of [{ text: "" }, { text: "   " }, { text: 42 }, { text: "x".repeat(100001) }]) {
      const res = await fetch(`${base}/api/drop/items`, {
        method: "POST",
        headers: hdr("owner", { "Content-Type": "application/json" }),
        body: JSON.stringify({ ...bad, fromDevice: D.ownerPc, toUser: who.owner.id, toDevice: D.ownerPhone }),
      });
      assert.ok(res.status === 400 || res.status === 413, `invalid text -> ${res.status}`);
    }
    const raw = await fetch(`${base}/api/drop/items`, { method: "POST", headers: hdr("owner", { "Content-Type": "application/octet-stream" }), body: Buffer.from("x") });
    assert.equal(raw.status, 415, "不再接受脚本式原始上传");
  });

  await test("图片与文件：PNG 识别为图片可内联预览；伪装图片 / SVG 一律按附件下载；文件名路径穿越被清洗", async () => {
    const img = await sendFile("owner", D.ownerPc, who.owner.id, D.ownerPhone, PNG, "截图 2026.png", "image/png");
    assert.equal(img.body.item.kind, "image");
    const c = await fetch(`${base}${img.body.item.contentUrl}`, { headers: hdr("owner") });
    assert.equal(c.headers.get("content-type"), "image/png");
    assert.match(c.headers.get("content-security-policy") || "", /sandbox/);
    assert.match(c.headers.get("content-disposition") || "", /^inline;/);
    assert.deepEqual(Buffer.from(await c.arrayBuffer()), PNG);
    created.image = img.body.item.id;
    const fake = await sendFile("owner", D.ownerPc, who.owner.id, D.ownerPhone, Buffer.from("<script>alert(1)</script>"), "x.png", "image/png");
    assert.equal(fake.body.item.kind, "file");
    const svg = await sendFile("owner", D.ownerPc, who.owner.id, D.ownerPhone, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), "a.svg", "image/svg+xml");
    assert.equal(svg.body.item.kind, "file");
    for (const id of [fake.body.item.id, svg.body.item.id]) await fetch(`${base}/api/drop/items/${id}`, { method: "DELETE", headers: hdr("owner") });
    for (const name of ["../../etc/passwd", "..\\..\\windows\\evil.txt", "....//x", "%2e%2e%2fsecret.txt"]) {
      const r = await sendFile("owner", D.ownerPc, who.owner.id, D.ownerPhone, Buffer.from("payload"), name);
      assert.equal(r.res.status, 201, name);
      const fn = r.body.item.filename;
      assert.ok(!fn.includes("/") && !fn.includes("\\") && !fn.startsWith("."), `unsafe filename ${JSON.stringify(fn)}`);
      await fetch(`${base}/api/drop/items/${r.body.item.id}`, { method: "DELETE", headers: hdr("owner") });
    }
    for (const f of listDataFiles()) assert.match(f, /^(?:\.tmp-)?[a-f0-9]{32}$/, `unexpected file ${f}`);
    for (const id of ["..%2F..%2Ffamily-hub.db", "%2e%2e", "ABCDEF", "a".repeat(31)]) {
      const res = await fetch(`${base}/api/drop/items/${id}/content`, { headers: hdr("owner") });
      assert.ok(res.status === 404 || res.status === 400, `${id} -> ${res.status}`);
      await res.arrayBuffer();
    }
    await fetch(`${base}/api/drop/items/${created.image}`, { method: "DELETE", headers: hdr("owner") });
  });

  await test("复审 P2-04 同类修复：缺少结束分隔符的纯文字 multipart 一律 400 bad_multipart，不落库", async () => {
    const before = (await list("owner")).items.length;
    const boundary = "----relaytrunc" + crypto.randomBytes(4).toString("hex");
    const body =
      `--${boundary}
Content-Disposition: form-data; name="fromDeviceId"

${D.ownerPc}
` +
      `--${boundary}
Content-Disposition: form-data; name="toUserId"

${who.owner.id}
` +
      `--${boundary}
Content-Disposition: form-data; name="text"

被截断
`;
    const r = await fetch(`${base}/api/drop/items`, {
      method: "POST",
      headers: hdr("owner", { "Content-Type": `multipart/form-data; boundary=${boundary}` }),
      body,
    });
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error, "bad_multipart");
    assert.equal((await list("owner")).items.length, before);
  });

  await test("单文件 50 MB 硬上限：声明长度与分块 multipart 超限均 413，不残留临时文件", async () => {
    const big = Buffer.alloc(50 * MB + 1, 1);
    const fd = await sendFile("owner", D.ownerPc, who.owner.id, D.ownerPhone, big, "big.bin");
    assert.equal(fd.res.status, 413);
    assert.equal(fd.body.error, "file_too_large");
    const chunked = rawMultipart(hdr("owner"), { fromDevice: D.ownerPc, toUser: who.owner.id, toDevice: D.ownerPhone }, 50 * MB + 4096, { chunked: true });
    assert.equal((await chunked.done).status, 413);
    await sleep(100);
    assert.ok(!listDataFiles().some((f) => f.startsWith(".tmp-")));
  });

  await test("配额：超出先清理过期再 507；并行双上传在途预留生效，恰好一个 201、一个 507", async () => {
    assert.equal((await list("owner")).quota.usedBytes, 0, "前置：附件用量应为 0");
    const route = { fromDevice: D.ownerPc, toUser: who.owner.id, toDevice: D.ownerPhone };
    const a = rawMultipart(hdr("owner"), route, 5 * MB, { holdFirst: true });
    await sleep(150);
    const b = rawMultipart(hdr("owner"), route, 5 * MB, { holdFirst: true });
    await sleep(150);
    await Promise.all([a.finish(), b.finish()]);
    const [ra, rb] = await Promise.all([a.done, b.done]);
    assert.equal(ra.status, 201, "先在途的上传成功");
    assert.equal(rb.status, 507, "后到的因在途预留被拒");
    const after = await list("owner");
    assert.equal(after.quota.usedBytes, 5 * MB);
    const over = await sendFile("owner", D.ownerPc, who.owner.id, D.ownerPhone, crypto.randomBytes(4 * MB), "over.bin");
    assert.equal(over.res.status, 507);
    const db = openDb();
    db.prepare("UPDATE drop_items SET expires_at = ? WHERE id = ?").run(Date.now() - 1000, ra.body.item.id);
    db.close();
    const ok = await sendFile("owner", D.ownerPc, who.owner.id, D.ownerPhone, crypto.randomBytes(4 * MB), "after.bin");
    assert.equal(ok.res.status, 201, "清理过期条目后可上传");
    await fetch(`${base}/api/drop/items/${ok.body.item.id}`, { method: "DELETE", headers: hdr("owner") });
    await sleep(100);
    assert.ok(!listDataFiles().some((f) => f.startsWith(".tmp-")));
  });

  await test("24 小时 TTL：过期条目立即不可见，定时清理删除行与文件并推送删除事件", async () => {
    const f = await sendFile("owner", D.ownerPc, who.family.id, D.familyPhone, Buffer.from("ttl payload"), "ttl.txt");
    const t = await sendText("owner", D.ownerPc, who.owner.id, D.ownerPhone, "ttl 文字");
    const db = openDb();
    const row = db.prepare("SELECT storage_key, expires_at, created_at FROM drop_items WHERE id = ?").get(f.body.item.id);
    assert.equal(Number(row.expires_at) - Number(row.created_at), 24 * 3600 * 1000);
    db.prepare("UPDATE drop_items SET expires_at = ? WHERE id IN (?, ?)").run(Date.now() - 1, f.body.item.id, t.body.item.id);
    db.close();
    assert.ok(!(await list("family")).items.some((i) => i.id === f.body.item.id));
    assert.equal((await fetch(`${base}${f.body.item.contentUrl}`, { headers: hdr("family") })).status, 404);
    await famSse.waitFor((e) => e.event === "drop-delete" && e.data.id === f.body.item.id, 5000);
    await phoneSse.waitFor((e) => e.event === "drop-delete" && e.data.id === t.body.item.id, 5000);
    assert.ok(!fs.existsSync(path.join(dataDir, row.storage_key)));
  });

  await test("移除设备：断开该设备的实时连接，之后不能再作为发件或目标设备", async () => {
    const temp = devId("own-temp");
    await register("owner", temp, { platform: "android" });
    const sse = await openSse({ Cookie: who.owner.cookie }, temp);
    await sse.waitFor((e) => e.event === "ready");
    assert.equal((await fetch(`${base}/api/drop/devices/${temp}`, { method: "DELETE", headers: hdr("owner") })).status, 200);
    await sleep(200);
    assert.equal(sse.ended, true);
    assert.ok(sse.events.some((e) => e.event === "device_removed" && e.data.deviceId === temp), "断开前必须先发送 device_removed 终止事件");
    assert.equal((await sendText("owner", temp, who.owner.id, D.ownerPhone, "x")).res.status, 400);
    assert.equal((await sendText("owner", D.ownerPc, who.owner.id, temp, "x")).res.status, 404);
  });

  await test("启动清理：旧版令牌表与旧条目表被移除；过期条目、孤儿文件、陈旧临时文件与 90 天未用设备被清理", async () => {
    for (const s of [phoneSse, pcSse, famSse, otherSse]) s.close();
    const keep = await sendFile("owner", D.ownerPc, who.owner.id, D.ownerPhone, Buffer.from("keep me"), "keep.txt");
    const gone = await sendFile("owner", D.ownerPc, who.owner.id, D.ownerPhone, Buffer.from("expire me"), "gone.txt");
    const stale = devId("own-stale");
    await register("owner", stale, { platform: "linux" });
    const db = openDb();
    const keepKey = db.prepare("SELECT storage_key FROM drop_items WHERE id = ?").get(keep.body.item.id).storage_key;
    const goneKey = db.prepare("SELECT storage_key FROM drop_items WHERE id = ?").get(gone.body.item.id).storage_key;
    db.prepare("UPDATE drop_items SET expires_at = ? WHERE id = ?").run(Date.now() - 1, gone.body.item.id);
    db.prepare("UPDATE drop_devices SET last_seen_at = ? WHERE device_id = ?").run(Date.now() - 91 * 24 * 3600 * 1000, stale);
    // 模拟早期令牌方案残留
    db.exec("CREATE TABLE IF NOT EXISTS drop_tokens (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT); INSERT INTO drop_tokens VALUES ('t1', 'u', 'h');");
    db.close();
    const orphan = path.join(dataDir, crypto.randomBytes(16).toString("hex"));
    const staleTmp = path.join(dataDir, `.tmp-${crypto.randomBytes(16).toString("hex")}`);
    const freshTmp = path.join(dataDir, `.tmp-${crypto.randomBytes(16).toString("hex")}`);
    fs.writeFileSync(orphan, "orphan");
    fs.writeFileSync(staleTmp, "stale");
    fs.writeFileSync(freshTmp, "fresh");
    const old = new Date(Date.now() - 2 * 3600 * 1000);
    fs.utimesSync(staleTmp, old, old);
    await ctx.restartHub();
    const db2 = openDb();
    const tables = db2.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'drop_%'").all().map((r) => r.name).sort();
    db2.close();
    // 旧版「设备令牌」表必须被移除；锁屏通知订阅与只能发送的快捷指令密钥（哈希）是新的独立表
    assert.deepEqual(tables, ["drop_devices", "drop_items", "drop_push_subscriptions", "drop_shortcut_tokens"], "旧版令牌表必须被移除");
    assert.ok(fs.existsSync(path.join(dataDir, keepKey)));
    assert.ok(!fs.existsSync(path.join(dataDir, goneKey)));
    assert.ok(!fs.existsSync(orphan) && !fs.existsSync(staleTmp));
    assert.ok(fs.existsSync(freshTmp));
    fs.unlinkSync(freshTmp);
    assert.ok(!(await devices("owner")).myDevices.some((d) => d.id === stale), "90 天未用的设备应被清理");
    assert.equal(await (await fetch(`${base}${keep.body.item.contentUrl}`, { headers: hdr("owner") })).text(), "keep me");
  });

  await test("Service Worker：/drop、/api/drop/* 与桌面登录配对一律直连网络，不进入任何缓存", async () => {
    const sw = fs.readFileSync(path.join(REPO_ROOT, "family-hub", "public", "family-sw.js"), "utf8");
    const start = sw.indexOf("function isStrictlyNetworkOnlyRequest(");
    let depth = 0;
    let end = -1;
    for (let i = sw.indexOf("{", start); i < sw.length; i++) {
      if (sw[i] === "{") depth++;
      else if (sw[i] === "}" && --depth === 0) {
        end = i + 1;
        break;
      }
    }
    const fn = vm.runInNewContext(`(${sw.slice(start, end)})`);
    const req = { headers: new Headers() };
    for (const p of ["/drop", "/drop/manifest.webmanifest", "/api/drop/items", "/api/drop/devices", `/api/drop/items/${"a".repeat(32)}/content`, `/api/drop/items/${"a".repeat(32)}/file`, "/api/drop/stream", "/api/drop/events", "/api/desktop/auth/poll", "/desktop-auth"]) {
      assert.equal(fn(req, new URL(`https://hub.example.com${p}`)), true, p);
    }
  });

  await test("Caddy：/drop、/api/drop/*、/desktop-auth 与 /api/desktop/* 转发到 family-hub，/api/drop/stream 与 /api/drop/events 走 SSE 无缓冲通道", async () => {
    const caddy = fs.readFileSync(path.join(REPO_ROOT, "Caddyfile"), "utf8");
    const sse = caddy.match(/@family_hub_sse\s*\{\s*path\s+([^\n]+)\n/);
    assert.ok(sse && sse[1].split(/\s+/).includes("/api/drop/stream") && sse[1].split(/\s+/).includes("/api/drop/events"));
    const hub = caddy.match(/@family_hub\s*\{\s*path\s+([^\n]+)\n/);
    const globs = hub[1].trim().split(/\s+/);
    for (const g of ["/drop", "/drop/*", "/api/drop", "/api/drop/*", "/desktop-auth", "/api/desktop", "/api/desktop/*"]) assert.ok(globs.includes(g), g);
    const sseHandle = caddy.slice(caddy.indexOf("handle @family_hub_sse"), caddy.indexOf("@family_hub {"));
    assert.match(sseHandle, /flush_interval -1/);
  });

  console.log(`=== Orange Drop relay tests: ${passed} passed ===`);
} finally {
  await ctx.stop();
}
