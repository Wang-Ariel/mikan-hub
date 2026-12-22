"use strict";

// 小橘传书 Web Push 锁屏收件通知（iOS 16.4+ 主屏幕 PWA 与标准浏览器）。零外部依赖：全部基于 node:crypto。
// - RFC 8291 消息加密（Content-Encoding: aes128gcm）：ECDH P-256 + HKDF-SHA256 + AES-128-GCM，单记录 rs=4096。
// - RFC 8292 VAPID：Authorization: vapid t=<ES256 JWT>, k=<65 字节未压缩公钥 base64url>。
// - VAPID 密钥首次启动时在 Hub 数据目录（与 family-hub.db 同目录）生成并以 0600 持久化（可用环境变量覆盖），
//   重启不丢失，社区部署零 Secret 开箱即用；附件目录保持只放条目文件。
// - 订阅只接受标准推送服务（Apple / FCM / Mozilla / WNS）的 https 地址，拒绝私网 IP、非 https 与任意域名；
//   发送时再按 DNS 解析结果拦截私网地址，且不跟随重定向，杜绝 SSRF。
// - 新条目创建后异步 best-effort 推送，绝不阻塞发送响应；404 / 410 自动清理失效订阅；失败记录脱敏的结构化日志与状态。
const crypto = require("node:crypto");
const dns = require("node:dns");
const fs = require("node:fs");
const https = require("node:https");
const net = require("node:net");
const path = require("node:path");

const NOTIFY_TITLE = "小橘传书";
const RECORD_SIZE = 4096;
const MAX_PAYLOAD_BYTES = 3072;
const MAX_ENDPOINT_LENGTH = 2048;
const MAX_SUBS_PER_DEVICE = 3;
const PUSH_TIMEOUT_MS = 10000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const JWT_TTL_SECONDS = 12 * 3600;
const DEFAULT_SUBJECT = "mailto:drop-push@example.com";
const KEY_FILE = "drop-vapid-keys.json";
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const B64U_RE = /^[A-Za-z0-9_-]+={0,2}$/;

// 标准 Web Push 服务：精确主机名或子域后缀（只认 443 端口的 https）
const PUSH_HOSTS = new Set(["web.push.apple.com", "fcm.googleapis.com", "updates.push.services.mozilla.com"]);
const PUSH_HOST_SUFFIXES = [".notify.windows.com"];

const INFO_KEY = Buffer.from("WebPush: info\0", "latin1");
const INFO_CEK = Buffer.from("Content-Encoding: aes128gcm\0", "latin1");
const INFO_NONCE = Buffer.from("Content-Encoding: nonce\0", "latin1");

function b64u(buf) {
  return Buffer.from(buf).toString("base64url");
}

function fromB64u(s) {
  if (typeof s !== "string" || !B64U_RE.test(s)) throw new Error("invalid base64url");
  return Buffer.from(s.replace(/=+$/, ""), "base64url");
}

function hkdf(ikm, salt, info, len) {
  return Buffer.from(crypto.hkdfSync("sha256", ikm, salt, info, len));
}

// 校验 65 字节未压缩 P-256 公钥确实在曲线上（无效点 computeSecret 会抛错）
function isValidP256Public(buf) {
  if (!Buffer.isBuffer(buf) || buf.length !== 65 || buf[0] !== 0x04) return false;
  try {
    const probe = crypto.createECDH("prime256v1");
    probe.generateKeys();
    probe.computeSecret(buf);
    return true;
  } catch (_e) {
    return false;
  }
}

// RFC 8291 §3–4：把明文加密成 aes128gcm 消息体（header = salt‖rs‖idlen‖keyid）。
// opts.salt / opts.asPrivateKey 仅供测试向量复现，生产每次随机。
function encryptAes128gcm(plaintext, uaPublic, authSecret, opts = {}) {
  const data = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(String(plaintext), "utf8");
  if (!isValidP256Public(uaPublic)) throw new Error("invalid p256dh");
  if (!Buffer.isBuffer(authSecret) || authSecret.length !== 16) throw new Error("invalid auth secret");
  const rs = opts.rs || RECORD_SIZE;
  const pad = Math.max(0, Number(opts.padding) || 0);
  if (data.length + 1 + pad + 16 > rs) throw new Error("payload too large for a single record");
  const ecdh = crypto.createECDH("prime256v1");
  if (opts.asPrivateKey) ecdh.setPrivateKey(opts.asPrivateKey);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(uaPublic);
  const ikm = hkdf(ecdhSecret, authSecret, Buffer.concat([INFO_KEY, uaPublic, asPublic]), 32);
  const salt = opts.salt || crypto.randomBytes(16);
  if (!Buffer.isBuffer(salt) || salt.length !== 16) throw new Error("invalid salt");
  const cek = hkdf(ikm, salt, INFO_CEK, 16);
  const nonce = hkdf(ikm, salt, INFO_NONCE, 12);
  const cipher = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  // 最后一条记录：明文 ‖ 0x02 分隔符 ‖ 可选 0x00 填充
  const record = Buffer.concat([data, Buffer.from([0x02]), Buffer.alloc(pad)]);
  const ciphertext = Buffer.concat([cipher.update(record), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(rs, 16);
  header[20] = asPublic.length;
  return Buffer.concat([header, asPublic, ciphertext]);
}

// 接收端解密（测试与自检用）：uaPrivateKey 为 32 字节私钥
function decryptAes128gcm(body, uaPrivateKey, authSecret) {
  const buf = Buffer.from(body);
  if (buf.length < 21 + 16) throw new Error("body too short");
  const salt = buf.subarray(0, 16);
  const rs = buf.readUInt32BE(16);
  const idlen = buf[20];
  const keyid = buf.subarray(21, 21 + idlen);
  const ciphertext = buf.subarray(21 + idlen);
  if (rs < 18 || ciphertext.length > rs || ciphertext.length < 17) throw new Error("bad record size");
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.setPrivateKey(uaPrivateKey);
  const uaPublic = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(keyid);
  const ikm = hkdf(ecdhSecret, authSecret, Buffer.concat([INFO_KEY, uaPublic, keyid]), 32);
  const cek = hkdf(ikm, salt, INFO_CEK, 16);
  const nonce = hkdf(ikm, salt, INFO_NONCE, 12);
  const decipher = crypto.createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  const record = Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - 16)), decipher.final()]);
  let end = record.length - 1;
  while (end >= 0 && record[end] === 0) end--;
  if (end < 0 || record[end] !== 0x02) throw new Error("missing last-record delimiter");
  return record.subarray(0, end);
}

// ---------- VAPID（RFC 8292） ----------
function keysFromPrivate(privateB64u) {
  const d = fromB64u(privateB64u);
  if (d.length !== 32) throw new Error("VAPID private key must be 32 bytes");
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.setPrivateKey(d);
  const pub = ecdh.getPublicKey();
  const privateKeyObject = crypto.createPrivateKey({
    key: { kty: "EC", crv: "P-256", d: b64u(d), x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) },
    format: "jwk",
  });
  return { publicKey: b64u(pub), privateKey: b64u(d), privateKeyObject };
}

function generateVapidKeys() {
  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = privateKey.export({ format: "jwk" });
  return keysFromPrivate(jwk.d);
}

function createVapidJwt(audience, subject, keys, nowMs = Date.now()) {
  const header = b64u(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const claims = b64u(JSON.stringify({ aud: audience, exp: Math.floor(nowMs / 1000) + JWT_TTL_SECONDS, sub: subject }));
  const signingInput = `${header}.${claims}`;
  const sig = crypto.sign("sha256", Buffer.from(signingInput), { key: keys.privateKeyObject, dsaEncoding: "ieee-p1363" });
  return `${signingInput}.${b64u(sig)}`;
}

function vapidAuthorization(endpoint, subject, keys, nowMs) {
  const aud = new URL(endpoint).origin;
  return `vapid t=${createVapidJwt(aud, subject, keys, nowMs)}, k=${keys.publicKey}`;
}

function cleanSubject(raw) {
  const s = String(raw || "").trim();
  return /^(mailto:[^\s@]+@[^\s@]+|https:\/\/[^\s]+)$/i.test(s) ? s : "";
}

// 公开站点地址 → 合规的 https:// origin（Apple 会校验 VAPID sub）：只认 https、去掉路径与 userinfo，
// 拒绝 IP、localhost 与 .local / .localhost / .internal / .lan 等内网后缀
function publicHttpsOrigin(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  let u;
  try {
    u = new URL(s);
  } catch (_e) {
    return "";
  }
  if (u.protocol !== "https:" || u.username || u.password) return "";
  const host = u.hostname.toLowerCase();
  if (!host.includes(".") || net.isIP(host.replace(/^\[|\]$/g, ""))) return "";
  if (/(^|\.)(localhost|local|internal|lan|home|test|invalid)$/.test(host)) return "";
  return u.origin;
}

// VAPID sub：显式配置（DROP_VAPID_SUBJECT，其次主应用的 VAPID_SUBJECT）→ 已有的公开站点地址变量推导的 https origin
// （DROP_PUBLIC_ORIGIN / PUBLIC_BASE_URL / APP_ORIGIN / APP_URL / APP_DOMAIN）→ 最后才用占位
const ORIGIN_ENV_KEYS = ["DROP_PUBLIC_ORIGIN", "PUBLIC_BASE_URL", "APP_ORIGIN", "APP_URL", "APP_DOMAIN"];

function resolveVapidSubject(env) {
  const e = env || {};
  for (const key of ["DROP_VAPID_SUBJECT", "VAPID_SUBJECT"]) {
    const v = cleanSubject(e[key]);
    if (v) return { subject: v, source: key };
  }
  for (const key of ORIGIN_ENV_KEYS) {
    const origin = publicHttpsOrigin(e[key]);
    if (origin) return { subject: origin, source: key };
  }
  return { subject: DEFAULT_SUBJECT, source: "placeholder" };
}

// 环境变量覆盖优先；否则读数据目录的密钥文件，没有就生成（0600，先写临时文件再原子替换）
function loadOrCreateVapidKeys(dataDir, env, log) {
  const envPub = String(env.DROP_VAPID_PUBLIC_KEY || "").trim();
  const envPriv = String(env.DROP_VAPID_PRIVATE_KEY || "").trim();
  if (envPub || envPriv) {
    try {
      const keys = keysFromPrivate(envPriv);
      if (keys.publicKey !== envPub.replace(/=+$/, "")) throw new Error("public key does not match private key");
      return { keys, source: "env" };
    } catch (err) {
      log("error", { evt: "drop_push_vapid_invalid", source: "env", reason: err.message });
      return { keys: null, source: "env", error: "invalid_env_keys" };
    }
  }
  const file = path.join(dataDir, KEY_FILE);
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    const keys = keysFromPrivate(raw.privateKey);
    if (raw.publicKey && raw.publicKey !== keys.publicKey) throw new Error("stored public key mismatch");
    try {
      if ((fs.statSync(file).mode & 0o077) !== 0) fs.chmodSync(file, 0o600);
    } catch (_e) {}
    return { keys, source: "file" };
  } catch (err) {
    if (err && err.code !== "ENOENT") {
      log("error", { evt: "drop_push_vapid_invalid", source: "file", reason: err.message });
      return { keys: null, source: "file", error: "invalid_key_file" };
    }
  }
  const keys = generateVapidKeys();
  const tmp = path.join(dataDir, `.${KEY_FILE}.${crypto.randomBytes(6).toString("hex")}`);
  fs.writeFileSync(tmp, JSON.stringify({ publicKey: keys.publicKey, privateKey: keys.privateKey, createdAt: new Date().toISOString() }), {
    mode: 0o600,
    flag: "wx",
  });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch (_e) {}
  fs.renameSync(tmp, file);
  log("info", { evt: "drop_push_vapid_generated" });
  return { keys, source: "generated" };
}

// ---------- 订阅地址白名单与私网拦截 ----------
const PRIVATE_V4 = new net.BlockList();
for (const [a, p] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
]) {
  PRIVATE_V4.addSubnet(a, p, "ipv4");
}
const PRIVATE_V6 = new net.BlockList();
for (const [a, p] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
  ["2001:db8::", 32],
  ["64:ff9b::", 96],
]) {
  PRIVATE_V6.addSubnet(a, p, "ipv6");
}

function isPrivateAddress(addr) {
  const a = String(addr || "").replace(/^\[|\]$/g, "");
  const fam = net.isIP(a);
  if (fam === 4) return PRIVATE_V4.check(a, "ipv4");
  if (fam === 6) {
    const mapped = a.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
    if (mapped) return PRIVATE_V4.check(mapped[1], "ipv4");
    return PRIVATE_V6.check(a, "ipv6");
  }
  return true;
}

function parseTestOrigins(raw) {
  const set = new Set();
  for (const part of String(raw || "").split(",")) {
    const s = part.trim();
    if (!s) continue;
    try {
      const u = new URL(s);
      if (u.protocol === "https:") set.add(u.origin);
    } catch (_e) {}
  }
  return set;
}

function isPushHost(host) {
  if (PUSH_HOSTS.has(host)) return true;
  return PUSH_HOST_SUFFIXES.some((sfx) => host.endsWith(sfx) && /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host.slice(0, -sfx.length)));
}

function validateEndpoint(raw, testOrigins) {
  if (typeof raw !== "string" || !raw || raw.length > MAX_ENDPOINT_LENGTH) return { ok: false, reason: "invalid_endpoint" };
  let u;
  try {
    u = new URL(raw);
  } catch (_e) {
    return { ok: false, reason: "invalid_endpoint" };
  }
  if (u.protocol !== "https:") return { ok: false, reason: "endpoint_not_https" };
  if (u.username || u.password) return { ok: false, reason: "invalid_endpoint" };
  if (testOrigins && testOrigins.has(u.origin)) return { ok: true, url: u, test: true };
  const host = u.hostname.toLowerCase();
  if (net.isIP(host.replace(/^\[|\]$/g, ""))) return { ok: false, reason: "endpoint_ip_literal" };
  if (u.port && u.port !== "443") return { ok: false, reason: "endpoint_port" };
  if (!isPushHost(host)) return { ok: false, reason: "endpoint_not_allowed" };
  return { ok: true, url: u, test: false };
}

// 发送前按 DNS 结果再拦一次：白名单域名若被解析到私网地址同样拒绝
function guardedLookup(hostname, options, callback) {
  const opts = typeof options === "object" && options ? options : {};
  dns.lookup(hostname, Object.assign({}, opts, { all: true }), (err, addresses) => {
    if (err) return callback(err);
    const list = Array.isArray(addresses) ? addresses : [];
    if (!list.length || list.some((a) => isPrivateAddress(a.address))) {
      return callback(Object.assign(new Error("push endpoint resolves to a private address"), { code: "EPUSHPRIVATE" }));
    }
    if (opts.all) return callback(null, list);
    return callback(null, list[0].address, list[0].family);
  });
}

// 推送结果 → 固定的脱敏失败分类（null 表示成功）：绝不包含 endpoint、令牌或响应内容
function classifyPushOutcome(result) {
  const r = result || {};
  const err = r.error ? String(r.error) : "";
  if (err === "timeout" || err === "ETIMEDOUT") return "timeout";
  if (err === "response_error" || err === "response_too_large") return err;
  if (err === "EPUSHPRIVATE") return "blocked_address";
  if (err === "encrypt_failed" || err === "vapid_sign_failed" || err === "invalid_endpoint") return err;
  if (err) return "network_error";
  const status = Number(r.status) || 0;
  if (status >= 200 && status < 300) return null;
  if (status === 429) return "http_429";
  if (status >= 500) return "http_5xx";
  if (status >= 400) return "http_4xx";
  return "network_error";
}

// ---------- 通知内容（脱敏、限长） ----------
function truncateChars(s, max) {
  const chars = Array.from(String(s || ""));
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : chars.join("");
}

function squash(s) {
  return String(s || "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function buildNotificationPayload(row, senderLabel) {
  const kindLabel = row.kind === "text" ? "文字" : row.kind === "image" ? "图片" : "文件";
  const detail = truncateChars(squash(row.kind === "text" ? row.text_content : row.filename) || kindLabel, 80);
  const who = truncateChars(squash(senderLabel), 24);
  return {
    title: NOTIFY_TITLE,
    body: `${who ? `${who} ` : ""}发来${kindLabel}：${detail}`,
    tag: `xiaoju-drop-${row.id}`,
    url: "/drop",
    target: "/drop",
    kind: "xiaoju-drop",
    id: row.id,
  };
}

function install(app, core) {
  const env = core.env || process.env;
  const testOrigins = parseTestOrigins(env.DROP_PUSH_TEST_ENDPOINT_ORIGINS);
  const disabledByEnv = String(env.DROP_PUSH_ENABLED || "").trim().toLowerCase() === "false";
  const subjectInfo = resolveVapidSubject(env);
  const subject = subjectInfo.subject;
  const ttlSeconds = Math.max(60, Math.min(Number(core.ttlSeconds) || 86400, 86400));
  // 单次推送的总超时（毫秒），可用 DROP_PUSH_TIMEOUT_MS 调整（200–60000）
  const pushTimeoutMs = (() => {
    const n = Number(env.DROP_PUSH_TIMEOUT_MS);
    return Number.isFinite(n) && n > 0 ? Math.min(60000, Math.max(200, Math.floor(n))) : PUSH_TIMEOUT_MS;
  })();
  let vapid = null;
  let vapidError = "";
  const inflight = new Set();

  // 结构化日志：只记主机名、状态码与订阅 id 前缀，绝不打印密钥、完整 endpoint 或推送令牌
  function log(level, obj) {
    const line = JSON.stringify(Object.assign({ at: new Date().toISOString() }, obj));
    if (level === "error") console.error(`[drop-push] ${line}`);
    else if (level === "warn") console.warn(`[drop-push] ${line}`);
    else console.log(`[drop-push] ${line}`);
  }

  function enabled() {
    return Boolean(vapid) && !disabledByEnv;
  }

  function initSchema(d) {
    d.exec(`
      CREATE TABLE IF NOT EXISTS drop_push_subscriptions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        endpoint TEXT NOT NULL UNIQUE,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_attempt_at INTEGER,
        last_success_at INTEGER,
        last_status INTEGER,
        last_error TEXT,
        failure_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_drop_push_user_device ON drop_push_subscriptions(user_id, device_id, created_at);
    `);
  }

  function subToApi(row) {
    if (!row) return null;
    return {
      lastStatus: row.last_status == null ? null : Number(row.last_status),
      lastError: row.last_error || null,
      lastAttemptAt: row.last_attempt_at == null ? null : Number(row.last_attempt_at),
      lastSuccessAt: row.last_success_at == null ? null : Number(row.last_success_at),
    };
  }

  function parseKeys(body) {
    const sub = body && typeof body.subscription === "object" && body.subscription ? body.subscription : body || {};
    const keys = sub.keys && typeof sub.keys === "object" ? sub.keys : {};
    let p256dh;
    let auth;
    try {
      p256dh = fromB64u(String(keys.p256dh || ""));
      auth = fromB64u(String(keys.auth || ""));
    } catch (_e) {
      return { ok: false };
    }
    if (!isValidP256Public(p256dh) || auth.length !== 16) return { ok: false };
    return { ok: true, endpoint: sub.endpoint, p256dh: b64u(p256dh), auth: b64u(auth) };
  }

  // ---------- 路由（均需 Orange Hub 登录态） ----------
  app.get("/api/drop/push/vapid-public-key", (req, res) => {
    const user = core.requireUser(req, res);
    if (!user) return;
    const out = { publicKey: enabled() ? vapid.publicKey : null, enabled: enabled() };
    const deviceId = typeof req.query.deviceId === "string" ? req.query.deviceId : "";
    if (deviceId && core.getDevice(user.id, deviceId)) {
      const row = core
        .db()
        .prepare("SELECT * FROM drop_push_subscriptions WHERE user_id = ? AND device_id = ? ORDER BY updated_at DESC LIMIT 1")
        .get(user.id, deviceId);
      out.subscribed = Boolean(row);
      out.subscription = subToApi(row);
    }
    res.json(out);
  });

  app.post("/api/drop/push/subscribe", (req, res) => {
    const user = core.requireWriter(req, res);
    if (!user) return;
    if (!enabled()) return core.jsonError(res, 503, "push_disabled", "锁屏通知暂不可用");
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const deviceId = String(body.deviceId || "");
    if (!DEVICE_ID_RE.test(deviceId) || !core.getDevice(user.id, deviceId)) {
      return core.jsonError(res, 400, "device_not_registered", "本机尚未登记，请刷新页面后重试");
    }
    const parsed = parseKeys(body);
    if (!parsed.ok) return core.jsonError(res, 400, "invalid_subscription", "通知订阅信息无效");
    const check = validateEndpoint(parsed.endpoint, testOrigins);
    if (!check.ok) return core.jsonError(res, 400, check.reason, "不支持的通知服务地址");
    const endpoint = check.url.href;
    const d = core.db();
    const now = Date.now();
    const existing = d.prepare("SELECT * FROM drop_push_subscriptions WHERE endpoint = ?").get(endpoint);
    let id = existing ? existing.id : crypto.randomBytes(16).toString("hex");
    if (existing) {
      // 同一浏览器订阅换了账号或设备：以最新登记为准，旧绑定随之失效
      d.prepare(
        `UPDATE drop_push_subscriptions SET user_id = ?, device_id = ?, p256dh = ?, auth = ?, updated_at = ?, failure_count = 0, last_error = NULL
         WHERE id = ?`
      ).run(user.id, deviceId, parsed.p256dh, parsed.auth, now, id);
    } else {
      d.prepare(
        `INSERT INTO drop_push_subscriptions (id, user_id, device_id, endpoint, p256dh, auth, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(id, user.id, deviceId, endpoint, parsed.p256dh, parsed.auth, now, now);
    }
    // 单设备限额：只保留最近的 3 个订阅（浏览器轮换订阅时旧的自然淘汰）
    const mine = d
      .prepare("SELECT id FROM drop_push_subscriptions WHERE user_id = ? AND device_id = ? ORDER BY updated_at DESC, created_at DESC")
      .all(user.id, deviceId);
    for (const extra of mine.slice(MAX_SUBS_PER_DEVICE)) d.prepare("DELETE FROM drop_push_subscriptions WHERE id = ?").run(extra.id);
    res.status(existing ? 200 : 201).json({ ok: true, subscribed: true, created: !existing });
  });

  app.delete("/api/drop/push/subscribe", (req, res) => {
    const user = core.requireWriter(req, res);
    if (!user) return;
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const endpoint = typeof body.endpoint === "string" ? body.endpoint : "";
    const deviceId = String(body.deviceId || (typeof req.query.deviceId === "string" ? req.query.deviceId : ""));
    const d = core.db();
    let removed = 0;
    if (endpoint) {
      let href = endpoint;
      try {
        href = new URL(endpoint).href;
      } catch (_e) {}
      removed = Number(d.prepare("DELETE FROM drop_push_subscriptions WHERE user_id = ? AND endpoint = ?").run(user.id, href).changes) || 0;
    } else if (DEVICE_ID_RE.test(deviceId)) {
      removed = Number(d.prepare("DELETE FROM drop_push_subscriptions WHERE user_id = ? AND device_id = ?").run(user.id, deviceId).changes) || 0;
    } else {
      return core.jsonError(res, 400, "invalid_request", "请指定要关闭通知的设备");
    }
    res.json({ ok: true, removed, subscribed: false });
  });

  // ---------- 发送 ----------
  // 一次推送请求的完整生命周期：总超时（覆盖 DNS / 连接 / TLS / 等响应 / 读响应体全程，不只是 socket 空闲）、
  // 响应体字节硬上限、响应流中途 error / aborted 均判失败，绝不被已拿到的 HTTP 状态码掩盖；只会 resolve 一次。
  function postPush(sub, bodyBuf, test) {
    return new Promise((resolve) => {
      let url;
      try {
        url = new URL(sub.endpoint);
      } catch (_e) {
        return resolve({ status: 0, error: "invalid_endpoint" });
      }
      let authorization;
      try {
        authorization = vapidAuthorization(sub.endpoint, subject, vapid);
      } catch (_e) {
        return resolve({ status: 0, error: "vapid_sign_failed" });
      }
      let settled = false;
      let status = 0;
      let req = null;
      let deadline = null;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (deadline) clearTimeout(deadline);
        resolve(result);
      };
      const abort = (error) => {
        finish({ status, error });
        if (req) req.destroy();
      };
      deadline = setTimeout(() => abort("timeout"), pushTimeoutMs);
      if (typeof deadline.unref === "function") deadline.unref();
      try {
        req = https.request(url, {
          method: "POST",
          headers: {
            TTL: String(ttlSeconds),
            Urgency: "high",
            "Content-Encoding": "aes128gcm",
            "Content-Type": "application/octet-stream",
            "Content-Length": String(bodyBuf.length),
            Authorization: authorization,
          },
          lookup: test ? undefined : guardedLookup,
        });
      } catch (_e) {
        return finish({ status: 0, error: "network_error" });
      }
      req.on("response", (res) => {
        status = res.statusCode || 0;
        let received = 0;
        res.on("data", (chunk) => {
          received += chunk.length;
          if (received > MAX_RESPONSE_BYTES) abort("response_too_large");
        });
        res.on("aborted", () => abort("response_error"));
        res.on("error", () => abort("response_error"));
        res.on("end", () => finish({ status }));
        res.on("close", () => {
          // close 先于 end：响应体没读完连接就断了
          if (!res.complete) abort("response_error");
        });
      });
      req.on("error", (err) => {
        if (status) return abort("response_error");
        finish({ status: 0, error: (err && err.code) || "network_error" });
      });
      req.end(bodyBuf);
    });
  }

  async function deliver(sub, payloadBuf) {
    const host = (() => {
      try {
        return new URL(sub.endpoint).hostname;
      } catch (_e) {
        return "invalid";
      }
    })();
    const check = validateEndpoint(sub.endpoint, testOrigins);
    let result;
    if (!check.ok) {
      result = { status: 0, error: check.reason };
    } else {
      let bodyBuf;
      try {
        bodyBuf = encryptAes128gcm(payloadBuf, fromB64u(sub.p256dh), fromB64u(sub.auth));
      } catch (err) {
        result = { status: 0, error: "encrypt_failed" };
        log("error", { evt: "drop_push_encrypt_failed", host, sub: sub.id.slice(0, 8), reason: err && err.message });
      }
      if (bodyBuf) result = await postPush(sub, bodyBuf, check.test);
    }
    const now = Date.now();
    const d = core.db();
    const category = check.ok ? classifyPushOutcome(result) : check.reason;
    if (result.status === 404 || result.status === 410 || !check.ok) {
      d.prepare("DELETE FROM drop_push_subscriptions WHERE id = ?").run(sub.id);
      log("warn", { evt: "drop_push_subscription_removed", host, status: result.status, error: category, sub: sub.id.slice(0, 8) });
      return { outcome: "removed", status: result.status };
    }
    if (!category) {
      d.prepare(
        "UPDATE drop_push_subscriptions SET last_attempt_at = ?, last_success_at = ?, last_status = ?, last_error = NULL, failure_count = 0 WHERE id = ?"
      ).run(now, now, result.status, sub.id);
      return { outcome: "sent", status: result.status };
    }
    d.prepare(
      "UPDATE drop_push_subscriptions SET last_attempt_at = ?, last_status = ?, last_error = ?, failure_count = failure_count + 1 WHERE id = ?"
    ).run(now, result.status || null, category, sub.id);
    // 逐订阅脱敏日志：只有主机名、状态码、固定失败分类与订阅 id 前缀
    log("warn", { evt: "drop_push_failed", host, status: result.status || null, error: category, sub: sub.id.slice(0, 8) });
    return { outcome: "failed", status: result.status, error: category };
  }

  function recipientsFor(row) {
    const d = core.db();
    const subs = row.to_device_id
      ? d.prepare("SELECT * FROM drop_push_subscriptions WHERE user_id = ? AND device_id = ?").all(row.to_user_id, row.to_device_id)
      : d.prepare("SELECT * FROM drop_push_subscriptions WHERE user_id = ?").all(row.to_user_id);
    // 排除发送方本机：自己发出的内容不在本机锁屏上再响一次
    return subs.filter((s) => !(s.user_id === row.from_user_id && s.device_id === row.from_device_id));
  }

  // 返回本次推送的明确结果（attempted / sent / failed / removed），并写入每个订阅的状态
  async function notifyNow(row) {
    const summary = { item: row.id, attempted: 0, sent: 0, failed: 0, removed: 0, skipped: "" };
    if (!enabled()) {
      summary.skipped = vapidError || "disabled";
      return summary;
    }
    const subs = recipientsFor(row);
    if (!subs.length) return summary;
    const sender = row.from_user_id === row.to_user_id ? core.deviceName(row.from_user_id, row.from_device_id, row.from_device_name) : core.userName(row.from_user_id);
    let payload = buildNotificationPayload(row, sender);
    let buf = Buffer.from(JSON.stringify(payload), "utf8");
    if (buf.length > MAX_PAYLOAD_BYTES) {
      payload = Object.assign(payload, { body: truncateChars(payload.body, 60) });
      buf = Buffer.from(JSON.stringify(payload), "utf8");
    }
    summary.attempted = subs.length;
    const results = await Promise.all(
      subs.map((s) =>
        deliver(s, buf).catch((err) => {
          // 意外异常（如数据库写失败）也逐订阅留下脱敏分类日志：只有订阅 id 前缀与内部分类 / 错误码
          log("error", {
            evt: "drop_push_failed",
            sub: s.id.slice(0, 8),
            error: "internal_error",
            code: err && err.code ? String(err.code).slice(0, 40) : "exception",
          });
          return { outcome: "failed", error: "internal_error" };
        })
      )
    );
    for (const r of results) summary[r.outcome] = (summary[r.outcome] || 0) + 1;
    log(summary.failed ? "warn" : "info", Object.assign({ evt: "drop_push_summary" }, summary));
    return summary;
  }

  // 新条目创建后调用：下一轮事件循环再推送，绝不阻塞或影响发送响应
  function notifyItem(row) {
    if (!row || !enabled()) return;
    const p = new Promise((resolve) => setImmediate(resolve))
      .then(() => notifyNow(row))
      .catch((err) => log("error", { evt: "drop_push_exception", item: row.id, reason: err && err.message ? err.message : String(err) }))
      .finally(() => inflight.delete(p));
    inflight.add(p);
  }

  function forgetDevice(userId, deviceId) {
    try {
      core.db().prepare("DELETE FROM drop_push_subscriptions WHERE user_id = ? AND device_id = ?").run(userId, deviceId);
    } catch (_e) {}
  }

  return {
    initSchema,
    start(dataDir) {
      if (disabledByEnv) {
        vapidError = "disabled_by_env";
        log("info", { evt: "drop_push_disabled", reason: vapidError });
        return;
      }
      try {
        const r = loadOrCreateVapidKeys(dataDir, env, log);
        vapid = r.keys;
        vapidError = r.error || "";
        // 只记录 sub 的来源；占位时提醒运维配置，Apple 推送服务可能拒收占位联系人
        log(subjectInfo.source === "placeholder" ? "warn" : "info", { evt: "drop_push_vapid_subject", source: subjectInfo.source });
      } catch (err) {
        vapid = null;
        vapidError = "vapid_init_failed";
        log("error", { evt: "drop_push_vapid_init_failed", reason: err && err.message ? err.message : String(err) });
      }
    },
    notifyItem,
    notifyNow,
    forgetDevice,
    get enabled() {
      return enabled();
    },
    get publicKey() {
      return vapid ? vapid.publicKey : null;
    },
    idle() {
      return Promise.all([...inflight]);
    },
  };
}

module.exports = {
  install,
  encryptAes128gcm,
  decryptAes128gcm,
  createVapidJwt,
  vapidAuthorization,
  resolveVapidSubject,
  publicHttpsOrigin,
  generateVapidKeys,
  keysFromPrivate,
  loadOrCreateVapidKeys,
  validateEndpoint,
  classifyPushOutcome,
  MAX_RESPONSE_BYTES,
  parseTestOrigins,
  isPrivateAddress,
  buildNotificationPayload,
  KEY_FILE,
};
