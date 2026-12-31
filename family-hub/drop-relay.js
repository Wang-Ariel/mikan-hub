"use strict";

// 小橘传书（Orange Drop，跨设备瞬传）：家人之间「选设备 / 选家人」秒传文字、截图与文件（AirDrop / LocalSend 式体验）。
// 原生契约 /api/drop/*（Android App、Windows 客户端与未来完整桌面端），外加专供 iPhone 主屏幕收件的极简 PWA /drop。
// - 鉴权完全复用 Mikan Hub 登录态 Cookie，不签发任何令牌；所有写操作校验同源。
// - 设备：原生客户端启动后静默登记（drop_devices，按 user_id + device_id 隔离），有活跃 SSE 即为在线。
// - 定向：每条记录绑定 from_user/from_device 与 to_user（to_device 为空表示发给该成员名下任意设备），
//   只有发件人与目标接收人可见、可下载、可删除。
// - 附件存独立目录，磁盘名只用随机 storage_key，用户文件名仅用于下载展示，不存在路径穿越。
// - 默认 24 小时过期；启动与定时清理过期条目、临时文件、孤儿文件与长期未使用的设备。
// - 锁屏通知（drop-push.js，Web Push）与 iOS 快捷指令直发（drop-shortcut.js）作为独立模块挂在同一套条目与设备之上。
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { once } = require("node:events");
const dropPush = require("./drop-push");
const dropShortcut = require("./drop-shortcut");

// 对外展示名（PWA 标题 / 主屏幕名称）；主 App 与桌面登录确认页仍叫 Mikan Hub
const DROP_BRAND = "小橘传书";
const HARD_MAX_FILE_BYTES = 50 * 1024 * 1024;
const DEFAULT_TOTAL_QUOTA_BYTES = 500 * 1024 * 1024;
const MAX_TEXT_CHARS = 100000;
const MAX_FIELD_BYTES = 256 * 1024;
const MAX_PART_HEADER_BYTES = 16 * 1024;
const MAX_ITEMS_PER_USER = 200;
const MAX_DEVICES_PER_USER = 20;
const MAX_STREAMS_PER_USER = 12;
const DEVICE_STALE_MS = 90 * 24 * 3600 * 1000;
const DEVICE_TOUCH_INTERVAL_MS = 60 * 1000;
const TMP_MAX_AGE_MS = 60 * 60 * 1000;

const ID_RE = /^[a-f0-9]{32}$/;
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const STORAGE_KEY_RE = /^[a-f0-9]{32}$/;
const TMP_FILE_RE = /^\.tmp-[a-f0-9]{32}$/;
const PLATFORMS = new Map([
  ["iphone", "iPhone"],
  ["ipad", "iPad"],
  ["android", "Android 手机"],
  ["harmony", "鸿蒙手机"],
  ["windows", "Windows 电脑"],
  ["mac", "Mac"],
  ["linux", "Linux 电脑"],
  ["other", "浏览器"],
]);

// 只有这些栅格图片才以 image 类型内联展示；SVG 等一律按普通文件下载。
const SAFE_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/heic",
  "image/heif",
  "image/bmp",
]);
const EXT_MIME = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".avif", "image/avif"],
  [".heic", "image/heic"],
  [".heif", "image/heif"],
  [".bmp", "image/bmp"],
  [".pdf", "application/pdf"],
  [".txt", "text/plain"],
  [".zip", "application/zip"],
]);

function clampInt(raw, def, min, max) {
  const n = Number(raw);
  if (!Number.isFinite(n) || raw === "" || raw == null) return def;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function readConfig(env, hubDbPath) {
  const ttlHours = clampInt(env.DROP_TTL_HOURS, 24, 1, 168);
  return {
    dataDir: String(env.DROP_DATA_DIR || "").trim() || path.join(path.dirname(hubDbPath), "drop"),
    ttlMs: ttlHours * 3600 * 1000,
    ttlHours,
    maxFileBytes: clampInt(env.DROP_MAX_FILE_BYTES, HARD_MAX_FILE_BYTES, 1024, HARD_MAX_FILE_BYTES),
    totalQuotaBytes: clampInt(env.DROP_TOTAL_QUOTA_BYTES, DEFAULT_TOTAL_QUOTA_BYTES, 1024 * 1024, 20 * 1024 * 1024 * 1024),
    sweepIntervalMs: clampInt(env.DROP_SWEEP_INTERVAL_MS, 10 * 60 * 1000, 1000, 60 * 60 * 1000),
    heartbeatMs: clampInt(env.DROP_SSE_HEARTBEAT_MS, 25000, 500, 60000),
  };
}

function randomHex(bytes = 16) {
  return crypto.randomBytes(bytes).toString("hex");
}

function cleanLabel(raw, max = 40) {
  let s = String(raw == null ? "" : raw);
  if (/%[0-9A-Fa-f]{2}/.test(s)) {
    try {
      s = decodeURIComponent(s);
    } catch (_e) {}
  }
  return s.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

function sanitizeFilename(raw, fallback) {
  let s = String(raw == null ? "" : raw);
  if (/%[0-9A-Fa-f]{2}/.test(s)) {
    try {
      s = decodeURIComponent(s);
    } catch (_e) {}
  }
  try {
    s = s.normalize("NFC");
  } catch (_e) {}
  s = s.replace(/[\u0000-\u001f\u007f]/g, "");
  s = s.split(/[\\/]/).pop() || "";
  s = s.replace(/[<>:"|?*]/g, "_").trim();
  s = s.replace(/^[.\s]+/, "").replace(/[.\s]+$/, "");
  if (!s) s = fallback;
  if (s.length > 160) {
    const ext = path.extname(s).slice(0, 16);
    s = s.slice(0, 160 - ext.length) + ext;
  }
  return s;
}

function normalizeMime(raw) {
  const base = String(raw || "").split(";")[0].trim().toLowerCase();
  return /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/.test(base) ? base : "";
}

function sniffImageMime(head) {
  if (!head || head.length < 4) return "";
  if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return "image/png";
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
  if (head.slice(0, 4).toString("latin1") === "GIF8") return "image/gif";
  if (head.length >= 12 && head.slice(0, 4).toString("latin1") === "RIFF" && head.slice(8, 12).toString("latin1") === "WEBP") {
    return "image/webp";
  }
  if (head[0] === 0x42 && head[1] === 0x4d) return "image/bmp";
  return "";
}

// 决定最终 MIME 与 kind：声明类型、扩展名与文件头一致才认定为可内联图片。
// 各平台对 ZIP 的叫法不同（Windows 浏览器常报 application/x-zip-compressed）：文件夹打包上传统一记为 application/zip。
const ZIP_MIME_ALIASES = new Set(["application/x-zip-compressed", "application/x-zip", "multipart/x-zip", "application/zip-compressed"]);

function classifyFile(declaredMime, filename, head) {
  let mime = normalizeMime(declaredMime);
  if (ZIP_MIME_ALIASES.has(mime)) mime = "application/zip";
  if (!mime || mime === "application/octet-stream" || mime === "text/plain") {
    const byExt = EXT_MIME.get(path.extname(filename).toLowerCase()) || "";
    if (byExt && (!mime || mime === "application/octet-stream")) mime = byExt;
  }
  const sniffed = sniffImageMime(head);
  if (sniffed && (!mime || mime === "application/octet-stream" || SAFE_IMAGE_MIMES.has(mime))) {
    return { mime: sniffed, kind: "image" };
  }
  if (SAFE_IMAGE_MIMES.has(mime) && (mime === "image/heic" || mime === "image/heif" || mime === "image/avif")) {
    // HEIC/AVIF 无简单魔数，按 ISO BMFF ftyp 判断
    if (head && head.length >= 12 && head.slice(4, 8).toString("latin1") === "ftyp") return { mime, kind: "image" };
  }
  if (!mime) mime = "application/octet-stream";
  return { mime, kind: "file" };
}

function defaultFilename(mime, now) {
  const stamp = new Date(now).toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
  const ext = { "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp", "image/bmp": ".bmp" }[mime] || ".bin";
  return `drop-${stamp}${ext}`;
}

function contentDisposition(type, filename) {
  const ascii = String(filename).replace(/[^\x20-\x7e]/g, "_").replace(/["\\%]/g, "_");
  return `${type}; filename="${ascii || "download"}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

function jsonError(res, status, error, message, extra) {
  res.set("Cache-Control", "private, no-store");
  return res.status(status).json(Object.assign({ statusCode: status, error, message }, extra || {}));
}

function getHeader(req, name) {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v == null ? "" : String(v);
}

function firstScalar(...vals) {
  for (const v of vals) {
    if (typeof v === "string" && v !== "") return v;
  }
  return "";
}

// 丢弃剩余请求体（最多 maxBytes），之后再返回错误响应，客户端能正常读到状态码。
async function drainBody(req, maxBytes) {
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      req.destroy();
      return false;
    }
  }
  return true;
}

function parsePartHeaders(raw) {
  const headers = {};
  for (const line of raw.split("\r\n")) {
    const i = line.indexOf(":");
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  const disp = headers["content-disposition"] || "";
  const nameM = disp.match(/(?:^|;)\s*name="([^"]*)"/i);
  let filename = null;
  const starM = disp.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/);
  if (starM) {
    try {
      filename = decodeURIComponent(starM[1].trim());
    } catch (_e) {
      filename = starM[1].trim();
    }
  } else {
    const fnM = disp.match(/(?:^|;)\s*filename="((?:[^"\\]|\\.)*)"/i);
    if (fnM) filename = fnM[1].replace(/\\(.)/g, "$1");
  }
  return { name: nameM ? nameM[1] : "", filename, contentType: headers["content-type"] || "" };
}

// 零依赖流式 multipart 解析：只接收第一个 name="file" 的文件分段（落盘、限大小），其余为小文本字段。
async function streamMultipart(req, boundary, { tmpPath, limit }) {
  const delim = Buffer.from(`\r\n--${boundary}`);
  const fields = {};
  let file = null;
  let ws = null;
  let state = "preamble";
  let buf = Buffer.from("\r\n");
  let part = null;
  let total = 0;
  const hardStop = limit + Math.max(8 * 1024 * 1024, limit);
  let aborted = false;
  let writeError = null;
  const failWrite = () => Object.assign(new Error("write failed"), { code: "write_failed", cause: writeError });

  async function emit(data) {
    if (!part || data.length === 0) return;
    if (part.isFile) {
      if (part.overflow) return;
      if (part.size + data.length > limit) {
        part.overflow = true;
        return;
      }
      if (writeError) throw failWrite();
      if (part.head.length < 16) part.head = Buffer.concat([part.head, data.subarray(0, 16 - part.head.length)]);
      part.size += data.length;
      if (!ws.write(data)) {
        try {
          await once(ws, "drain");
        } catch (_e) {
          throw failWrite();
        }
      }
    } else if (part.isField) {
      if (part.size + data.length > MAX_FIELD_BYTES) {
        part.overflow = true;
        return;
      }
      part.size += data.length;
      part.chunks.push(data);
    }
  }

  async function endPart() {
    if (!part) return;
    if (part.isFile) {
      if (!writeError) {
        await new Promise((resolve) => {
          ws.once("finish", resolve);
          ws.once("error", resolve);
          ws.end();
        });
      }
      ws.destroy();
      await waitClosed(ws);
      ws = null;
      if (writeError) throw failWrite();
      file = { filename: part.filename, contentType: part.contentType, size: part.size, overflow: part.overflow, head: part.head };
    } else if (part.isField && !part.overflow) {
      fields[part.name] = Buffer.concat(part.chunks).toString("utf8");
    }
    part = null;
  }

  async function process() {
    for (;;) {
      if (state === "preamble") {
        const idx = buf.indexOf(delim);
        if (idx === -1) {
          if (buf.length > delim.length) buf = buf.subarray(buf.length - delim.length);
          return;
        }
        buf = buf.subarray(idx + delim.length);
        state = "after";
      } else if (state === "after") {
        if (buf.length < 2) return;
        if (buf[0] === 0x2d && buf[1] === 0x2d) {
          state = "done";
          return;
        }
        if (buf[0] === 0x0d && buf[1] === 0x0a) {
          buf = buf.subarray(2);
          state = "headers";
        } else {
          throw Object.assign(new Error("bad multipart"), { code: "bad_multipart" });
        }
      } else if (state === "headers") {
        const idx = buf.indexOf("\r\n\r\n");
        if (idx === -1) {
          if (buf.length > MAX_PART_HEADER_BYTES) throw Object.assign(new Error("bad multipart"), { code: "bad_multipart" });
          return;
        }
        const h = parsePartHeaders(buf.subarray(0, idx).toString("utf8"));
        buf = buf.subarray(idx + 4);
        if (h.filename !== null && h.name === "file" && !file && !ws) {
          ws = fs.createWriteStream(tmpPath, { flags: "wx" });
          ws.on("error", (err) => {
            if (!writeError) writeError = err;
          });
          part = { isFile: true, filename: h.filename, contentType: h.contentType, size: 0, overflow: false, head: Buffer.alloc(0) };
        } else if (h.filename === null && h.name) {
          part = { isField: true, name: h.name, size: 0, chunks: [], overflow: false };
        } else {
          part = { skip: true };
        }
        state = "body";
      } else if (state === "body") {
        const idx = buf.indexOf(delim);
        if (idx === -1) {
          const safe = buf.length - (delim.length - 1);
          if (safe > 0) {
            await emit(buf.subarray(0, safe));
            buf = buf.subarray(safe);
          }
          return;
        }
        await emit(buf.subarray(0, idx));
        await endPart();
        buf = buf.subarray(idx + delim.length);
        state = "after";
      } else {
        return;
      }
    }
  }

  try {
    for await (const chunk of req) {
      total += chunk.length;
      if (total > hardStop) {
        aborted = true;
        req.destroy();
        break;
      }
      if (state === "done") continue;
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      await process();
    }
  } finally {
    if (ws) {
      ws.end();
      ws.destroy();
      await waitClosed(ws);
    }
  }
  if (writeError) throw failWrite();
  const fileOverflow = Boolean((file && file.overflow) || (part && part.isFile && part.overflow));
  return { fields, file, complete: state === "done", aborted, fileOverflow };
}

// 原始二进制请求体落盘（快捷指令「文件」直传）：完整托管写流生命周期——
// 写流任何时刻的 error（打不开 / 写失败 / 关闭失败）与读流中途出错（客户端断开）都会被感知，立即中止、删除临时文件，
// 并返回明确的 error（write_failed / client_aborted）；只有 finish 确认全部落盘后才返回成功，调用方再 rename 登记。
// 超过 limit 即停止落盘但继续丢弃剩余数据（上限同 multipart），让客户端能读到 413；再超就直接断开。
async function streamRawToFile(req, tmpPath, limit, opts = {}) {
  // opts.createWriteStream 只供测试注入（模拟关闭阶段失败等）；生产一律用独占创建的文件流
  const ws = typeof opts.createWriteStream === "function" ? opts.createWriteStream(tmpPath) : fs.createWriteStream(tmpPath, { flags: "wx" });
  let writeError = null;
  ws.on("error", (err) => {
    if (!writeError) writeError = err;
  });
  let size = 0;
  let head = Buffer.alloc(0);
  let overflow = false;
  let total = 0;
  let readError = null;
  const hardStop = limit + Math.max(8 * 1024 * 1024, limit);
  try {
    for await (const chunk of req) {
      if (writeError) break;
      total += chunk.length;
      if (overflow || size + chunk.length > limit) {
        overflow = true;
        if (total > hardStop) {
          req.destroy();
          break;
        }
        continue;
      }
      if (head.length < 16) head = Buffer.concat([head, chunk.subarray(0, 16 - head.length)]);
      size += chunk.length;
      if (!ws.write(chunk)) {
        try {
          await once(ws, "drain");
        } catch (err) {
          if (!writeError) writeError = err;
          break;
        }
      }
    }
  } catch (err) {
    readError = err;
  }
  if (!readError && !writeError && req.complete === false && typeof req.complete === "boolean" && !overflow) {
    readError = Object.assign(new Error("request not complete"), { code: "ECONNRESET" });
  }
  if (readError || writeError) {
    ws.destroy();
    await waitClosed(ws);
    unlinkQuietPath(tmpPath);
    if (readError && !writeError && typeof req.destroy === "function") req.destroy();
    return { size, head, overflow, error: writeError ? "write_failed" : "client_aborted" };
  }
  try {
    await new Promise((resolve, reject) => {
      ws.once("finish", resolve);
      ws.once("error", reject);
      ws.end();
    });
  } catch (err) {
    if (!writeError) writeError = err;
  }
  if (writeError) {
    ws.destroy();
    await waitClosed(ws);
    unlinkQuietPath(tmpPath);
    return { size, head, overflow, error: "write_failed" };
  }
  await waitClosed(ws);
  // finish 之后的关闭阶段（如 close 时 EIO）同样可能失败：再检查一次，绝不把没确认落盘的文件当成功
  if (writeError) {
    unlinkQuietPath(tmpPath);
    return { size, head, overflow, error: "write_failed" };
  }
  return { size, head, overflow, error: null };
}

// 等写流彻底关闭；已关闭时立即返回（避免在 close 已触发后永远等不到）
function waitClosed(ws) {
  if (!ws || ws.closed) return Promise.resolve();
  return once(ws, "close").then(
    () => undefined,
    () => undefined
  );
}

function unlinkQuietPath(p) {
  try {
    fs.unlinkSync(p);
  } catch (_e) {}
}

function platformFromUa(ua) {
  const s = String(ua || "");
  if (/iPad/i.test(s)) return "ipad";
  if (/iPhone|iPod/i.test(s)) return "iphone";
  if (/HarmonyOS|OpenHarmony|ArkWeb/i.test(s)) return "harmony";
  if (/Android/i.test(s)) return "android";
  if (/Windows/i.test(s)) return "windows";
  if (/Mac OS X|Macintosh/i.test(s)) return "mac";
  if (/Linux/i.test(s)) return "linux";
  return "other";
}

function install(app, deps) {
  const getDb = deps.db;
  const getAuthUser = deps.auth;
  const lookupUser = deps.lookupUser;
  // 家人目录：查询失败返回 null（调用方必须显式报错），绝不静默当成「没有家人」
  const listUsers = () => {
    try {
      const users = typeof deps.listUsers === "function" ? deps.listUsers() : null;
      return Array.isArray(users) ? users : null;
    } catch (err) {
      console.warn("[drop] family directory unavailable:", err && err.message ? err.message : err);
      return null;
    }
  };
  const wrap = deps.wrap;
  const cfg = readConfig(deps.env || process.env, deps.hubDbPath);
  const clients = new Set();
  let inflightBytes = 0;
  let sweepTimer = null;
  let lastLazySweep = 0;
  let devicesBroadcastTimer = null;
  let started = false;
  let stopping = false;
  let pushService = null;
  let shortcutService = null;

  function db() {
    const d = getDb();
    if (!d || !started) throw Object.assign(new Error("drop store not ready"), { status: 503 });
    return d;
  }

  function filePathFor(key) {
    if (!STORAGE_KEY_RE.test(String(key || ""))) return null;
    return path.join(cfg.dataDir, key);
  }

  function unlinkQuiet(p) {
    if (!p) return;
    try {
      fs.unlinkSync(p);
    } catch (_e) {}
  }

  function initSchema(d) {
    // 早期「设备令牌 + 范围」方案从未发布：清掉可能残留的令牌表与旧版条目表（附件随后按孤儿文件清理）
    d.exec("DROP TABLE IF EXISTS drop_tokens;");
    const oldCols = d.prepare("PRAGMA table_info(drop_items)").all().map((c) => c.name);
    if (oldCols.length && !oldCols.includes("to_device_id")) d.exec("DROP TABLE drop_items;");
    d.exec(`
      CREATE TABLE IF NOT EXISTS drop_devices (
        user_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        display_name TEXT NOT NULL,
        platform TEXT NOT NULL DEFAULT 'other',
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, device_id)
      );
      CREATE TABLE IF NOT EXISTS drop_items (
        id TEXT PRIMARY KEY,
        from_user_id TEXT NOT NULL,
        from_device_id TEXT NOT NULL,
        from_device_name TEXT NOT NULL DEFAULT '',
        to_user_id TEXT NOT NULL,
        to_device_id TEXT NOT NULL,
        to_device_name TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL CHECK (kind IN ('text', 'image', 'file')),
        text_content TEXT,
        filename TEXT,
        mime_type TEXT,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        storage_key TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_drop_items_from ON drop_items(from_user_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_drop_items_to ON drop_items(to_user_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_drop_items_to_device ON drop_items(to_user_id, to_device_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_drop_items_expires ON drop_items(expires_at);
    `);
  }

  // ---------- 认证：只认 Mikan Hub 登录态 ----------
  function requireUser(req, res) {
    const u = getAuthUser(req);
    if (!u) {
      jsonError(res, 401, "auth_required", "请先登录家庭账号");
      return null;
    }
    return { id: u.id, displayName: u.displayName };
  }

  // 写操作必须同源，防止跨站请求借用登录态
  function originAllowed(req) {
    const origin = getHeader(req, "origin");
    if (!origin) return true;
    try {
      const u = new URL(origin);
      const host = (getHeader(req, "x-forwarded-host") || getHeader(req, "host")).split(",")[0].trim().toLowerCase();
      return Boolean(host) && u.host.toLowerCase() === host;
    } catch (_e) {
      return false;
    }
  }

  function requireWriter(req, res) {
    const user = requireUser(req, res);
    if (!user) return null;
    if (!originAllowed(req)) {
      jsonError(res, 403, "origin_mismatch", "请求来源不受信任");
      return null;
    }
    return user;
  }

  // ---------- 名称 ----------
  const nameCache = new Map();
  function userName(userId) {
    const hit = nameCache.get(userId);
    if (hit && Date.now() - hit.at < 60000) return hit.name;
    let u;
    try {
      u = lookupUser(userId);
    } catch (_e) {
      // 只用于展示：账号库暂时异常时沿用旧名或留空，不缓存
      return hit ? hit.name : "";
    }
    const name = u ? u.displayName : "";
    nameCache.set(userId, { name, at: Date.now() });
    if (nameCache.size > 500) nameCache.clear();
    return name;
  }

  // ---------- 设备 ----------
  function isOnline(userId, deviceId) {
    for (const c of clients) if (c.userId === userId && c.deviceId === deviceId) return true;
    return false;
  }

  function getDevice(userId, deviceId) {
    if (!DEVICE_ID_RE.test(String(deviceId || ""))) return null;
    return db().prepare("SELECT * FROM drop_devices WHERE user_id = ? AND device_id = ?").get(String(userId), String(deviceId));
  }

  function deviceToApi(row, thisDeviceId) {
    return {
      id: row.device_id,
      name: row.display_name,
      platform: row.platform,
      online: isOnline(row.user_id, row.device_id),
      lastSeenAt: Number(row.last_seen_at),
      isThis: Boolean(thisDeviceId) && row.device_id === thisDeviceId,
    };
  }

  function sortDevices(a, b) {
    if (a.isThis !== b.isThis) return a.isThis ? -1 : 1;
    if (a.online !== b.online) return a.online ? -1 : 1;
    return b.lastSeenAt - a.lastSeenAt;
  }

  function touchDevice(userId, deviceId, force) {
    const row = getDevice(userId, deviceId);
    if (!row) return;
    const now = Date.now();
    if (force || now - Number(row.last_seen_at) > DEVICE_TOUCH_INTERVAL_MS) {
      db().prepare("UPDATE drop_devices SET last_seen_at = ? WHERE user_id = ? AND device_id = ?").run(now, userId, deviceId);
    }
  }

  // 设备列表或在线状态变化时通知所有在线页面重新拉取（合并 300ms 内的多次变化）
  function scheduleDevicesBroadcast() {
    if (devicesBroadcastTimer || stopping) return;
    devicesBroadcastTimer = setTimeout(() => {
      devicesBroadcastTimer = null;
      for (const c of clients) sendEvent(c, "devices", { at: Date.now() });
    }, 300);
    if (typeof devicesBroadcastTimer.unref === "function") devicesBroadcastTimer.unref();
  }

  function cleanPlatform(raw, ua) {
    const p = String(raw || "").trim().toLowerCase();
    return PLATFORMS.has(p) ? p : platformFromUa(ua);
  }

  // ---------- 条目序列化与可见性 ----------
  function deviceName(userId, deviceId, snapshot) {
    const row = getDevice(userId, deviceId);
    return row ? row.display_name : snapshot || "已移除的设备";
  }

  function toApi(row, viewerId, viewerDeviceId) {
    const out = {
      id: row.id,
      kind: row.kind,
      from: {
        userId: row.from_user_id,
        userName: userName(row.from_user_id) || "家庭成员",
        deviceId: row.from_device_id,
        deviceName: deviceName(row.from_user_id, row.from_device_id, row.from_device_name),
      },
      to: {
        userId: row.to_user_id,
        userName: userName(row.to_user_id) || "家庭成员",
        deviceId: row.to_device_id || null,
        deviceName: row.to_device_id ? deviceName(row.to_user_id, row.to_device_id, row.to_device_name) : "",
      },
      toAnyDevice: !row.to_device_id,
      outgoing: row.from_user_id === viewerId,
      incoming: row.to_user_id === viewerId,
      // 发给某位家人（不限设备）的条目，对方名下每台设备都算「发给本机」
      toThisDevice:
        row.to_user_id === viewerId &&
        Boolean(viewerDeviceId) &&
        (row.to_device_id ? row.to_device_id === viewerDeviceId : Boolean(getDevice(viewerId, viewerDeviceId))),
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
      contentUrl: `/api/drop/items/${row.id}/content`,
    };
    if (row.kind === "text") {
      out.text = row.text_content || "";
      out.size = Buffer.byteLength(out.text, "utf8");
    } else {
      out.filename = row.filename || "";
      out.mimeType = row.mime_type || "application/octet-stream";
      out.size = Number(row.size_bytes) || 0;
    }
    return out;
  }

  // 只有发件人与目标接收人可见
  function canSee(row, userId) {
    return Boolean(row) && (row.from_user_id === userId || row.to_user_id === userId);
  }

  function getVisibleRow(id, userId) {
    if (!ID_RE.test(String(id || ""))) return null;
    const row = db().prepare("SELECT * FROM drop_items WHERE id = ? AND expires_at > ?").get(id, Date.now());
    return canSee(row, userId) ? row : null;
  }

  // ---------- SSE ----------
  function sendEvent(client, event, data) {
    try {
      client.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch (_e) {}
  }

  function publishItem(row) {
    for (const c of clients) {
      if (canSee(row, c.userId)) sendEvent(c, "drop", toApi(row, c.userId, c.deviceId));
    }
  }

  function publishDelete(row) {
    for (const c of clients) {
      if (!canSee(row, c.userId)) continue;
      sendEvent(c, "delete", { id: row.id });
      if (c.legacy) sendEvent(c, "drop-delete", { id: row.id });
    }
  }

  function closeClient(c) {
    if (!clients.delete(c)) return;
    if (c.timer) clearInterval(c.timer);
    c.timer = null;
    try {
      c.res.end();
    } catch (_e) {}
    if (c.deviceId) scheduleDevicesBroadcast();
  }

  // ---------- 清理与配额 ----------
  function deleteRow(row) {
    db().prepare("DELETE FROM drop_items WHERE id = ?").run(row.id);
    if (row.kind !== "text") unlinkQuiet(filePathFor(row.storage_key));
    publishDelete(row);
  }

  function sweepExpired(now = Date.now()) {
    const rows = db().prepare("SELECT id, from_user_id, to_user_id, kind, storage_key FROM drop_items WHERE expires_at <= ?").all(now);
    for (const r of rows) deleteRow(r);
    lastLazySweep = now;
    return rows.length;
  }

  function sweepDevices(now = Date.now()) {
    const stale = db().prepare("SELECT user_id, device_id FROM drop_devices WHERE last_seen_at < ?").all(now - DEVICE_STALE_MS);
    let removed = 0;
    for (const d of stale) {
      if (isOnline(d.user_id, d.device_id)) continue;
      db().prepare("DELETE FROM drop_devices WHERE user_id = ? AND device_id = ?").run(d.user_id, d.device_id);
      forgetDevice(d.user_id, d.device_id);
      removed++;
    }
    if (removed) scheduleDevicesBroadcast();
    return removed;
  }

  function sweepOrphans(now = Date.now()) {
    let removed = 0;
    let entries = [];
    try {
      entries = fs.readdirSync(cfg.dataDir, { withFileTypes: true });
    } catch (_e) {
      return 0;
    }
    const keyStmt = db().prepare("SELECT 1 FROM drop_items WHERE storage_key = ?");
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      const full = path.join(cfg.dataDir, ent.name);
      if (TMP_FILE_RE.test(ent.name)) {
        try {
          if (now - fs.statSync(full).mtimeMs > TMP_MAX_AGE_MS) {
            unlinkQuiet(full);
            removed++;
          }
        } catch (_e) {}
      } else if (STORAGE_KEY_RE.test(ent.name) && !keyStmt.get(ent.name)) {
        unlinkQuiet(full);
        removed++;
      }
    }
    return removed;
  }

  function usedBytes() {
    const r = db().prepare("SELECT COALESCE(SUM(size_bytes), 0) AS used FROM drop_items WHERE kind != 'text'").get();
    return Number(r.used) || 0;
  }

  // 预留空间：先按声明大小检查，超出时先清掉过期条目，仍不够则拒绝（绝不淘汰未过期的他人条目）。
  function reserveQuota(bytes) {
    const need = Math.max(0, bytes);
    if (usedBytes() + inflightBytes + need > cfg.totalQuotaBytes) {
      sweepExpired();
      if (usedBytes() + inflightBytes + need > cfg.totalQuotaBytes) return false;
    }
    inflightBytes += need;
    return true;
  }

  function fitsQuota(size) {
    if (usedBytes() + inflightBytes + size <= cfg.totalQuotaBytes) return true;
    sweepExpired();
    return usedBytes() + inflightBytes + size <= cfg.totalQuotaBytes;
  }

  function tooLarge(res, extra) {
    return jsonError(
      res,
      413,
      "file_too_large",
      `单个文件不能超过 ${Math.round(cfg.maxFileBytes / 1024 / 1024)} MB`,
      Object.assign({ maxFileBytes: cfg.maxFileBytes }, extra || {})
    );
  }

  function quotaExceeded(res, extra) {
    return jsonError(res, 507, "quota_exceeded", "小橘传书空间已满，请删除旧条目或等待过期清理", extra);
  }

  function releaseQuota(bytes) {
    inflightBytes -= Math.max(0, bytes);
  }

  function lazySweep() {
    if (Date.now() - lastLazySweep > 30000) sweepExpired();
  }

  // ---------- 写入 ----------
  // 解析并校验收发双方：发件设备必须是本人已登记的设备；目标二选一——
  // toDeviceId（某台已登记设备，可同时带 toUserId 消歧）或只传 toUserId（该家庭成员名下任意设备，对方暂无设备也可）。
  function resolveRoute(user, fields) {
    const fromDeviceId = firstScalar(fields.fromDeviceId, fields.fromDevice, fields.deviceId);
    const toUserId = firstScalar(fields.toUserId, fields.toUser);
    const toDeviceId = firstScalar(fields.toDeviceId, fields.toDevice);
    const fromDev = getDevice(user.id, fromDeviceId);
    if (!fromDev) return { status: 400, error: "device_not_registered", message: "本机尚未登记，请重新打开 App 后重试" };
    const notFound = { status: 404, error: "target_not_found", message: "目标设备不存在或已被移除" };
    if (toDeviceId) {
      if (!DEVICE_ID_RE.test(toDeviceId)) return { status: 400, error: "invalid_target", message: "请选择要发送到的设备或家人" };
      let toDev = null;
      if (toUserId) {
        toDev = getDevice(toUserId, toDeviceId);
      } else {
        // 设备标识只在账号内唯一：未指明接收人时必须恰好匹配一台，绝不猜测
        const rows = db().prepare("SELECT * FROM drop_devices WHERE device_id = ?").all(toDeviceId);
        if (rows.length > 1) return { status: 409, error: "ambiguous_target", message: "请同时指定接收人（toUserId）" };
        toDev = rows[0] || null;
      }
      if (!toDev || (toDev.user_id !== user.id && !lookupUser(toDev.user_id))) return notFound;
      return { ok: true, fromDev, toUserId: toDev.user_id, toDev };
    }
    if (!toUserId) return { status: 400, error: "invalid_target", message: "请选择要发送到的设备或家人" };
    if (toUserId !== user.id && !lookupUser(toUserId)) {
      return { status: 404, error: "target_not_found", message: "该家庭成员不存在" };
    }
    return { ok: true, fromDev, toUserId, toDev: null };
  }

  function insertItem(user, route, fields) {
    const now = Date.now();
    const row = {
      id: randomHex(16),
      from_user_id: user.id,
      from_device_id: route.fromDev.device_id,
      from_device_name: route.fromDev.display_name,
      to_user_id: route.toUserId,
      to_device_id: route.toDev ? route.toDev.device_id : "",
      to_device_name: route.toDev ? route.toDev.display_name : "",
      kind: fields.kind,
      text_content: fields.text == null ? null : fields.text,
      filename: fields.filename == null ? null : fields.filename,
      mime_type: fields.mime == null ? null : fields.mime,
      size_bytes: fields.size || 0,
      storage_key: fields.storageKey || null,
      created_at: now,
      expires_at: now + cfg.ttlMs,
    };
    db()
      .prepare(
        `INSERT INTO drop_items (id, from_user_id, from_device_id, from_device_name, to_user_id, to_device_id, to_device_name,
           kind, text_content, filename, mime_type, size_bytes, storage_key, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        row.id,
        row.from_user_id,
        row.from_device_id,
        row.from_device_name,
        row.to_user_id,
        row.to_device_id,
        row.to_device_name,
        row.kind,
        row.text_content,
        row.filename,
        row.mime_type,
        row.size_bytes,
        row.storage_key,
        row.created_at,
        row.expires_at
      );
    touchDevice(user.id, route.fromDev.device_id, false);
    publishItem(row);
    // 锁屏通知：异步 best-effort，绝不阻塞或影响本次发送响应
    if (pushService) pushService.notifyItem(row);
    return row;
  }

  function validateText(text) {
    if (typeof text !== "string") return "请提供文字内容";
    if (!text.trim()) return "文字内容不能为空";
    if (text.length > MAX_TEXT_CHARS) return `文字不能超过 ${MAX_TEXT_CHARS} 字`;
    return "";
  }

  function itemLimitReached(userId) {
    const r = db().prepare("SELECT COUNT(*) AS n FROM drop_items WHERE from_user_id = ? AND expires_at > ?").get(userId, Date.now());
    return Number(r.n) >= MAX_ITEMS_PER_USER;
  }

  // 已落盘的临时文件转为正式条目（识别类型、清洗文件名、随机存储名）
  function storeFile(user, route, { tmpPath, size, declaredMime, rawName, head }) {
    const filenameGuess = sanitizeFilename(rawName, "");
    const { mime, kind } = classifyFile(declaredMime, filenameGuess, head);
    const filename = filenameGuess || defaultFilename(mime, Date.now());
    const storageKey = randomHex(16);
    fs.renameSync(tmpPath, filePathFor(storageKey));
    try {
      return insertItem(user, route, { kind, filename, mime, size, storageKey });
    } catch (err) {
      // 文件已改名但条目没登记成功：立即删掉，不留孤儿
      unlinkQuiet(filePathFor(storageKey));
      throw err;
    }
  }

  function finalizeFile(res, user, route, { tmpPath, size, overflow, declaredMime, rawName, head, viewerDevice }) {
    if (overflow) {
      unlinkQuiet(tmpPath);
      return tooLarge(res);
    }
    if (size <= 0) {
      unlinkQuiet(tmpPath);
      return jsonError(res, 400, "empty_file", "文件内容为空");
    }
    const row = storeFile(user, route, { tmpPath, size, declaredMime, rawName, head });
    return res.status(201).json({ item: toApi(row, user.id, viewerDevice) });
  }

  // 设备被移除或长期未用被清理：它的锁屏通知订阅与绑定的快捷指令密钥一并作废
  function forgetDevice(userId, deviceId) {
    if (pushService) pushService.forgetDevice(userId, deviceId);
    if (shortcutService) shortcutService.forgetDevice(userId, deviceId);
  }

  function activeDevices(userId) {
    const minSeen = Date.now() - DEVICE_STALE_MS;
    return db().prepare("SELECT * FROM drop_devices WHERE last_seen_at >= ? OR user_id = ? ORDER BY last_seen_at DESC").all(minSeen, userId);
  }

  // ---------- 路由 ----------
  const noStore = (_req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    res.set("Vary", "Cookie");
    next();
  };
  app.use("/api/drop", noStore);

  // 锁屏通知与 iOS 快捷指令：独立模块，共用本模块的鉴权、设备、条目与上传管线
  const core = {
    env: deps.env || process.env,
    config: cfg,
    ttlSeconds: Math.floor(cfg.ttlMs / 1000),
    MAX_FIELD_BYTES,
    wrap,
    db,
    getHeader,
    jsonError,
    requireUser,
    requireWriter,
    lookupUser,
    listUsers,
    userName,
    deviceName,
    getDevice,
    activeDevices,
    deviceToApi,
    sortDevices,
    touchDevice,
    resolveRoute,
    validateText,
    itemLimitReached,
    insertItem,
    storeFile,
    reserveQuota,
    releaseQuota,
    fitsQuota,
    tooLarge,
    quotaExceeded,
    drainBody,
    streamMultipart,
    streamRawToFile,
    unlinkQuiet,
    tmpPath: () => path.join(cfg.dataDir, `.tmp-${randomHex(16)}`),
  };
  pushService = dropPush.install(app, core);
  shortcutService = dropShortcut.install(app, core);

  app.post("/api/drop/devices/register", (req, res) => {
    const user = requireWriter(req, res);
    if (!user) return;
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const deviceId = String(body.deviceId || "");
    if (!DEVICE_ID_RE.test(deviceId)) return jsonError(res, 400, "invalid_device", "设备标识无效");
    const platform = cleanPlatform(body.platform, getHeader(req, "user-agent"));
    const now = Date.now();
    const existing = getDevice(user.id, deviceId);
    if (existing) {
      db().prepare("UPDATE drop_devices SET platform = ?, last_seen_at = ? WHERE user_id = ? AND device_id = ?").run(platform, now, user.id, deviceId);
    } else {
      const count = db().prepare("SELECT COUNT(*) AS n FROM drop_devices WHERE user_id = ?").get(user.id);
      if (Number(count.n) >= MAX_DEVICES_PER_USER) {
        return jsonError(res, 429, "too_many_devices", `最多登记 ${MAX_DEVICES_PER_USER} 台设备，请先移除不用的旧设备`);
      }
      const name = cleanLabel(body.deviceName) || cleanLabel(body.name) || PLATFORMS.get(platform);
      db()
        .prepare("INSERT INTO drop_devices (user_id, device_id, display_name, platform, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(user.id, deviceId, name, platform, now, now);
      scheduleDevicesBroadcast();
    }
    res.status(existing ? 200 : 201).json({ me: user, device: deviceToApi(getDevice(user.id, deviceId), deviceId), created: !existing });
  });

  // 原生客户端选目标用：我的设备、家人设备（平铺，带所属成员），以及同家庭的全部其他成员（无设备也列出，可直接按人发送）
  app.get("/api/drop/devices", (req, res) => {
    const user = requireUser(req, res);
    if (!user) return;
    const thisDevice = typeof req.query.device === "string" ? req.query.device : "";
    const rows = activeDevices(user.id);
    // 先取家人目录：失败时显式 503，客户端保留原目标并提示加载失败，不会把家人误判为「已移除」
    const users = listUsers();
    if (!users) return jsonError(res, 503, "family_unavailable", "家人列表暂时无法加载，请稍后重试");
    const nameById = new Map();
    for (const u of users) if (u && u.id && u.displayName) nameById.set(String(u.id), String(u.displayName));
    const myDevices = [];
    const familyDevices = [];
    const counts = new Map();
    for (const r of rows) {
      if (r.user_id === user.id) {
        myDevices.push(deviceToApi(r, thisDevice));
        continue;
      }
      const name = nameById.get(r.user_id);
      if (!name) continue; // 账号已不存在
      familyDevices.push(Object.assign(deviceToApi(r, ""), { userId: r.user_id, userName: name }));
      counts.set(r.user_id, (counts.get(r.user_id) || 0) + 1);
    }
    const familyMembers = [];
    for (const [id, name] of nameById) {
      if (id !== user.id) familyMembers.push({ userId: id, name, devicesCount: counts.get(id) || 0 });
    }
    const byName = (x, y) => x.localeCompare(y, "zh-CN");
    myDevices.sort(sortDevices);
    familyDevices.sort((x, y) => byName(x.userName, y.userName) || sortDevices(x, y));
    familyMembers.sort((x, y) => byName(x.name, y.name));
    // 旧字段别名（thisDeviceId / mine / family）：部署切换瞬间仍在运行的旧版 /drop 页面不会白屏
    const legacyFamily = [];
    const legacyById = new Map();
    for (const d of familyDevices) {
      if (!legacyById.has(d.userId)) {
        const g = { userId: d.userId, userName: d.userName, devices: [] };
        legacyById.set(d.userId, g);
        legacyFamily.push(g);
      }
      legacyById.get(d.userId).devices.push(d);
    }
    const currentDeviceId = getDevice(user.id, thisDevice) ? thisDevice : null;
    res.json({
      me: user,
      currentDeviceId,
      myDevices,
      familyDevices,
      familyMembers,
      thisDeviceId: currentDeviceId,
      mine: myDevices,
      family: legacyFamily,
    });
  });

  app.patch("/api/drop/devices/:id", (req, res) => {
    const user = requireWriter(req, res);
    if (!user) return;
    const row = getDevice(user.id, req.params.id);
    if (!row) return jsonError(res, 404, "not_found", "未找到该设备");
    const name = cleanLabel(req.body && req.body.name);
    if (!name) return jsonError(res, 400, "invalid_name", "设备名称不能为空");
    db().prepare("UPDATE drop_devices SET display_name = ? WHERE user_id = ? AND device_id = ?").run(name, user.id, row.device_id);
    scheduleDevicesBroadcast();
    res.json({ device: deviceToApi(getDevice(user.id, row.device_id), row.device_id) });
  });

  app.delete("/api/drop/devices/:id", (req, res) => {
    const user = requireWriter(req, res);
    if (!user) return;
    const row = getDevice(user.id, req.params.id);
    if (!row) return jsonError(res, 404, "not_found", "未找到该设备");
    db().prepare("DELETE FROM drop_devices WHERE user_id = ? AND device_id = ?").run(user.id, row.device_id);
    forgetDevice(user.id, row.device_id);
    // 先告知被移除的设备（前端据此停止重连、不自动重新登记），再断开它的实时连接
    for (const c of [...clients]) {
      if (c.userId === user.id && c.deviceId === row.device_id) {
        sendEvent(c, "device_removed", { deviceId: row.device_id });
        closeClient(c);
      }
    }
    scheduleDevicesBroadcast();
    res.json({ ok: true });
  });

  app.get("/api/drop/items", (req, res) => {
    const user = requireUser(req, res);
    if (!user) return;
    lazySweep();
    const thisDevice = typeof req.query.device === "string" ? req.query.device : "";
    const limit = clampInt(req.query.limit, 100, 1, 200);
    // ?direction=incoming（或 inbox=1）只拉发给本人的条目：原生端离线收件不会被自己的大量发件挤出 limit
    const incomingOnly = req.query.direction === "incoming" || req.query.inbox === "1";
    // 带 device 时把「发给本机或发给本人全部设备」的过滤下推到 SQL（LIMIT 之前），别的设备的大量收件挤不掉本机的
    const inboxDevice = incomingOnly && getDevice(user.id, thisDevice) ? thisDevice : "";
    const rows = incomingOnly
      ? inboxDevice
        ? db()
            .prepare(
              `SELECT * FROM drop_items WHERE expires_at > ? AND to_user_id = ? AND (to_device_id = '' OR to_device_id IS NULL OR to_device_id = ?)
               ORDER BY created_at DESC, rowid DESC LIMIT ?`
            )
            .all(Date.now(), user.id, inboxDevice, limit)
        : db()
            .prepare("SELECT * FROM drop_items WHERE expires_at > ? AND to_user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?")
            .all(Date.now(), user.id, limit)
      : db()
          .prepare(
            `SELECT * FROM drop_items WHERE expires_at > ? AND (from_user_id = ? OR to_user_id = ?)
             ORDER BY created_at DESC, rowid DESC LIMIT ?`
          )
          .all(Date.now(), user.id, user.id, limit);
    res.json({
      items: rows.map((r) => toApi(r, user.id, thisDevice)),
      me: user,
      ttlHours: cfg.ttlHours,
      maxFileBytes: cfg.maxFileBytes,
      quota: { usedBytes: usedBytes(), totalBytes: cfg.totalQuotaBytes },
    });
  });

  function sendContent(req, res, row) {
    const forceDownload = String(req.query.download || "") === "1";
    res.set("Cache-Control", "private, no-store");
    res.set("X-Content-Type-Options", "nosniff");
    res.set("Content-Security-Policy", "default-src 'none'; sandbox");
    res.set("Cross-Origin-Resource-Policy", "same-origin");
    res.set("Referrer-Policy", "no-referrer");
    if (row.kind === "text") {
      const body = Buffer.from(row.text_content || "", "utf8");
      res.set("Content-Type", "text/plain; charset=utf-8");
      res.set("Content-Length", String(body.length));
      if (forceDownload) res.set("Content-Disposition", contentDisposition("attachment", defaultFilename("", Number(row.created_at)).replace(/\.bin$/, ".txt")));
      return res.status(200).send(body);
    }
    const p = filePathFor(row.storage_key);
    let st = null;
    try {
      st = p ? fs.statSync(p) : null;
    } catch (_e) {
      st = null;
    }
    if (!st || !st.isFile()) {
      deleteRow(row);
      return jsonError(res, 410, "gone", "文件已被清理");
    }
    const inline = row.kind === "image" && SAFE_IMAGE_MIMES.has(row.mime_type) && !forceDownload;
    res.set("Content-Type", inline ? row.mime_type : "application/octet-stream");
    res.set("Content-Length", String(st.size));
    res.set("Content-Disposition", contentDisposition(inline ? "inline" : "attachment", row.filename || "download"));
    const rs = fs.createReadStream(p);
    rs.on("error", () => {
      if (!res.headersSent) jsonError(res, 500, "read_failed", "读取文件失败");
      else res.destroy();
    });
    rs.pipe(res);
  }

  app.get(["/api/drop/items/:id/file", "/api/drop/items/:id/content"], (req, res) => {
    const user = requireUser(req, res);
    if (!user) return;
    const row = getVisibleRow(req.params.id, user.id);
    if (!row) return jsonError(res, 404, "not_found", "条目不存在或已过期");
    return sendContent(req, res, row);
  });

  // 发件人与接收人都可以删除；其他人一律看不到（404）
  app.delete("/api/drop/items/:id", (req, res) => {
    const user = requireWriter(req, res);
    if (!user) return;
    const row = getVisibleRow(req.params.id, user.id);
    if (!row) return jsonError(res, 404, "not_found", "条目不存在或已过期");
    deleteRow(row);
    res.json({ ok: true });
  });

  app.post(
    "/api/drop/items",
    wrap(async (req, res) => {
      const user = requireWriter(req, res);
      if (!user) return;
      if (itemLimitReached(user.id)) {
        return jsonError(res, 429, "too_many_items", `最多同时保留 ${MAX_ITEMS_PER_USER} 条，请先删除旧条目`);
      }
      const ctype = getHeader(req, "content-type").toLowerCase();

      // 1) JSON：文字 / 链接
      if (/^application\/json\b/.test(ctype)) {
        const body = req.body && typeof req.body === "object" ? req.body : {};
        const route = resolveRoute(user, body);
        if (!route.ok) return jsonError(res, route.status, route.error, route.message);
        const msg = validateText(body.text);
        if (msg) return jsonError(res, 400, "invalid_text", msg);
        const row = insertItem(user, route, { kind: "text", text: body.text });
        return res.status(201).json({ item: toApi(row, user.id, route.fromDev.device_id) });
      }

      // 2) multipart/form-data：网页选择 / 粘贴 / 拖拽文件
      if (!ctype.startsWith("multipart/form-data")) {
        return jsonError(res, 415, "unsupported_media_type", "请使用 JSON 或 multipart/form-data 提交");
      }
      const bm = getHeader(req, "content-type").match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
      if (!bm) return jsonError(res, 400, "bad_multipart", "缺少 multipart boundary");
      const boundary = bm[1] || bm[2];
      if (boundary.length > 200) return jsonError(res, 400, "bad_multipart", "multipart boundary 过长");
      const lenRaw = getHeader(req, "content-length");
      const declaredLen = Number(lenRaw);
      const hasLen = lenRaw !== "" && Number.isFinite(declaredLen);
      if (hasLen && declaredLen > cfg.maxFileBytes + MAX_FIELD_BYTES * 4) {
        if (!(await drainBody(req, cfg.maxFileBytes * 2))) res.set("Connection", "close");
        return tooLarge(res);
      }
      // 声明长度超过单文件上限时多半是超大文件：先不占配额，读完后按 413 处理，保证先报大小再报配额。
      const reserve = hasLen && declaredLen <= cfg.maxFileBytes ? declaredLen : 0;
      if (!reserveQuota(reserve)) {
        if (!(await drainBody(req, cfg.maxFileBytes * 2))) res.set("Connection", "close");
        return quotaExceeded(res);
      }
      const tmpPath = path.join(cfg.dataDir, `.tmp-${randomHex(16)}`);
      let result;
      try {
        result = await streamMultipart(req, boundary, { tmpPath, limit: cfg.maxFileBytes });
      } catch (err) {
        unlinkQuiet(tmpPath);
        if (err && err.code === "bad_multipart") return jsonError(res, 400, "bad_multipart", "multipart 格式错误");
        if (err && err.code === "write_failed") return jsonError(res, 500, "write_failed", "保存文件失败，请稍后重试");
        throw err;
      } finally {
        inflightBytes -= reserve;
      }
      if (result.aborted) {
        unlinkQuiet(tmpPath);
        res.set("Connection", "close");
        return tooLarge(res);
      }
      // 完整性前置：未收到结束分隔符的表单（中途断开 / 截断）一律拒绝，绝不按残缺字段落库
      if (!result.complete && !result.fileOverflow) {
        unlinkQuiet(tmpPath);
        return jsonError(res, 400, "bad_multipart", "上传不完整");
      }
      // 临时文件所有权：正式条目接管（改名登记）之前，任何异常（含账号库 503）都在 finally 里删除临时文件
      let owned = false;
      try {
        const f = result.fields;
        const route = resolveRoute(user, f);
        if (!route.ok) return jsonError(res, route.status, route.error, route.message);
        if (!result.file && !result.fileOverflow) {
          const msg = validateText(f.text);
          if (msg) return jsonError(res, 400, "invalid_text", msg);
          const row = insertItem(user, route, { kind: "text", text: f.text });
          return res.status(201).json({ item: toApi(row, user.id, route.fromDev.device_id) });
        }
        const file = result.file || { size: 0, overflow: true, head: Buffer.alloc(0) };
        if (!result.fileOverflow && !fitsQuota(file.size)) return quotaExceeded(res);
        const out = finalizeFile(res, user, route, {
          tmpPath,
          size: file.size,
          overflow: result.fileOverflow,
          declaredMime: file.contentType,
          rawName: firstScalar(f.filename, file.filename),
          head: file.head,
          viewerDevice: route.fromDev.device_id,
        });
        owned = true;
        return out;
      } finally {
        if (!owned) unlinkQuiet(tmpPath);
      }
    })
  );

  app.get(["/api/drop/events", "/api/drop/stream"], (req, res) => {
    const user = requireUser(req, res);
    if (!user) return;
    const legacy = req.path === "/api/drop/stream";
    const want = firstScalar(req.query.deviceId, req.query.device);
    const dev = want ? getDevice(user.id, want) : null;
    if (want && !dev) return jsonError(res, 404, "device_not_registered", "本机尚未登记，请重新打开 App");
    res.status(200);
    res.set({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    if (typeof res.flushHeaders === "function") res.flushHeaders();
    const client = { userId: user.id, deviceId: dev ? dev.device_id : "", res, timer: null, at: Date.now(), legacy };
    const mine = [...clients].filter((c) => c.userId === user.id).sort((a, b) => a.at - b.at);
    while (mine.length >= MAX_STREAMS_PER_USER) closeClient(mine.shift());
    clients.add(client);
    if (dev) {
      touchDevice(user.id, dev.device_id, true);
      scheduleDevicesBroadcast();
    }
    res.write("retry: 3000\n\n");
    sendEvent(client, "ready", { user, deviceId: client.deviceId || null, at: Date.now() });
    client.timer = setInterval(() => {
      try {
        res.write(`: ping ${Date.now()}\n\n`);
        if (client.deviceId) touchDevice(user.id, client.deviceId, false);
      } catch (_e) {
        closeClient(client);
      }
    }, cfg.heartbeatMs);
    req.on("close", () => closeClient(client));
  });

  // ---------- 极简 PWA /drop：专供 iPhone / iPad 主屏幕收件（主界面不挂入口，设置里只在 iOS Safari 显示） ----------
  function escHtml(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  }

  function renderDropPage() {
    const assetVer = encodeURIComponent(String(deps.assetVer || ""));
    const appName = String(deps.appName || "Mikan Hub");
    const icon = deps.iconHref || `/assets/family/icons/icon-192.png?v=${assetVer}`;
    const boot = JSON.stringify({
      appName,
      ttlHours: cfg.ttlHours,
      maxFileBytes: cfg.maxFileBytes,
      pushEnabled: Boolean(pushService && pushService.enabled),
      shortcutUrl: (shortcutService && shortcutService.shortcutUrl) || "",
    }).replace(/</g, "\\u003c");
    return `<!DOCTYPE html>
<html lang="${escHtml(deps.locale || "zh-CN")}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <meta name="theme-color" content="#faf8f4" media="(prefers-color-scheme: light)" />
  <meta name="theme-color" content="#0f1115" media="(prefers-color-scheme: dark)" />
  <meta name="color-scheme" content="light dark" />
  <meta name="robots" content="noindex, nofollow" />
  <meta name="referrer" content="same-origin" />
  <meta name="mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-title" content="${DROP_BRAND}" />
  <title>${DROP_BRAND}</title>
  <link rel="manifest" href="/drop/manifest.webmanifest?v=${assetVer}" />
  <link rel="icon" type="image/png" href="${escHtml(icon)}" />
  <link rel="apple-touch-icon" href="${escHtml(icon)}" />
  <link rel="stylesheet" href="/assets/family/styles.css?v=${assetVer}" />
  <link rel="stylesheet" href="/assets/family/drop.css?v=${assetVer}" />
</head>
<body class="drop-body">
  <div id="drop-app" class="drop-app"><div class="drop-boot"><div class="spinner"></div></div></div>
  <div id="drop-toast" class="toast" role="status" aria-live="polite" hidden></div>
  <script>window.__ORANGE_DROP_BOOT__ = ${boot};</script>
  <script src="/assets/family/drop.js?v=${assetVer}"></script>
</body>
</html>`;
  }

  app.get(["/drop", "/drop/"], (_req, res) => {
    res.set("Cache-Control", "no-cache, no-store");
    res.set("X-Content-Type-Options", "nosniff");
    res.set("Referrer-Policy", "same-origin");
    res.type("html").send(renderDropPage());
  });

  // 独立的 PWA 清单：手机浏览器「添加到桌面」后直接打开 /drop。
  app.get("/drop/manifest.webmanifest", (_req, res) => {
    const assetVer = encodeURIComponent(String(deps.assetVer || ""));
    res.set("Content-Type", "application/manifest+json; charset=utf-8");
    res.set("Cache-Control", "no-cache, no-store");
    res.send(
      JSON.stringify(
        {
          name: DROP_BRAND,
          short_name: DROP_BRAND,
          start_url: "/drop",
          scope: "/drop",
          display: "standalone",
          background_color: "#faf8f4",
          theme_color: "#faf8f4",
          lang: deps.locale || "zh-CN",
          icons: [
            { src: `/assets/family/icons/icon-192.png?v=${assetVer}`, sizes: "192x192", type: "image/png" },
            { src: `/assets/family/icons/icon-512.png?v=${assetVer}`, sizes: "512x512", type: "image/png" },
          ],
        },
        null,
        2
      )
    );
  });

  // /api/drop 下的请求体解析错误（如 JSON 过大）也返回 JSON，而不是落到通用 500。
  app.use("/api/drop", (err, _req, res, next) => {
    if (res.headersSent) return next(err);
    if (err && (err.type === "entity.too.large" || err.status === 413)) return jsonError(res, 413, "payload_too_large", "内容过大");
    if (err && err.type === "entity.parse.failed") return jsonError(res, 400, "invalid_json", "请求格式错误");
    if (err && err.code === "directory_unavailable") return jsonError(res, 503, "family_unavailable", "家人列表暂时无法加载，请稍后重试", { ok: false });
    if (err && err.status === 503) return jsonError(res, 503, "not_ready", "小橘传书服务正在启动");
    return next(err);
  });

  return {
    config: cfg,
    start() {
      const d = getDb();
      fs.mkdirSync(cfg.dataDir, { recursive: true });
      initSchema(d);
      pushService.initSchema(d);
      shortcutService.initSchema(d);
      pushService.start(path.dirname(deps.hubDbPath));
      started = true;
      sweepExpired();
      sweepOrphans();
      sweepDevices();
      if (!sweepTimer) {
        sweepTimer = setInterval(() => {
          try {
            sweepExpired();
            sweepOrphans();
            sweepDevices();
          } catch (err) {
            console.warn("[drop] sweep failed:", err && err.message ? err.message : err);
          }
        }, cfg.sweepIntervalMs);
        if (typeof sweepTimer.unref === "function") sweepTimer.unref();
      }
    },
    stop() {
      stopping = true;
      if (sweepTimer) clearInterval(sweepTimer);
      sweepTimer = null;
      if (devicesBroadcastTimer) clearTimeout(devicesBroadcastTimer);
      devicesBroadcastTimer = null;
      for (const c of [...clients]) closeClient(c);
    },
    sweepExpired,
    sweepOrphans,
    sweepDevices,
    push: pushService,
  };
}

module.exports = {
  install,
  readConfig,
  sanitizeFilename,
  classifyFile,
  contentDisposition,
  streamRawToFile,
  platformFromUa,
  HARD_MAX_FILE_BYTES,
};
