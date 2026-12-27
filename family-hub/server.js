"use strict";

const express = require("express");
const cookieParser = require("cookie-parser");
const jwt = require("jsonwebtoken");
const QRCode = require("qrcode");

function renderSolidQrSvg(url, { margin = 2, width = 280, dark = "#0f172a", light = "#ffffff" } = {}) {
  const qr = QRCode.create(String(url), { errorCorrectionLevel: "M" });
  const size = qr.modules.size;
  const data = qr.modules.data;
  const dim = size + margin * 2;
  const parts = [];
  for (let y = 0; y < size; y++) {
    let x = 0;
    while (x < size) {
      if (data[y * size + x]) {
        const start = x;
        while (x < size && data[y * size + x]) x++;
        parts.push(`M${start + margin} ${y + margin}h${x - start}v1h-${x - start}z`);
      } else {
        x++;
      }
    }
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${width}" viewBox="0 0 ${dim} ${dim}">` +
    `<rect width="${dim}" height="${dim}" fill="${light}"/>` +
    `<path fill="${dark}" d="${parts.join("")}"/>` +
    `</svg>`
  );
}
const mammoth = require("mammoth");
const XLSX = require("@e965/xlsx");
const webpush = require("web-push");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");
// 小橘传书（Orange Drop）独立模块：原生客户端用的 /api/drop/* 与 iPhone 主屏幕极简 PWA /drop
const dropRelay = require("./drop-relay");
// 桌面客户端浏览器一键登录（PKCE 配对）：/desktop-auth 与 /api/desktop/auth/*
const desktopAuth = require("./desktop-auth");
const albumReview = require("./album-review");
const duplicateReview = require("./duplicate-review");
const { atomicWrite: writeDuplicateHistory } = require("./duplicate-worker");
const albumMeta = require("./album-meta");
const familyShare = require("./family-share");
const deleteTombstones = require("./delete-tombstones");
const sharePaths = require("./share-paths");

const PORT = parseInt(process.env.PORT || "3100", 10);
const PDFJS_LEGACY_DIR = path.dirname(require.resolve("pdfjs-dist/legacy/build/pdf.min.mjs"));
const PUBLIC_DIR = path.join(__dirname, "public");
const STOCK_BRAND_ICON_SHA1 = "621352dd46e8c76d190ffb63e70c348306b50a79";
const BRAND_ICON_MIME_MAP = new Map([
  [".png", "image/png"],
  [".webp", "image/webp"],
  [".svg", "image/svg+xml; charset=utf-8"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".avif", "image/avif"],
]);
const ASSET_FILE_HASHES = new Map();
const ASSET_VER = (() => {
  const hash = crypto.createHash("sha1");
  for (const rel of [
    "app.js",
    "styles.css",
    "family-sw.js",
    "manifest.webmanifest",
    "drop.js",
    "drop.css",
    "icons/icon-192.png",
    "icons/icon-512.png",
    "icons/icon-maskable-512.png",
  ]) {
    const full = path.join(PUBLIC_DIR, rel);
    if (fs.existsSync(full)) {
      const buf = fs.readFileSync(full);
      hash.update(buf);
      ASSET_FILE_HASHES.set(rel.toLowerCase(), crypto.createHash("sha1").update(buf).digest("hex").slice(0, 10));
    }
  }
  for (const extraFull of [
    require.resolve("jsqr/dist/jsQR.js"),
    path.join(PDFJS_LEGACY_DIR, "pdf.min.mjs"),
    path.join(PDFJS_LEGACY_DIR, "pdf.worker.min.mjs"),
  ]) {
    if (fs.existsSync(extraFull)) {
      hash.update(fs.readFileSync(extraFull));
    }
  }
  return hash.digest("hex").slice(0, 10);
})();

function resolveBrandIconConfig() {
  const rawPath = String(process.env.BRAND_ICON_PATH || "").trim();
  if (rawPath) {
    try {
      const resolved = path.resolve(rawPath);
      const ext = path.extname(resolved).toLowerCase();
      const mime = BRAND_ICON_MIME_MAP.get(ext);
      const st = mime && fs.existsSync(resolved) ? fs.statSync(resolved) : null;
      if (st && st.isFile() && st.size > 0 && st.size <= 2 * 1024 * 1024) {
        const buf = fs.readFileSync(resolved);
        const contentHash = crypto.createHash("sha1").update(buf).digest("hex").slice(0, 10);
        return {
          url: `/assets/family/brand-icon?v=${contentHash}`,
          customFile: { buf, mime, hash: contentHash, isSvg: ext === ".svg" },
        };
      }
    } catch (_e) {
      // Fall through to BRAND_ICON_URL / default inline icon
    }
  }

  const rawUrl = String(process.env.BRAND_ICON_URL || "").trim();
  if (rawUrl) {
    if (rawUrl.startsWith("/assets/family/") && !rawUrl.includes("..") && !/[\u0000-\u001f\s"'<>]/.test(rawUrl)) {
      const qIdx = rawUrl.indexOf("?");
      const pathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
      const rel = pathname.slice("/assets/family/".length).replace(/^\/+/, "");
      const full = path.resolve(PUBLIC_DIR, rel);
      const relCheck = path.relative(PUBLIC_DIR, full);
      if (relCheck && !relCheck.startsWith("..") && !path.isAbsolute(relCheck) && fs.existsSync(full)) {
        try {
          const st = fs.statSync(full);
          if (st.isFile() && st.size > 0) {
            const contentHash = crypto.createHash("sha1").update(fs.readFileSync(full)).digest("hex").slice(0, 10);
            ASSET_FILE_HASHES.set(rel.replace(/\\/g, "/").toLowerCase(), contentHash);
            return { url: `${pathname}?v=${contentHash}`, customFile: null };
          }
        } catch (_e) {}
      }
      return { url: rawUrl, customFile: null };
    }
    if (/^https:\/\/[^\s"'<>]+$/i.test(rawUrl)) {
      return { url: rawUrl, customFile: null };
    }
  }

  // Auto-detect self-hosted replacements of public/icons/icon-192.png; stock icon uses 0-request inline data URI in app.js.
  try {
    const icon192Path = path.join(PUBLIC_DIR, "icons/icon-192.png");
    if (fs.existsSync(icon192Path)) {
      const sha1 = crypto.createHash("sha1").update(fs.readFileSync(icon192Path)).digest("hex");
      if (sha1 !== STOCK_BRAND_ICON_SHA1) {
        const contentHash = sha1.slice(0, 10);
        ASSET_FILE_HASHES.set("icons/icon-192.png", contentHash);
        return { url: `/assets/family/icons/icon-192.png?v=${contentHash}`, customFile: null };
      }
    }
  } catch (_e) {}

  return { url: "", customFile: null };
}

const BRAND_ICON_CONFIG = resolveBrandIconConfig();
const SHARE_ID_RE = /^[A-Za-z0-9_-]{3,50}$/;
const MANIFEST_BODY = fs
  .readFileSync(path.join(__dirname, "public", "manifest.webmanifest"), "utf8")
  .replace(/__ASSET_VER__/g, ASSET_VER);
const FAMILY_SW_BODY = fs
  .readFileSync(path.join(__dirname, "public", "family-sw.js"), "utf8")
  .replace(/__ASSET_VER__/g, ASSET_VER);
const PINGVIN_DB_PATH = process.env.PINGVIN_DB_PATH || "/data/pingvin/pingvin-share.db";
const PINGVIN_UPLOADS_DIR = process.env.PINGVIN_UPLOADS_DIR || "/data/pingvin/uploads/shares";
const PINGVIN_INTERNAL_URL = (process.env.PINGVIN_INTERNAL_URL || "http://pingvin-share:3000").replace(/\/+$/, "");
const HUB_DB_PATH = process.env.HUB_DB_PATH || "/data/hub/family-hub.db";
// 相册置顶与自定义标签（按登录账号隔离），与数据库同目录持久化。
const albumMetaStore = albumMeta.createAlbumMetaStore(
  process.env.ALBUM_META_PATH || path.join(path.dirname(HUB_DB_PATH), "album-meta.json")
);
const ARTIFACTS_DIR = process.env.ARTIFACTS_DIR || "/data/artifacts";
const DEFAULT_APP_URL = (process.env.APP_URL || "http://localhost:3100").replace(/\/+$/, "");
// 历史品牌名（含改名前的 orange hub）一律视为未配置，回落到当前对外展示名；
// 旧部署 .env 里残留的 APP_NAME（改名前的 orange hub 等）同理，真正自定义的名称保持不变
const LEGACY_APP_NAMES = new Set(["family hub", "family file relay", "pingvin share", "orange hub"]);
const DEFAULT_APP_NAME = "Mikan Hub";
const CANONICAL_APP_NAME = (() => {
  const raw = String(process.env.APP_NAME || "").trim();
  return !raw || LEGACY_APP_NAMES.has(raw.toLowerCase()) ? DEFAULT_APP_NAME : raw;
})();
const APP_DESCRIPTION = (process.env.APP_DESCRIPTION || "私密分层文件共享与家庭数字中心").trim() || "私密分层文件共享与家庭数字中心";
const DEFAULT_LOCALE = (process.env.DEFAULT_LOCALE || "zh-CN").trim() || "zh-CN";
const MOBILE_URL_SCHEME = /^[a-z][a-z0-9+.-]{1,31}$/.test(String(process.env.MOBILE_URL_SCHEME || "").trim())
  ? String(process.env.MOBILE_URL_SCHEME).trim()
  : "orangehub";
const SEED_PINNED_SHARE_ID = String(process.env.SEED_PINNED_SHARE_ID || "").trim();
const VAPID_SUBJECT = (() => {
  const raw = String(process.env.VAPID_SUBJECT || "").trim();
  if (/^(mailto:|https:\/\/)/i.test(raw)) return raw;
  const acme = String(process.env.ACME_EMAIL || "").trim();
  if (acme && acme.includes("@")) return `mailto:${acme}`;
  return "mailto:admin@mikanhub.local";
})();
const ANDROID_APP_SHARE_ID = (process.env.ANDROID_APP_SHARE_ID || "orange-hub-android").trim() || "orange-hub-android";
const ARTIFACT_HOST_ENABLED =
  process.env.ENABLE_ARTIFACT_HOST != null && String(process.env.ENABLE_ARTIFACT_HOST).trim() !== ""
    ? String(process.env.ENABLE_ARTIFACT_HOST).trim().toLowerCase() === "true"
    : true;
const UPLOAD_ATTEMPT_ID_RE = /^[a-zA-Z0-9_-]{12,80}$/;
const UPLOAD_SESSION_TTL_MS = 30 * 60 * 1000;
const SHARE_ATTEMPT_MARKER_FILE = ".hub-attempt.json";

function resolveCanonicalAppName(rawAppName) {
  const trimmed = String(rawAppName || "").trim();
  if (!trimmed || LEGACY_APP_NAMES.has(trimmed.toLowerCase())) {
    return CANONICAL_APP_NAME;
  }
  return trimmed;
}

const VALID_VISIBILITIES = new Set(["private", "family", "public"]);
const VALID_ARTIFACT_ACCESS = new Set(["private", "family", "public"]);
const ARTIFACT_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const VALID_CATEGORIES = new Set(["web", "pet", "photo", "doc", "software", "other"]);
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".avif"]);
const VIDEO_EXTS = new Set([".mp4", ".webm", ".mov", ".m4v"]);
const AUDIO_EXTS = new Set([".mp3", ".m4a", ".wav", ".ogg", ".flac", ".aac"]);
const MARKDOWN_EXTS = new Set([".md", ".markdown"]);
const CSV_EXTS = new Set([".csv", ".tsv"]);
const TEXT_EXTS = new Set([
  ".txt", ".json", ".log", ".yaml", ".yml", ".xml", ".ini", ".conf", ".env",
  ".sh", ".py", ".js", ".mjs", ".cjs", ".ts", ".jsx", ".tsx", ".css", ".html",
  ".sql", ".kt", ".kts", ".java", ".go", ".rs", ".c", ".cpp", ".h",
]);
const XLSX_EXTS = new Set([".xlsx", ".xls"]);
const MEDIA_EXTS = new Set([...IMAGE_EXTS, ...VIDEO_EXTS, ...AUDIO_EXTS, ".mkv", ".heic"]);
const DOC_EXTS = new Set([".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".md", ".markdown", ".txt", ".csv", ".tsv", ".json", ".epub"]);
const SOFTWARE_EXTS = new Set([".zip", ".7z", ".rar", ".tar", ".gz", ".dmg", ".exe", ".msi", ".apk", ".pkg", ".deb", ".appimage"]);

const STREAM_MIME_MAP = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".aac": "audio/aac",
  ".pdf": "application/pdf",
};

function getPreviewType(ext) {
  if (IMAGE_EXTS.has(ext)) return "image";
  if (VIDEO_EXTS.has(ext)) return "video";
  if (AUDIO_EXTS.has(ext)) return "audio";
  if (ext === ".pdf") return "pdf";
  if (MARKDOWN_EXTS.has(ext)) return "markdown";
  if (CSV_EXTS.has(ext)) return "csv";
  if (ext === ".docx") return "docx";
  if (XLSX_EXTS.has(ext)) return "xlsx";
  if (TEXT_EXTS.has(ext)) return "text";
  return null;
}

function resolveAuthorizedShareFile(req, shareId, fileId) {
  if (!SHARE_ID_RE.test(shareId)) {
    return { status: 400, error: "invalid_share_id", message: "无效的分享 ID" };
  }
  if (!fileId || !/^[A-Za-z0-9_-]{4,80}$/.test(fileId)) {
    return { status: 400, error: "invalid_file_id", message: "无效的文件 ID" };
  }
  const user = getAuthUser(req);
  const access = checkShareAccess(shareId, user);
  if (access.status !== 200) return access;

  const hasPassword = Boolean(access.share.securityPassword);
  const isOwner = Boolean(user && access.share.creatorId === user.id);
  const hasShareTokenCookie = Boolean(req.cookies && req.cookies[`share_${shareId}_token`]);
  if (hasPassword && !isOwner && !hasShareTokenCookie) {
    return { status: 403, error: "password_required", message: "此分享需要输入访问密码解锁" };
  }

  const fileRow = withPingvinDb((db) =>
    db.prepare("SELECT id, name, size FROM File WHERE id = ? AND shareId = ?").get(fileId, shareId)
  );
  if (!fileRow) {
    return { status: 404, error: "file_not_found", message: "文件不存在" };
  }

  const uploadsRoot = path.resolve(PINGVIN_UPLOADS_DIR);
  const diskPath = path.resolve(uploadsRoot, shareId, fileRow.id);
  if (!diskPath.startsWith(uploadsRoot + path.sep) || !fs.existsSync(diskPath)) {
    return { status: 404, error: "file_missing", message: "磁盘文件不存在" };
  }
  return { status: 200, fileRow, diskPath, ext: getExt(fileRow.name) };
}

// DOCX 预览只放行 mammoth 内嵌的栅格图片（data:image/png|jpeg|gif|webp;base64），
// 并按文件头魔数复核真实格式；SVG、外链（像素追踪 / SSRF）、畸形 data URI 一律丢弃。
const DOCX_IMG_MAX_B64_CHARS = 8 * 1024 * 1024;
const DOCX_IMG_TOTAL_B64_CHARS = 32 * 1024 * 1024;
const DOCX_IMG_MAX_COUNT = 300;
const DOCX_IMG_DATA_URI_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,([A-Za-z0-9+/]+={0,2})$/i;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function sniffDocxRasterType(b64) {
  const head = Buffer.from(b64.slice(0, 24), "base64");
  if (head.length >= 8 && head.subarray(0, 8).equals(PNG_MAGIC)) return "png";
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "jpeg";
  const ascii = head.toString("latin1");
  if (ascii.startsWith("GIF87a") || ascii.startsWith("GIF89a")) return "gif";
  if (ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WEBP") return "webp";
  return "";
}

// 按 HTML 语义解析属性（同名取第一个），避免 alt="… src='…'" 之类把值里的文字当成属性。
function parseHtmlAttrs(attrs) {
  const out = new Map();
  const re = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(String(attrs || "")))) {
    const name = m[1].toLowerCase();
    if (out.has(name)) continue;
    const quoted = m[2] !== undefined || m[3] !== undefined;
    out.set(name, { value: m[2] ?? m[3] ?? m[4] ?? "", quoted });
  }
  return out;
}

// 返回安全标签或空串；被丢弃的图片计入 budget：格式不支持 / 不安全记 blocked，
// 合法但超出单张 8 MB、累计 32 MB 或 300 张上限的记 omitted，前端据此提示，绝不静默留空。
function sanitizeDocxImageTag(attrs, budget) {
  const blocked = () => {
    budget.blocked += 1;
    return "";
  };
  const omitted = () => {
    budget.omitted += 1;
    return "";
  };
  const parsed = parseHtmlAttrs(attrs);
  const src = parsed.get("src");
  if (!src || !src.quoted) return blocked();
  const m = DOCX_IMG_DATA_URI_RE.exec(src.value);
  if (!m) return blocked();
  const b64 = m[1];
  if (b64.length % 4 !== 0) return blocked();
  const kind = sniffDocxRasterType(b64);
  if (!kind) return blocked();
  if (b64.length > DOCX_IMG_MAX_B64_CHARS) return omitted();
  if (budget.count >= DOCX_IMG_MAX_COUNT || budget.chars + b64.length > DOCX_IMG_TOTAL_B64_CHARS) return omitted();
  budget.count += 1;
  budget.chars += b64.length;
  const alt = (parsed.has("alt") ? parsed.get("alt").value : "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .slice(0, 300)
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/`/g, "&#96;");
  return `<img src="data:image/${kind};base64,${b64}" alt="${alt}" loading="lazy" decoding="async" />`;
}

// stats（可选）回填 { keptImages, omittedImages, blockedImages }。
function sanitizeDocxHtml(html, stats) {
  let clean = String(html || "").replace(/\u0000/g, "");
  clean = clean.replace(/<(script|style|iframe|object|embed|form|input|button|meta|link|base)\b[^>]*>[\s\S]*?<\/\1>/gi, "");
  clean = clean.replace(/<(script|style|iframe|object|embed|form|input|button|meta|link|base)\b[^>]*\/?>/gi, "");
  // 先把 <img> 换成占位符；只有通过白名单的，最后才还原成重新拼出的安全标签。
  const safeImages = [];
  const imgBudget = { count: 0, chars: 0, omitted: 0, blocked: 0 };
  clean = clean.replace(/<img\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi, (full, attrs) => {
    const tag = sanitizeDocxImageTag(attrs, imgBudget);
    if (!tag) return "";
    safeImages.push(tag);
    return `\u0000DOCXIMG${safeImages.length - 1}\u0000`;
  });
  clean = clean.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");
  clean = clean.replace(/\b(href|src)\s*=\s*(?:"\s*(?:javascript|vbscript|data):[^"]*"|'\s*(?:javascript|vbscript|data):[^']*')/gi, '$1="#"');
  // Strip any remaining non-allowlisted tags while keeping their text content
  const allowedTags = new Set([
    "p", "br", "h1", "h2", "h3", "h4", "h5", "h6", "strong", "b", "em", "i", "u", "s", "del",
    "ul", "ol", "li", "blockquote", "pre", "code", "table", "thead", "tbody", "tr", "th", "td",
    "a", "hr", "sup", "sub", "span",
  ]);
  clean = clean.replace(/<\/?([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>/g, (full, tagName, attrs) => {
    const tag = tagName.toLowerCase();
    if (!allowedTags.has(tag)) return "";
    if (full.startsWith("</")) return `</${tag}>`;
    if (tag === "a") {
      const m = attrs.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
      const rawHref = (m && (m[1] || m[2]) || "").trim();
      const safeHref = /^https?:\/\//i.test(rawHref) ? rawHref.replace(/"/g, "&quot;") : "#";
      return `<a href="${safeHref}" target="_blank" rel="noopener noreferrer">`;
    }
    if (tag === "th" || tag === "td") {
      const cs = attrs.match(/\bcolspan\s*=\s*"?(\d+)"?/i);
      const rs = attrs.match(/\browspan\s*=\s*"?(\d+)"?/i);
      const kept = [cs ? `colspan="${cs[1]}"` : "", rs ? `rowspan="${rs[1]}"` : ""].filter(Boolean).join(" ");
      return kept ? `<${tag} ${kept}>` : `<${tag}>`;
    }
    return tag === "br" || tag === "hr" ? `<${tag} />` : `<${tag}>`;
  });
  if (stats && typeof stats === "object") {
    stats.keptImages = safeImages.length;
    stats.omittedImages = imgBudget.omitted;
    stats.blockedImages = imgBudget.blocked;
  }
  return clean.replace(/\u0000DOCXIMG(\d+)\u0000/g, (_, idx) => safeImages[Number(idx)] || "");
}

function parseCsvRows(text, delimiter, maxRows, maxCols) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  let truncated = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      if (row.length < maxCols) row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      if (row.length < maxCols) row.push(field);
      field = "";
      if (row.some((cell) => cell !== "")) rows.push(row);
      row = [];
      if (rows.length >= maxRows) {
        truncated = true;
        break;
      }
    } else {
      field += ch;
    }
  }
  if (!truncated && (field !== "" || row.length > 0)) {
    if (row.length < maxCols) row.push(field);
    if (row.some((cell) => cell !== "")) rows.push(row);
  }
  return { rows, truncated };
}

const PET_STATE_LABELS = {
  idle: "待机 Idle",
  thinking: "思考 Thinking",
  needs_input: "等你 Needs Input",
  complete: "完成 Complete",
  error: "困惑 Error",
  calling: "通话 Calling",
};

let hubDb = null;
let VAPID_KEYS = null;

function initHubDb() {
  if (hubDb) return hubDb;
  fs.mkdirSync(path.dirname(HUB_DB_PATH), { recursive: true });
  hubDb = new DatabaseSync(HUB_DB_PATH);
  hubDb.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS share_visibility (
      share_id TEXT PRIMARY KEY,
      visibility TEXT NOT NULL DEFAULT 'private',
      category TEXT,
      pinned INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      updated_by TEXT,
      share_created_at TEXT,
      share_creator_id TEXT,
      share_attempt_id TEXT
    );
    CREATE TABLE IF NOT EXISTS share_likes (
      share_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (share_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS mobile_auth_codes (
      code TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS immich_backup_keys (
      login_email TEXT PRIMARY KEY,
      pingvin_user_id TEXT UNIQUE,
      immich_user_id TEXT NOT NULL,
      immich_email TEXT NOT NULL,
      api_key TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS app_kv (
      k TEXT PRIMARY KEY,
      v TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS notification_devices (
      device_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      platform TEXT NOT NULL,
      device_name TEXT NOT NULL,
      subscription_json TEXT,
      device_token_hash TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      generation INTEGER NOT NULL DEFAULT 1,
      registration_id TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS notification_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      target_device_id TEXT NOT NULL,
      registration_id TEXT NOT NULL DEFAULT '',
      sender_user_id TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      url TEXT NOT NULL,
      tag TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      delivered_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS share_upload_sessions (
      share_id TEXT PRIMARY KEY,
      attempt_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'reserved',
      share_created_at TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS notification_device_aliases (
      alias_device_id TEXT PRIMARY KEY,
      real_device_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS notification_inbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      recipient_user_id TEXT NOT NULL,
      sender_user_id TEXT NOT NULL,
      visibility TEXT NOT NULL DEFAULT 'private',
      item_type TEXT NOT NULL DEFAULT 'share',
      item_id TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      target TEXT NOT NULL,
      tag TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      share_created_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_notif_dev_aliases_real ON notification_device_aliases(real_device_id);
    CREATE INDEX IF NOT EXISTS idx_notif_events_dev_id ON notification_events(target_device_id, id);
    CREATE INDEX IF NOT EXISTS idx_notif_inbox_user_id ON notification_inbox(recipient_user_id, id);
  `);

  const inboxCols = hubDb.prepare("PRAGMA table_info(notification_inbox)").all().map((c) => c.name);
  if (!inboxCols.includes("share_created_at")) {
    hubDb.exec("ALTER TABLE notification_inbox ADD COLUMN share_created_at TEXT;");
  }

  const visCols = hubDb.prepare("PRAGMA table_info(share_visibility)").all().map((c) => c.name);
  if (!visCols.includes("share_created_at")) {
    hubDb.exec("ALTER TABLE share_visibility ADD COLUMN share_created_at TEXT;");
  }
  if (!visCols.includes("share_creator_id")) {
    hubDb.exec("ALTER TABLE share_visibility ADD COLUMN share_creator_id TEXT;");
  }
  if (!visCols.includes("share_attempt_id")) {
    hubDb.exec("ALTER TABLE share_visibility ADD COLUMN share_attempt_id TEXT;");
  }

  const uploadSessCols = hubDb.prepare("PRAGMA table_info(share_upload_sessions)").all().map((c) => c.name);
  if (!uploadSessCols.includes("share_created_at")) {
    hubDb.exec("ALTER TABLE share_upload_sessions ADD COLUMN share_created_at TEXT;");
  }

  const immichKeyCols = hubDb.prepare("PRAGMA table_info(immich_backup_keys)").all().map((c) => c.name);
  if (!immichKeyCols.includes("pingvin_user_id")) {
    hubDb.exec("ALTER TABLE immich_backup_keys ADD COLUMN pingvin_user_id TEXT;");
  }
  hubDb.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_immich_backup_keys_pingvin_user_id ON immich_backup_keys(pingvin_user_id) WHERE pingvin_user_id IS NOT NULL;"
  );

  hubDb.exec(`
    CREATE TABLE IF NOT EXISTS photo_album_smart_rules (
      user_id TEXT NOT NULL,
      album_id TEXT NOT NULL,
      match_mode TEXT NOT NULL DEFAULT 'auto',
      keywords TEXT NOT NULL DEFAULT '',
      auto_add INTEGER NOT NULL DEFAULT 1,
      max_visual_items INTEGER NOT NULL DEFAULT 24,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, album_id)
    );
    CREATE TABLE IF NOT EXISTS photo_rec_dismissals (
      user_id TEXT NOT NULL,
      rec_type TEXT NOT NULL,
      rec_key TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, rec_type, rec_key)
    );
  `);

  albumReview.init(hubDb);
  deleteTombstones.init(hubDb);
  const notifDevCols = hubDb.prepare("PRAGMA table_info(notification_devices)").all().map((c) => c.name);
  if (!notifDevCols.includes("generation")) {
    hubDb.exec("ALTER TABLE notification_devices ADD COLUMN generation INTEGER NOT NULL DEFAULT 1;");
  }
  if (!notifDevCols.includes("registration_id")) {
    hubDb.exec("ALTER TABLE notification_devices ADD COLUMN registration_id TEXT NOT NULL DEFAULT '';");
  }
  const notifEvCols = hubDb.prepare("PRAGMA table_info(notification_events)").all().map((c) => c.name);
  if (!notifEvCols.includes("registration_id")) {
    hubDb.exec("ALTER TABLE notification_events ADD COLUMN registration_id TEXT NOT NULL DEFAULT '';");
  }
  hubDb.exec("CREATE INDEX IF NOT EXISTS idx_notif_events_dev_reg_id ON notification_events(target_device_id, registration_id, id);");

  // M2: Atomically backfill registration_id on legacy v2.3.1 devices AND their pending notification_events
  // so upgrading from v2.3.1 -> v2.3.2 never silently drops pre-existing pending Android notifications.
  hubDb.exec("BEGIN IMMEDIATE");
  try {
    const missingRegRows = hubDb
      .prepare("SELECT device_id FROM notification_devices WHERE registration_id IS NULL OR registration_id = ''")
      .all();
    if (missingRegRows.length > 0) {
      const backfillDevStmt = hubDb.prepare("UPDATE notification_devices SET registration_id = ? WHERE device_id = ?");
      const backfillEvStmt = hubDb.prepare(
        "UPDATE notification_events SET registration_id = ? WHERE target_device_id = ? AND (registration_id IS NULL OR registration_id = '')"
      );
      for (const r of missingRegRows) {
        const regId = newRegistrationId();
        backfillDevStmt.run(regId, r.device_id);
        backfillEvStmt.run(regId, r.device_id);
      }
    }
    hubDb.exec(`
      UPDATE notification_events
      SET registration_id = (
        SELECT d.registration_id
        FROM notification_devices d
        WHERE d.device_id = notification_events.target_device_id
          AND d.registration_id IS NOT NULL
          AND d.registration_id != ''
      )
      WHERE (registration_id IS NULL OR registration_id = '')
        AND EXISTS (
          SELECT 1
          FROM notification_devices d
          WHERE d.device_id = notification_events.target_device_id
            AND d.registration_id IS NOT NULL
            AND d.registration_id != ''
        );
    `);
    hubDb.exec("COMMIT");
  } catch (err) {
    try {
      hubDb.exec("ROLLBACK");
    } catch {}
    throw err;
  }

  VAPID_KEYS = getOrCreateVapidKeys();
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_KEYS.publicKey, VAPID_KEYS.privateKey);
  return hubDb;
}

function sha256Hex(str) {
  return crypto.createHash("sha256").update(String(str || "")).digest("hex");
}

function newRegistrationId() {
  return typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : crypto.randomBytes(16).toString("hex");
}

function getOrCreateVapidKeys() {
  const row = hubDb.prepare("SELECT v FROM app_kv WHERE k = 'vapid_keys'").get();
  if (row && row.v) {
    try {
      const parsed = JSON.parse(row.v);
      if (parsed.publicKey && parsed.privateKey) return parsed;
    } catch {}
  }
  const keys = webpush.generateVAPIDKeys();
  hubDb.prepare("INSERT OR REPLACE INTO app_kv (k, v) VALUES ('vapid_keys', ?)").run(JSON.stringify(keys));
  return keys;
}

const sseClients = new Map(); // deviceId -> Set<res>
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{8,80}$/;

function formatBytesShort(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function authenticateDeviceToken(req) {
  const deviceId = String(req.headers["x-device-id"] || req.query.deviceId || "").trim();
  const token = String(req.headers["x-device-token"] || req.query.token || "").trim();
  if (!DEVICE_ID_RE.test(deviceId)) return null;
  const row = hubDb
    .prepare(
      "SELECT device_id, user_id, platform, device_name, device_token_hash, enabled, COALESCE(generation, 1) AS generation, registration_id FROM notification_devices WHERE device_id = ?"
    )
    .get(deviceId);
  if (!row || !row.enabled || !row.registration_id) return null;

  if (token && row.device_token_hash) {
    const hash = sha256Hex(token);
    const a = Buffer.from(hash, "utf8");
    const b = Buffer.from(String(row.device_token_hash), "utf8");
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      return row;
    }
    return null;
  }

  const user = getAuthUser(req);
  if (user && user.id === row.user_id) {
    return row;
  }
  return null;
}

function isDeviceRegistrationCurrent(deviceId, expectedRegistrationId) {
  if (!deviceId || !expectedRegistrationId) return false;
  const row = hubDb
    .prepare("SELECT enabled, registration_id FROM notification_devices WHERE device_id = ?")
    .get(deviceId);
  if (!row || !row.enabled) return false;
  return String(row.registration_id || "") === String(expectedRegistrationId);
}

function isDeviceGenerationCurrent(deviceId, expectedGeneration, expectedRegistrationId) {
  if (!deviceId) return false;
  const row = hubDb
    .prepare("SELECT enabled, COALESCE(generation, 1) AS generation, registration_id FROM notification_devices WHERE device_id = ?")
    .get(deviceId);
  if (!row || !row.enabled) return false;
  if (expectedRegistrationId !== undefined) {
    if (!expectedRegistrationId || String(row.registration_id || "") !== String(expectedRegistrationId)) {
      return false;
    }
  }
  return Number(row.generation) === Number(expectedGeneration || 1);
}

const NOTIF_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NOTIF_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const NOTIF_ALLOWED_TABS = new Set(["store", "mine", "photos"]);
const NOTIF_ALLOWED_CATS = new Set(["all", "web", "pet", "photo", "doc", "software", "other"]);
const NOTIF_ALLOWED_MINE_FILTERS = new Set(["all", "family", "private", "public"]);
const NOTIF_ALLOWED_PHOTO_SUBTABS = new Set(["timeline", "explore", "albums", "shared", "trash"]);
const NOTIF_ALLOWED_PHOTO_FILTERS = new Set(["all", "favorites", "archive"]);
const NOTIF_CONTROL_OR_WS_RE = /[\u0000-\u001f\u007f]/;
const NOTIF_ENCODED_UNSAFE_RE = /%(?:00|0a|0d|5c)/i;
const NOTIF_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const NOTIF_DANGEROUS_SCHEME_RE = /(?:^|[\s/=?&#])(?:javascript|vbscript|data|file|blob):/i;

function validateNotificationParamPairs(params) {
  const clean = new URLSearchParams();
  let shareFromParam = "";
  for (const [k, rawVal] of params.entries()) {
    const rawKeyStr = String(k || "");
    const rawValStr = String(rawVal || "");
    if (NOTIF_CONTROL_OR_WS_RE.test(rawKeyStr) || NOTIF_CONTROL_OR_WS_RE.test(rawValStr)) {
      return { ok: false, reason: `invalid_param_${rawKeyStr}` };
    }
    const v = rawValStr.trim();
    if (!v || v.length > 120) {
      return { ok: false, reason: `invalid_param_${k}` };
    }
    if (k === "tab") {
      if (!NOTIF_ALLOWED_TABS.has(v)) return { ok: false, reason: "invalid_tab" };
      clean.set(k, v);
    } else if (k === "share") {
      if (!SHARE_ID_RE.test(v)) return { ok: false, reason: "invalid_share_param" };
      shareFromParam = v;
      clean.set(k, v);
    } else if (k === "cat") {
      if (!NOTIF_ALLOWED_CATS.has(v)) return { ok: false, reason: "invalid_cat" };
      clean.set(k, v);
    } else if (k === "mf") {
      if (!NOTIF_ALLOWED_MINE_FILTERS.has(v)) return { ok: false, reason: "invalid_mf" };
      clean.set(k, v);
    } else if (k === "sub") {
      if (!NOTIF_ALLOWED_PHOTO_SUBTABS.has(v)) return { ok: false, reason: "invalid_sub" };
      clean.set(k, v);
    } else if (k === "pf") {
      if (!NOTIF_ALLOWED_PHOTO_FILTERS.has(v)) return { ok: false, reason: "invalid_pf" };
      clean.set(k, v);
    } else if (k === "album" || k === "person") {
      if (!NOTIF_UUID_RE.test(v)) return { ok: false, reason: `invalid_${k}` };
      clean.set(k, v);
    } else if (k === "view") {
      if (v !== "duplicates") return { ok: false, reason: "invalid_view" };
      clean.set(k, v);
    } else if (k === "from" || k === "to") {
      if (!NOTIF_DATE_RE.test(v)) return { ok: false, reason: `invalid_${k}` };
      clean.set(k, v);
    } else if (k === "city" || k === "q") {
      if (NOTIF_DANGEROUS_SCHEME_RE.test(v)) return { ok: false, reason: `unsafe_${k}` };
      clean.set(k, v);
    } else {
      return { ok: false, reason: `disallowed_param_${k}` };
    }
  }
  return { ok: true, params: clean, shareFromParam };
}

function validateNotificationTarget(rawTarget) {
  if (typeof rawTarget !== "string") {
    return { ok: false, reason: "not_a_string" };
  }
  if (NOTIF_CONTROL_OR_WS_RE.test(rawTarget)) {
    return { ok: false, reason: "control_chars" };
  }
  const trimmed = rawTarget.trim();
  if (!trimmed || trimmed.length > 512) {
    return { ok: false, reason: "empty_or_too_long" };
  }
  if (
    trimmed.includes("\\") ||
    NOTIF_ENCODED_UNSAFE_RE.test(trimmed) ||
    NOTIF_SCHEME_RE.test(trimmed) ||
    trimmed.startsWith("//") ||
    !trimmed.startsWith("/")
  ) {
    return { ok: false, reason: "unsafe_prefix_or_scheme" };
  }

  let parsed;
  try {
    parsed = new URL(trimmed, "https://orange-hub.invalid");
  } catch {
    return { ok: false, reason: "url_parse_failed" };
  }
  if (
    parsed.origin !== "https://orange-hub.invalid" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    !parsed.pathname.startsWith("/") ||
    parsed.pathname.startsWith("//")
  ) {
    return { ok: false, reason: "origin_mismatch" };
  }

  let decodedPath;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    return { ok: false, reason: "malformed_encoding" };
  }
  if (
    NOTIF_CONTROL_OR_WS_RE.test(decodedPath) ||
    decodedPath.includes("\\") ||
    decodedPath.includes("//") ||
    decodedPath.includes(":")
  ) {
    return { ok: false, reason: "unsafe_decoded_path" };
  }
  const pathSegments = decodedPath.split("/").filter(Boolean);
  if (pathSegments.some((seg) => seg === "." || seg === "..")) {
    return { ok: false, reason: "path_traversal" };
  }

  // 1. Canonical share route: /s/:id or /share/:id -> /s/:id
  const shareMatch = decodedPath.match(/^\/(?:s|share)\/([^/]+)$/);
  if (shareMatch) {
    const shareId = shareMatch[1];
    if (!SHARE_ID_RE.test(shareId)) {
      return { ok: false, reason: "invalid_share_id" };
    }
    if (parsed.search || parsed.hash) {
      return { ok: false, reason: "unexpected_share_params" };
    }
    return { ok: true, target: `/s/${shareId}` };
  }

  // 2. Canonical hosted artifact root route: /a/:slug/ (no arbitrary subpaths, query, or fragment)
  const artMatch = decodedPath.match(/^\/a\/([^/]+)\/?$/);
  if (artMatch) {
    const slug = artMatch[1];
    if (!ARTIFACT_SLUG_RE.test(slug)) {
      return { ok: false, reason: "invalid_artifact_slug" };
    }
    if (parsed.search || parsed.hash) {
      return { ok: false, reason: "unexpected_artifact_params" };
    }
    return { ok: true, target: `/a/${slug}/` };
  }

  // 3. Hub SPA routes: /, /family, /store with strictly allowlisted query/hash params
  if (decodedPath === "/" || decodedPath === "/family" || decodedPath === "/store") {
    const queryCheck = validateNotificationParamPairs(parsed.searchParams);
    if (!queryCheck.ok) return queryCheck;

    let cleanHashStr = "";
    let shareFromHash = "";
    if (parsed.hash && parsed.hash !== "#") {
      const rawHash = parsed.hash.slice(1);
      if (
        rawHash.startsWith("/") ||
        rawHash.includes("\\") ||
        NOTIF_SCHEME_RE.test(rawHash) ||
        NOTIF_DANGEROUS_SCHEME_RE.test(rawHash)
      ) {
        return { ok: false, reason: "unsafe_hash" };
      }
      const hashCheck = validateNotificationParamPairs(new URLSearchParams(rawHash));
      if (!hashCheck.ok) return hashCheck;
      cleanHashStr = hashCheck.params.toString();
      shareFromHash = hashCheck.shareFromParam;
    }

    const cleanQueryStr = queryCheck.params.toString();
    const shareTargetId = queryCheck.shareFromParam || shareFromHash;
    if (shareTargetId) {
      return { ok: true, target: `/s/${shareTargetId}` };
    }

    const qPart = cleanQueryStr ? `?${cleanQueryStr}` : "";
    const hPart = cleanHashStr ? `#${cleanHashStr}` : "";
    return { ok: true, target: `/${qPart}${hPart}` };
  }

  return { ok: false, reason: "path_not_allowlisted" };
}

function normalizeNotificationTarget(rawTarget, fallback = "/") {
  const verdict = validateNotificationTarget(rawTarget);
  return verdict.ok ? verdict.target : fallback;
}

function recordNotificationInbox(recipientUserIds, entry) {
  if (!Array.isArray(recipientUserIds) || recipientUserIds.length === 0) return;
  const now = entry.createdAt || Date.now();
  const safeTarget = normalizeNotificationTarget(entry.target || entry.url, "/");
  try {
    hubDb.prepare("DELETE FROM notification_inbox WHERE created_at < ?").run(now - 14 * 24 * 3600 * 1000);
  } catch {}
  const ins = hubDb.prepare(
    `INSERT INTO notification_inbox (recipient_user_id, sender_user_id, visibility, item_type, item_id, title, body, target, tag, created_at, share_created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const uniqueUsers = Array.from(new Set(recipientUserIds.map((u) => String(u || "").trim()).filter(Boolean)));
  const normShareCreatedAt = entry.shareCreatedAt ? normalizePingvinCreatedAt(entry.shareCreatedAt) : null;
  for (const uid of uniqueUsers) {
    try {
      ins.run(
        uid,
        String(entry.senderUserId || ""),
        String(entry.visibility || "private"),
        String(entry.itemType || "share"),
        String(entry.itemId || ""),
        String(entry.title || `${CANONICAL_APP_NAME} 通知`),
        String(entry.body || ""),
        safeTarget,
        String(entry.tag || "family-hub"),
        now,
        normShareCreatedAt || null
      );
    } catch {}
  }
}

function pushSseEvent(deviceId, eventRow, expectedRegistrationId) {
  const set = sseClients.get(deviceId);
  if (!set || set.size === 0) return false;
  const safeTarget = normalizeNotificationTarget(eventRow.target || eventRow.url, "/");
  const data = JSON.stringify({
    id: eventRow.id,
    title: eventRow.title,
    body: eventRow.body,
    url: safeTarget,
    target: safeTarget,
    tag: eventRow.tag,
    createdAt: eventRow.created_at,
  });
  let sentAny = false;
  for (const entry of Array.from(set)) {
    const res = entry && entry.res ? entry.res : entry;
    const entryRegId = entry && typeof entry.registrationId === "string" ? entry.registrationId : "";
    if (!expectedRegistrationId || entryRegId !== String(expectedRegistrationId)) {
      try { res.end(); } catch {}
      set.delete(entry);
      continue;
    }
    try {
      res.write(`id: ${eventRow.id}\nevent: notification\ndata: ${data}\n\n`);
      sentAny = true;
    } catch {
      set.delete(entry);
    }
  }
  if (set.size === 0) sseClients.delete(deviceId);
  return sentAny;
}

function revokeDeviceStreamsAndQueue(deviceId) {
  if (!deviceId) return;
  hubDb.prepare("DELETE FROM notification_events WHERE target_device_id = ?").run(deviceId);
  const clients = sseClients.get(deviceId);
  if (clients) {
    for (const entry of Array.from(clients)) {
      const c = entry && entry.res ? entry.res : entry;
      try { c.end(); } catch {}
    }
    sseClients.delete(deviceId);
  }
}

async function deliverNotificationToDevices(devices, senderUserId, payload) {
  const now = Date.now();
  const safeTarget = normalizeNotificationTarget(payload && (payload.target || payload.url), "/");
  const normalizedPayload = Object.assign({}, payload, {
    url: safeTarget,
    target: safeTarget,
  });
  // Prune old notification events (> 7 days)
  try {
    hubDb.prepare("DELETE FROM notification_events WHERE created_at < ?").run(now - 7 * 24 * 3600 * 1000);
  } catch {}

  let webPushSent = 0;
  let webPushFailed = 0;
  let androidQueued = 0;
  let androidLivePushed = 0;

  const insertEventIfCurrent = hubDb.prepare(
    `INSERT INTO notification_events (target_device_id, registration_id, sender_user_id, title, body, url, tag, created_at, delivered_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, NULL
     WHERE EXISTS (
       SELECT 1 FROM notification_devices
       WHERE device_id = ? AND registration_id = ? AND enabled = 1
     )`
  );
  const markDelivered = hubDb.prepare("UPDATE notification_events SET delivered_at = ? WHERE id = ?");

  for (const dev of devices) {
    const expectedRegId = String(dev.registration_id || "");
    if (!expectedRegId || !isDeviceRegistrationCurrent(dev.device_id, expectedRegId)) {
      continue;
    }
    if (dev.platform === "webpush") {
      if (!dev.subscription_json) continue;
      let sub;
      try {
        sub = JSON.parse(dev.subscription_json);
      } catch {
        continue;
      }
      try {
        await webpush.sendNotification(sub, JSON.stringify(normalizedPayload), { TTL: 86400 });
        webPushSent++;
      } catch (err) {
        webPushFailed++;
        const code = err && (err.statusCode || err.status);
        if (code === 404 || code === 410) {
          // Subscription expired/revoked by browser -> clean up stale device ONLY if non-reusable registration_id still matches (M2)
          hubDb
            .prepare("DELETE FROM notification_devices WHERE device_id = ? AND registration_id = ?")
            .run(dev.device_id, expectedRegId);
        }
      }
    } else if (dev.platform === "android") {
      // Atomically verify registration_id at INSERT time so delete+recreate or rotation can never receive stale events (M2)
      const info = insertEventIfCurrent.run(
        dev.device_id,
        expectedRegId,
        senderUserId,
        normalizedPayload.title,
        normalizedPayload.body,
        safeTarget,
        normalizedPayload.tag,
        now,
        dev.device_id,
        expectedRegId
      );
      if (!info || Number(info.changes || 0) === 0) {
        continue;
      }
      const evId = Number(info.lastInsertRowid);
      androidQueued++;
      const pushed = pushSseEvent(
        dev.device_id,
        {
          id: evId,
          title: normalizedPayload.title,
          body: normalizedPayload.body,
          url: safeTarget,
          target: safeTarget,
          tag: normalizedPayload.tag,
          created_at: now,
        },
        expectedRegId
      );
      if (pushed) {
        markDelivered.run(now, evId);
        androidLivePushed++;
      }
    }
  }

  return {
    targeted: devices.length,
    webPushSent,
    webPushFailed,
    androidQueued,
    androidLivePushed,
  };
}

function withPingvinDb(fn) {
  const db = new DatabaseSync(PINGVIN_DB_PATH, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 3000;");
    return fn(db);
  } finally {
    db.close();
  }
}

function getPingvinRuntimeConfig() {
  return withPingvinDb((db) => {
    const rows = db
      .prepare("SELECT category, name, value, defaultValue FROM Config WHERE category IN ('internal', 'general', 'share', 'oauth')")
      .all();
    const map = {};
    for (const r of rows) {
      const val = r.value !== null && r.value !== undefined && r.value !== "" ? r.value : r.defaultValue;
      map[`${r.category}.${r.name}`] = val;
    }
    const providers = [];
    for (const p of ["microsoft", "google", "github", "discord", "oidc"]) {
      if (map[`oauth.${p}-enabled`] === "true") {
        providers.push(p);
      }
    }
    return {
      jwtSecret: map["internal.jwtSecret"] || "",
      appName: resolveCanonicalAppName(map["general.appName"]),
      appUrl: (map["general.appUrl"] || DEFAULT_APP_URL).replace(/\/+$/, ""),
      chunkSize: parseInt(map["share.chunkSize"] || "20000000", 10) || 20000000,
      maxSize: parseInt(map["share.maxSize"] || "10737418240", 10) || 10737418240,
      oauthProviders: providers,
    };
  });
}

function seedInitialShares() {
  if (!SEED_PINNED_SHARE_ID) return;
  try {
    const exists = withPingvinDb((db) =>
      db.prepare("SELECT id, createdAt, creatorId FROM Share WHERE id = ?").get(SEED_PINNED_SHARE_ID)
    );
    if (exists) {
      const gen = computeShareGeneration(exists);
      hubDb
        .prepare(
          "INSERT OR IGNORE INTO share_visibility (share_id, visibility, category, pinned, updated_at, updated_by, share_created_at, share_creator_id, share_attempt_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
        )
        .run(
          SEED_PINNED_SHARE_ID,
          "family",
          "pet",
          1,
          Date.now(),
          "system-seed",
          gen ? gen.createdAt : null,
          gen ? gen.creatorId : null,
          gen ? gen.attemptId : ""
        );
    }
  } catch (err) {
    console.warn("Seed check warning:", err.message);
  }
}

function backfillShareVisibilityGenerations() {
  try {
    const unboundRows = hubDb
      .prepare(
        "SELECT share_id, updated_at, updated_by FROM share_visibility WHERE share_id NOT LIKE 'artifact:%' AND (share_created_at IS NULL OR share_created_at = '')"
      )
      .all();
    if (unboundRows.length === 0) return;
    const liveShares = withPingvinDb((db) =>
      db.prepare("SELECT id, createdAt, creatorId FROM Share").all()
    );
    const liveById = new Map();
    for (const s of liveShares) liveById.set(s.id, s);

    // Only committed share_upload_sessions rows carrying an explicit share_created_at can prove
    // that an unbound legacy share_visibility row belongs to the current live share generation.
    // All unprovable unbound rows are intentionally left unbound (invalid -> default private)
    // so a reused short link can NEVER inherit a deleted prior generation's visibility/pinned/category.
    const committedSessions = hubDb
      .prepare(
        "SELECT share_id, attempt_id, user_id, share_created_at, created_at, updated_at FROM share_upload_sessions WHERE status = 'committed' AND share_created_at IS NOT NULL AND share_created_at != ''"
      )
      .all();
    const sessionById = new Map();
    for (const sess of committedSessions) sessionById.set(sess.share_id, sess);

    const updStmt = hubDb.prepare(
      "UPDATE share_visibility SET share_created_at = ?, share_creator_id = ?, share_attempt_id = ? WHERE share_id = ? AND (share_created_at IS NULL OR share_created_at = '')"
    );
    hubDb.exec("BEGIN IMMEDIATE");
    try {
      for (const r of unboundRows) {
        const live = liveById.get(r.share_id);
        const sess = sessionById.get(r.share_id);
        if (!live || !sess) continue;
        const gen = computeShareGeneration(live);
        if (!gen || !gen.createdAt || !gen.creatorId) continue;
        const sessCreatedAt = normalizePingvinCreatedAt(sess.share_created_at);
        const genCreatedMs = Number(gen.createdAt);
        const visUpdatedMs = Number(r.updated_at);
        const provableMatch =
          sessCreatedAt === gen.createdAt &&
          String(sess.user_id || "").trim() === gen.creatorId &&
          (!gen.attemptId || String(sess.attempt_id || "").trim() === gen.attemptId) &&
          Number.isFinite(genCreatedMs) &&
          Number.isFinite(visUpdatedMs) &&
          visUpdatedMs >= genCreatedMs &&
          (!r.updated_by || String(r.updated_by).trim() === gen.creatorId);
        if (provableMatch) {
          updStmt.run(gen.createdAt, gen.creatorId, gen.attemptId, r.share_id);
        }
      }
      hubDb.exec("COMMIT");
    } catch (err) {
      try {
        hubDb.exec("ROLLBACK");
      } catch {}
      throw err;
    }
  } catch (err) {
    console.warn("Backfill share_visibility generations warning:", err.message);
  }
}

function formatDisplayName(user) {
  if (!user) return "家庭成员";
  const email = user.email || "";
  if (email.includes("@")) {
    return email.split("@")[0];
  }
  return user.username || "家庭成员";
}

function getUserAvatarUrl(userId) {
  if (!userId || !/^[0-9a-f-]{36}$/i.test(String(userId))) return null;
  const avatarDir = path.join(path.dirname(PINGVIN_DB_PATH), "avatars");
  const imgFile = path.join(avatarDir, `${userId}.img`);
  if (!fs.existsSync(imgFile)) return null;
  let ver = "";
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(avatarDir, `${userId}.json`), "utf-8"));
    if (meta && meta.etag) ver = `?v=${encodeURIComponent(meta.etag)}`;
  } catch {
    // ignore metadata read errors
  }
  return `/api/avatars/${encodeURIComponent(userId)}${ver}`;
}

function isCanonicalSqliteAdmin(val, sqlType) {
  return sqlType === "integer" && val === 1;
}

function getAuthUser(req) {
  const token = req.cookies && req.cookies.access_token;
  if (!token) return null;
  try {
    const cfg = getPingvinRuntimeConfig();
    if (!cfg.jwtSecret) return null;
    const payload = jwt.verify(token, cfg.jwtSecret);
    if (!payload || !payload.sub) return null;
    const row = withPingvinDb((db) =>
      db.prepare("SELECT id, username, email, isAdmin, typeof(isAdmin) AS isAdminType FROM User WHERE id = ?").get(payload.sub)
    );
    if (!row) return null;
    return {
      id: row.id,
      username: row.username,
      email: row.email,
      displayName: formatDisplayName(row),
      avatarUrl: getUserAvatarUrl(row.id),
      isAdmin: isCanonicalSqliteAdmin(row.isAdmin, row.isAdminType),
    };
  } catch {
    return null;
  }
}

function computeShareGeneration(share) {
  if (!share || !share.id) return null;
  const createdAt = normalizePingvinCreatedAt(share.createdAt);
  const creatorId = share.creatorId ? String(share.creatorId).trim() : "";
  const marker = readShareAttemptMarker(share.id);
  const attemptId =
    marker &&
    marker.shareId === share.id &&
    Boolean(createdAt) &&
    marker.createdAt === createdAt &&
    (!creatorId || !marker.creatorId || marker.creatorId === creatorId)
      ? marker.attemptId
      : "";
  return {
    shareId: share.id,
    createdAt,
    creatorId,
    attemptId,
  };
}

function isVisibilityRowMatchingShare(visRow, share) {
  if (!visRow || !share) return false;
  const gen = computeShareGeneration(share);
  if (!gen || !gen.createdAt) return false;
  const rowCreatedAt = typeof visRow.share_created_at === "string" ? visRow.share_created_at.trim() : "";
  const rowCreatorId = typeof visRow.share_creator_id === "string" ? visRow.share_creator_id.trim() : "";
  const rowAttemptId = typeof visRow.share_attempt_id === "string" ? visRow.share_attempt_id.trim() : "";
  if (!rowCreatedAt || rowCreatedAt !== gen.createdAt) {
    return false;
  }
  if (rowCreatorId && gen.creatorId && rowCreatorId !== gen.creatorId) {
    return false;
  }
  if (rowAttemptId !== gen.attemptId) {
    return false;
  }
  return true;
}

function getVisibilityRow(shareId) {
  return hubDb
    .prepare(
      "SELECT share_id, visibility, category, pinned, updated_at, updated_by, share_created_at, share_creator_id, share_attempt_id FROM share_visibility WHERE share_id = ?"
    )
    .get(shareId);
}

function isShareExpired(expiration, now = Date.now()) {
  const exp = Number(expiration || 0);
  return exp !== 0 && exp <= now;
}

function checkShareAccess(shareId, user) {
  const share = withPingvinDb((db) =>
    db
      .prepare(
        `SELECT s.id, s.createdAt, s.name, s.description, s.creatorId, s.expiration,
                s.uploadLocked, s.isZipReady, s.views,
                sec.password AS securityPassword, sec.maxViews AS maxViews
         FROM Share s
         LEFT JOIN ShareSecurity sec ON sec.shareId = s.id
         WHERE s.id = ?`
      )
      .get(shareId)
  );
  if (!share) {
    if (!user) {
      return { status: 401, error: "auth_required", message: "请先登录家庭账号后访问此分享" };
    }
    return { status: 404, error: "not_found", message: "未找到该分享，可能已被删除或链接有误" };
  }
  const rawVisRow = getVisibilityRow(shareId);
  const visRow = isVisibilityRowMatchingShare(rawVisRow, share) ? rawVisRow : null;
  const visibility = visRow && VALID_VISIBILITIES.has(visRow.visibility) ? visRow.visibility : "private";

  if (visibility !== "public") {
    if (!user) {
      return { status: 401, error: "auth_required", message: "请先登录家庭账号后访问此分享" };
    }
    if (visibility === "private" && share.creatorId !== user.id) {
      return {
        status: 403,
        error: "private_share_only_owner",
        message: "此分享已设为「仅自己访问」，只有创建者本人账号可以查看或下载",
        visibility,
      };
    }
  }
  if (isShareExpired(share.expiration)) {
    return { status: 410, error: "expired", message: "该分享已过期", visibility, share };
  }
  return { status: 200, visibility, visRow, share };
}

function getExt(filename) {
  return path.extname(String(filename || "")).toLowerCase();
}

function detectCategory(files, storedCategory) {
  if (storedCategory && VALID_CATEGORIES.has(storedCategory)) {
    return storedCategory;
  }
  const names = files.map((f) => String(f.name || "").toLowerCase());
  if (names.includes("pet.json")) return "pet";
  const exts = names.map(getExt);
  if (exts.some((e) => e === ".apk")) return "software";
  if (exts.some((e) => DOC_EXTS.has(e))) return "doc";
  if (exts.length > 0 && exts.every((e) => MEDIA_EXTS.has(e))) return "photo";
  if (exts.some((e) => SOFTWARE_EXTS.has(e))) return "software";
  if (exts.some((e) => IMAGE_EXTS.has(e))) return "photo";
  return "other";
}

function parsePetMetadata(shareId, files) {
  const petFile = files.find((f) => String(f.name || "").toLowerCase() === "pet.json");
  if (!petFile || Number(petFile.size || 0) > 131072) return null;
  try {
    const diskPath = path.join(PINGVIN_UPLOADS_DIR, shareId, petFile.id);
    if (!fs.existsSync(diskPath)) return null;
    const raw = JSON.parse(fs.readFileSync(diskPath, "utf8"));
    const byName = new Map();
    for (const f of files) {
      byName.set(String(f.name || "").toLowerCase(), f);
    }
    const states = [];
    const stickerMap = raw.stickerMap && typeof raw.stickerMap === "object" ? raw.stickerMap : {};
    const orderedKeys = ["idle", "thinking", "needs_input", "complete", "error", "calling"];
    for (const key of Object.keys(stickerMap)) {
      if (!orderedKeys.includes(key)) orderedKeys.push(key);
    }
    for (const state of orderedKeys) {
      const entry = stickerMap[state];
      if (!entry || !Array.isArray(entry.stickers)) continue;
      const matched = [];
      for (const sName of entry.stickers) {
        const base = path.basename(String(sName || "")).toLowerCase();
        const found = byName.get(base);
        if (found) {
          matched.push({ id: found.id, name: found.name });
        }
      }
      if (matched.length > 0) {
        states.push({
          state,
          label: PET_STATE_LABELS[state] || state,
          files: matched,
        });
      }
    }
    const persona = raw.persona && typeof raw.persona === "object" ? raw.persona : {};
    return {
      id: raw.id || null,
      name: raw.name || null,
      description: persona.description || raw.description || null,
      tone: Array.isArray(persona.tone) ? persona.tone.slice(0, 8) : [],
      catchphrases: Array.isArray(persona.catchphrases)
        ? persona.catchphrases.slice(0, 6)
        : typeof persona.catchphrases === "string" && persona.catchphrases.trim()
        ? [persona.catchphrases.trim()]
        : [],
      addressUser: persona.addressUser || null,
      states,
    };
  } catch {
    return null;
  }
}

function getLikesMap(userId) {
  const counts = new Map();
  const mine = new Set();
  const rows = hubDb.prepare("SELECT share_id, COUNT(*) AS cnt FROM share_likes GROUP BY share_id").all();
  for (const r of rows) counts.set(r.share_id, Number(r.cnt));
  if (userId) {
    const myRows = hubDb.prepare("SELECT share_id FROM share_likes WHERE user_id = ?").all(userId);
    for (const r of myRows) mine.add(r.share_id);
  }
  return { counts, mine };
}

function getAllVisibilitiesMap() {
  const map = new Map();
  const rows = hubDb
    .prepare(
      "SELECT share_id, visibility, category, pinned, updated_at, updated_by, share_created_at, share_creator_id, share_attempt_id FROM share_visibility"
    )
    .all();
  for (const r of rows) map.set(r.share_id, r);
  return map;
}

const cardPreviewCache = new Map();

function setCardPreviewCache(key, value) {
  if (cardPreviewCache.size >= 500) {
    const firstKey = cardPreviewCache.keys().next().value;
    if (firstKey !== undefined) cardPreviewCache.delete(firstKey);
  }
  cardPreviewCache.set(key, value);
}

function readHeadUtf8(diskPath, maxBytes) {
  const stat = fs.statSync(diskPath);
  const len = Math.min(stat.size, maxBytes);
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(diskPath, "r");
  try {
    fs.readSync(fd, buf, 0, len, 0);
  } finally {
    fs.closeSync(fd);
  }
  return buf.toString("utf8");
}

function extractMarkdownSnippet(text, fallbackName) {
  const rawLines = String(text || "").replace(/\r\n/g, "\n").split("\n");
  let title = "";
  const lines = [];
  let inFence = false;
  for (const raw of rawLines) {
    const trimmed = raw.trim();
    if (trimmed.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (!trimmed) continue;
    const h = trimmed.match(/^#{1,4}\s+(.+)$/);
    if (h && !title) {
      title = h[1].replace(/[*_`~]/g, "").slice(0, 60);
      continue;
    }
    const clean = trimmed
      .replace(/^[-*+]\s+/, "• ")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/[*_`~]/g, "")
      .slice(0, 90);
    if (clean) lines.push(clean);
    if (lines.length >= 5) break;
  }
  return { title: title || fallbackName, lines };
}

// 仅预览工作簿，不让解析器把任意文本或 HTML 当成表格。保留旧版 BIFF .xls。
function readPreviewWorkbook(diskPath, sheetRows) {
  if (fs.statSync(diskPath).size > 25 * 1024 * 1024) return null;
  const bytes = fs.readFileSync(diskPath);
  const magic = bytes.subarray(0, 8).toString("hex");
  if (!/^(504b0304|d0cf11e0a1b11ae1|09(?:00|02|04|08))/.test(magic)) return null;
  try {
    const workbook = XLSX.read(bytes, { type: "buffer", sheetRows, cellFormula: false, cellHTML: false });
    return workbook.SheetNames?.length ? workbook : null;
  } catch {
    return null;
  }
}

function buildCardPreview(shareId, normalizedFiles) {
  if (!normalizedFiles || normalizedFiles.length === 0) return null;
  const priority = ["pdf", "xlsx", "csv", "docx", "markdown", "video", "text", "audio"];
  let picked = null;
  for (const ptype of priority) {
    const found = normalizedFiles.find((f) => f.previewType === ptype);
    if (found) {
      picked = found;
      break;
    }
  }
  if (!picked) return null;

  const streamUrl = `/api/family/shares/${encodeURIComponent(shareId)}/stream/${encodeURIComponent(picked.id)}`;
  if (picked.previewType === "pdf") {
    return { type: "pdf", fileId: picked.id, name: picked.name, ext: picked.ext, streamUrl };
  }
  if (picked.previewType === "video") {
    return { type: "video", fileId: picked.id, name: picked.name, ext: picked.ext, streamUrl };
  }
  if (picked.previewType === "audio") {
    return { type: "audio", fileId: picked.id, name: picked.name, ext: picked.ext };
  }

  const cacheKey = `${shareId}/${picked.id}:${picked.size}`;
  if (cardPreviewCache.has(cacheKey)) {
    return cardPreviewCache.get(cacheKey);
  }

  const uploadsRoot = path.resolve(PINGVIN_UPLOADS_DIR);
  const diskPath = path.resolve(uploadsRoot, shareId, picked.id);
  if (!diskPath.startsWith(uploadsRoot + path.sep) || !fs.existsSync(diskPath)) {
    return null;
  }

  try {
    if (picked.previewType === "xlsx") {
      if (picked.size > 25 * 1024 * 1024) return null;
      const wb = readPreviewWorkbook(diskPath, 6);
      if (!wb) return null;
      const sheetName = (wb.SheetNames && wb.SheetNames[0]) || "";
      const ws = sheetName ? wb.Sheets[sheetName] : null;
      const rawRows = ws ? XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: "" }) : [];
      const rows = rawRows
        .slice(0, 5)
        .map((r) => (Array.isArray(r) ? r.slice(0, 4).map((v) => String(v ?? "").slice(0, 28)) : []));
      const result = { type: "table", fileId: picked.id, name: picked.name, ext: picked.ext, sheetName, rows };
      setCardPreviewCache(cacheKey, result);
      return result;
    }

    if (picked.previewType === "csv") {
      const head = readHeadUtf8(diskPath, 8192);
      const delim = picked.ext === ".tsv" ? "\t" : ",";
      const parsed = parseCsvRows(head, delim, 5, 4);
      const rows = parsed.rows.map((r) => r.map((v) => String(v ?? "").slice(0, 28)));
      const result = { type: "table", fileId: picked.id, name: picked.name, ext: picked.ext, sheetName: "", rows };
      setCardPreviewCache(cacheKey, result);
      return result;
    }

    if (picked.previewType === "markdown") {
      const head = readHeadUtf8(diskPath, 8192);
      const snip = extractMarkdownSnippet(head, picked.name);
      const result = { type: "doc", fileId: picked.id, name: picked.name, ext: picked.ext, title: snip.title, lines: snip.lines };
      setCardPreviewCache(cacheKey, result);
      return result;
    }

    if (picked.previewType === "text") {
      let head = readHeadUtf8(diskPath, 8192);
      if (picked.ext === ".json" && picked.size <= 8192) {
        try {
          head = JSON.stringify(JSON.parse(head), null, 2);
        } catch {}
      }
      const lines = head
        .replace(/\r\n/g, "\n")
        .split("\n")
        .filter((l) => l.trim() !== "")
        .slice(0, 7)
        .map((l) => l.slice(0, 72));
      const result = { type: "code", fileId: picked.id, name: picked.name, ext: picked.ext, lines };
      setCardPreviewCache(cacheKey, result);
      return result;
    }

    if (picked.previewType === "docx") {
      if (picked.size > 25 * 1024 * 1024) return null;
      return {
        type: "doc",
        fileId: picked.id,
        name: picked.name,
        ext: picked.ext,
        title: picked.name,
        lines: [],
        _docxPath: diskPath,
        _cacheKey: cacheKey,
      };
    }
  } catch {
    return null;
  }
  return null;
}

async function hydrateDocxCardPreviews(items) {
  for (const item of items) {
    const cp = item && item.cardPreview;
    if (!cp || !cp._docxPath) continue;
    const diskPath = cp._docxPath;
    const cacheKey = cp._cacheKey;
    delete cp._docxPath;
    delete cp._cacheKey;
    if (cardPreviewCache.has(cacheKey)) {
      item.cardPreview = cardPreviewCache.get(cacheKey);
      continue;
    }
    try {
      const res = await mammoth.extractRawText({ path: diskPath });
      const rawLines = String(res.value || "")
        .replace(/\r\n/g, "\n")
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
      const title = (rawLines[0] || cp.name).slice(0, 60);
      const lines = rawLines.slice(1, 6).map((l) => l.slice(0, 90));
      const clean = { type: "doc", fileId: cp.fileId, name: cp.name, ext: cp.ext, title, lines };
      setCardPreviewCache(cacheKey, clean);
      item.cardPreview = clean;
    } catch {
      const fallback = { type: "doc", fileId: cp.fileId, name: cp.name, ext: cp.ext, title: cp.name, lines: [] };
      setCardPreviewCache(cacheKey, fallback);
      item.cardPreview = fallback;
    }
  }
  return items;
}

function enrichShare(share, files, creator, user, visRow, likesInfo, appUrl, includeSensitive) {
  const visibility = visRow && VALID_VISIBILITIES.has(visRow.visibility) ? visRow.visibility : "private";
  const hasPassword = Boolean(share.securityPassword);
  const isOwner = Boolean(user && share.creatorId === user.id);
  const expired = isShareExpired(share.expiration);

  const normalizedFiles = files.map((f) => {
    const ext = getExt(f.name);
    const previewType = getPreviewType(ext);
    const rel = sharePaths.normalizeShareRelPath(String(f.name || ""));
    return {
      id: f.id,
      name: f.name,
      // Relative path inside a folder share ("旅行/照片/a.jpg"); a flat file's path is its name.
      // null for legacy names that are not a safe relative path: clients then show them flat.
      path: rel.ok ? rel.path : null,
      size: Number(f.size || 0),
      ext,
      previewType,
      isImage: IMAGE_EXTS.has(ext),
      isZip: ext === ".zip",
      isApk: ext === ".apk",
    };
  });

  const totalSize = normalizedFiles.reduce((acc, f) => acc + f.size, 0);
  const category = detectCategory(normalizedFiles, visRow ? visRow.category : null);
  const canPreviewFiles = !hasPassword || includeSensitive;
  const pet = canPreviewFiles ? parsePetMetadata(share.id, normalizedFiles) : null;

  let previewFileId = null;
  let previewImages = [];
  let cardPreview = null;
  if (canPreviewFiles) {
    if (pet && pet.states.length > 0) {
      const idle = pet.states.find((s) => s.state === "idle") || pet.states[0];
      if (idle && idle.files[0]) previewFileId = idle.files[0].id;
    }
    const imgs = normalizedFiles.filter((f) => f.isImage);
    if (!previewFileId && imgs.length > 0) {
      previewFileId = imgs[0].id;
    }
    previewImages = imgs.slice(0, 8).map((f) => ({ id: f.id, name: f.name }));
    if (!previewFileId) {
      cardPreview = buildCardPreview(share.id, normalizedFiles);
    }
  }

  const createdAt = Number(share.createdAt || 0);
  const updatedAt = Math.max(createdAt, Number((visRow && visRow.updated_at) || 0));

  return {
    itemType: "share",
    id: share.id,
    name: share.name || share.id,
    description: share.description || "",
    createdAt,
    updatedAt,
    expiration: Number(share.expiration || 0),
    expired,
    uploadLocked: Boolean(share.uploadLocked),
    isZipReady: Boolean(share.isZipReady),
    views: Number(share.views || 0),
    hasPassword,
    maxViews: share.maxViews ? Number(share.maxViews) : null,
    visibility,
    category,
    pinned: Boolean(visRow && visRow.pinned),
    isOwner,
    creator: !user
      ? { id: "", displayName: CANONICAL_APP_NAME, email: "", avatarUrl: null, isMe: false }
      : creator
      ? {
          id: creator.id,
          displayName: formatDisplayName(creator),
          email: creator.email,
          avatarUrl: getUserAvatarUrl(creator.id),
          isMe: isOwner,
        }
      : { id: share.creatorId, displayName: "家庭成员", email: "", avatarUrl: null, isMe: isOwner },
    fileCount: normalizedFiles.length,
    totalSize,
    files: canPreviewFiles ? normalizedFiles : [],
    previewFileId,
    previewImages,
    cardPreview,
    pet,
    likesCount: likesInfo.counts.get(share.id) || 0,
    likedByMe: likesInfo.mine.has(share.id),
    shareUrl: `${appUrl}/s/${encodeURIComponent(share.id)}`,
    qrSvgUrl: `/api/family/shares/${encodeURIComponent(share.id)}/qr.svg`,
    qrPngUrl: `/api/family/shares/${encodeURIComponent(share.id)}/qr.png`,
  };
}

function loadSharesBundle(whereClause, params, user) {
  const cfg = getPingvinRuntimeConfig();
  const { shares, filesByShare, usersById } = withPingvinDb((db) => {
    const shares = db
      .prepare(
        `SELECT s.id, s.createdAt, s.name, s.description, s.creatorId, s.expiration,
                s.uploadLocked, s.isZipReady, s.views,
                sec.password AS securityPassword, sec.maxViews AS maxViews
         FROM Share s
         LEFT JOIN ShareSecurity sec ON sec.shareId = s.id
         ${whereClause}
         ORDER BY s.createdAt DESC`
      )
      .all(...params);
    const files = db.prepare("SELECT id, name, size, shareId FROM File ORDER BY name ASC").all();
    const users = db.prepare("SELECT id, username, email, isAdmin FROM User").all();
    const filesByShare = new Map();
    for (const f of files) {
      if (!filesByShare.has(f.shareId)) filesByShare.set(f.shareId, []);
      filesByShare.get(f.shareId).push(f);
    }
    const usersById = new Map();
    for (const u of users) usersById.set(u.id, u);
    return { shares, filesByShare, usersById };
  });

  const visMap = getAllVisibilitiesMap();
  const likesInfo = getLikesMap(user ? user.id : null);

  return shares.map((s) => {
    const rawVis = visMap.get(s.id);
    const effectiveVis = isVisibilityRowMatchingShare(rawVis, s) ? rawVis : null;
    return enrichShare(
      s,
      filesByShare.get(s.id) || [],
      usersById.get(s.creatorId),
      user,
      effectiveVis,
      likesInfo,
      cfg.appUrl,
      false
    );
  });
}

// === Hosted Web Artifacts (/a/<slug>/ managed by relay-artifact-host) ===
function normalizeArtifactAccess(value, fallback = "private") {
  const v = String(value || "").trim().toLowerCase();
  if (v === "auth") return "family";
  if (VALID_ARTIFACT_ACCESS.has(v)) return v;
  return fallback;
}

function parseArtifactOwnerList(raw) {
  return String(raw || "")
    .split(/[\s,;]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function isArtifactOwner(user, metaOwner) {
  if (!user) return false;
  const explicitOwners = parseArtifactOwnerList(metaOwner);
  if (explicitOwners.length > 0) {
    const userKeys = new Set(
      [user.email, user.username, user.id]
        .map((v) => String(v || "").trim().toLowerCase())
        .filter(Boolean)
    );
    return explicitOwners.some((o) => userKeys.has(o));
  }
  return user.isAdmin === true;
}

function getArtifactMetaPath(slug) {
  return path.join(ARTIFACTS_DIR, "sites", slug, "meta.json");
}

function readArtifactMeta(slug) {
  if (!ARTIFACT_SLUG_RE.test(String(slug || ""))) return null;
  const metaPath = getArtifactMetaPath(slug);
  try {
    const raw = fs.readFileSync(metaPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeArtifactMetaAtomic(slug, meta) {
  const dir = path.join(ARTIFACTS_DIR, "sites", slug);
  const metaPath = path.join(dir, "meta.json");
  const tmpPath = path.join(dir, `.meta.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmpPath, JSON.stringify(meta, null, 2), "utf8");
  fs.renameSync(tmpPath, metaPath);
}

function resolveArtifactCreator(metaOwner, users, currentUser, isOwner) {
  const explicitOwners = parseArtifactOwnerList(metaOwner);
  let matched = null;
  if (explicitOwners.length > 0) {
    matched = users.find((u) => {
      const keys = [u.email, u.username, u.id].map((v) => String(v || "").trim().toLowerCase());
      return explicitOwners.some((o) => keys.includes(o));
    });
  }
  if (!matched) {
    matched = users.find((u) => Boolean(u.isAdmin)) || (isOwner ? currentUser : null);
  }
  if (!matched) {
    return { id: "", displayName: "家庭成员", email: "", avatarUrl: null, isMe: isOwner };
  }
  return {
    id: matched.id,
    displayName: formatDisplayName(matched),
    email: matched.email || "",
    avatarUrl: getUserAvatarUrl(matched.id),
    isMe: Boolean(currentUser && matched.id === currentUser.id) || isOwner,
  };
}

function enrichArtifact(meta, users, user, visMap, likesInfo, appUrl) {
  const slug = String(meta.slug || "");
  const likeKey = `artifact:${slug}`;
  const visibility = normalizeArtifactAccess(meta.access, "private");
  const isOwner = isArtifactOwner(user, meta.owner);
  const visRow = visMap.get(likeKey);
  const createdMs = Date.parse(meta.createdAt || "") || Date.parse(meta.updatedAt || "") || 0;
  const updatedMs = Date.parse(meta.updatedAt || "") || createdMs;
  const openPath = `/a/${encodeURIComponent(slug)}/`;

  return {
    itemType: "artifact",
    id: likeKey,
    slug,
    artifactKind: String(meta.kind || "html"),
    name: meta.title || slug,
    description: meta.description || "",
    createdAt: createdMs,
    updatedAt: updatedMs,
    expiration: 0,
    expired: false,
    uploadLocked: true,
    isZipReady: false,
    views: 0,
    hasPassword: false,
    maxViews: null,
    visibility,
    access: visibility,
    owner: meta.owner || null,
    category: "web",
    pinned: Boolean(meta.pinned || (visRow && visRow.pinned)),
    isOwner,
    creator: resolveArtifactCreator(meta.owner, users, user, isOwner),
    fileCount: Number(meta.fileCount || 1),
    totalSize: Number(meta.totalBytes || 0),
    revision: Number(meta.revision || 1),
    entrypoint: meta.entrypoint || "index.html",
    files: [],
    previewFileId: null,
    previewImages: [],
    pet: null,
    likesCount: likesInfo.counts.get(likeKey) || 0,
    likedByMe: likesInfo.mine.has(likeKey),
    shareUrl: `${appUrl}${openPath}`,
    openPath,
    rawUrl: meta.kind === "markdown" ? `${appUrl}${openPath}raw` : null,
    qrSvgUrl: `/api/family/artifacts/${encodeURIComponent(slug)}/qr.svg`,
    qrPngUrl: `/api/family/artifacts/${encodeURIComponent(slug)}/qr.png`,
  };
}

function loadArtifactsBundle(user) {
  if (!ARTIFACT_HOST_ENABLED) return [];
  const sitesDir = path.join(ARTIFACTS_DIR, "sites");
  let entries;
  try {
    entries = fs.readdirSync(sitesDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const metas = [];
  for (const ent of entries) {
    if (!ent.isDirectory() || !ARTIFACT_SLUG_RE.test(ent.name)) continue;
    const meta = readArtifactMeta(ent.name);
    if (meta) {
      if (!meta.slug) meta.slug = ent.name;
      metas.push(meta);
    }
  }
  if (metas.length === 0) return [];

  const cfg = getPingvinRuntimeConfig();
  const users = withPingvinDb((db) => db.prepare("SELECT id, username, email, isAdmin FROM User").all());
  const visMap = getAllVisibilitiesMap();
  const likesInfo = getLikesMap(user ? user.id : null);

  return metas
    .map((m) => enrichArtifact(m, users, user, visMap, likesInfo, cfg.appUrl))
    .sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt));
}

function isSafeReturnTo(returnTo) {
  if (!returnTo || typeof returnTo !== "string") return false;
  return validateNotificationTarget(returnTo).ok;
}

function safeJsonForScript(value) {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function escapeHtmlText(str) {
  return String(str == null ? "" : str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderHtmlShell({ title, mode, shareId, authFlowId = null, mobileAuthCompleted = false }) {
  const bootJson = safeJsonForScript({
    mode: String(mode || "hub"),
    shareId: shareId ? String(shareId) : null,
    assetVer: ASSET_VER,
    authFlowId: authFlowId ? String(authFlowId) : null,
    mobileAuthCompleted: Boolean(mobileAuthCompleted),
    appName: CANONICAL_APP_NAME,
    brandIconUrl: BRAND_ICON_CONFIG.url,
    photosUrl: IMMICH_ENABLED ? PHOTOS_PUBLIC_URL : "",
    androidAppShareId: ANDROID_APP_SHARE_ID,
    features: {
      immich: IMMICH_ENABLED,
      artifacts: ARTIFACT_HOST_ENABLED,
    },
  });
  const safeTitle = escapeHtmlText(title || `${CANONICAL_APP_NAME} · 家庭共享广场`);
  const safeLang = escapeHtmlText(DEFAULT_LOCALE);
  const safeAppName = escapeHtmlText(CANONICAL_APP_NAME);
  const faviconHref = escapeHtmlText(BRAND_ICON_CONFIG.url || `/assets/family/icons/icon-192.png?v=${ASSET_VER}`);
  return `<!DOCTYPE html>
<html lang="${safeLang}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <meta name="theme-color" content="#faf8f4" />
  <meta name="mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-title" content="${safeAppName}" />
  <title>${safeTitle}</title>
  <link rel="manifest" href="/manifest.webmanifest?v=${ASSET_VER}" />
  <link rel="icon" type="image/png" href="${faviconHref}" />
  <link rel="apple-touch-icon" href="${faviconHref}" />
  <link rel="stylesheet" href="/assets/family/styles.css?v=${ASSET_VER}" />
</head>
<body>
  <div id="app">
    <div class="boot-loader">
      <div class="spinner"></div>
      <p>正在加载家庭共享空间…</p>
    </div>
  </div>
  <div id="lightbox-root"></div>
  <script>
    window.__FAMILY_HUB_BOOT__ = ${bootJson};
  </script>
  <script src="/assets/family/jsQR.js?v=${ASSET_VER}"></script>
  <script src="/assets/family/app.js?v=${ASSET_VER}"></script>
</body>
</html>`;
}

function renderMobileHandoffPage(code) {
  const deepLink = `${MOBILE_URL_SCHEME}://auth-callback?code=${encodeURIComponent(code)}`;
  const safeAppName = escapeHtmlText(CANONICAL_APP_NAME);
  const safeLang = escapeHtmlText(DEFAULT_LOCALE);
  return `<!DOCTYPE html>
<html lang="${safeLang}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>正在返回 ${safeAppName} App…</title>
  <style>
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; background: #faf8f4; color: #0f172a; min-height: 100vh; display: grid; place-items: center; padding: 24px; }
    .card { background: #fff; border: 1px solid rgba(15,23,42,0.08); border-radius: 22px; padding: 30px 24px; text-align: center; max-width: 380px; width: 100%; box-shadow: 0 12px 30px -10px rgba(15,23,42,0.12); }
    .btn { display: inline-block; margin-top: 16px; background: #ea580c; color: #fff; text-decoration: none; font-weight: 700; padding: 12px 22px; border-radius: 14px; }
  </style>
</head>
<body>
  <div class="card">
    <div style="font-size:38px;margin-bottom:8px">✅</div>
    <h2 style="margin:0 0 8px">登录成功</h2>
    <p style="margin:0;color:#475569;font-size:14px">正在自动返回 ${safeAppName} 手机 App…</p>
    <a class="btn" href="${deepLink}">点击返回 ${safeAppName}</a>
  </div>
  <script>
    setTimeout(function () { window.location.replace(${safeJsonForScript(deepLink)}); }, 120);
  </script>
</body>
</html>`;
}

const app = express();
app.disable("x-powered-by");
app.use(cookieParser());
app.use(express.json({ limit: "256kb" }));

const THUMB_CACHE_CONTROL = "private, max-age=86400, stale-while-revalidate=604800";
const REVOCABLE_THUMB_CACHE_CONTROL = "private, no-cache, must-revalidate";

function matchesCurrentAssetVersion(req, relPath) {
  const v = req && req.query && typeof req.query.v === "string" ? req.query.v.trim() : "";
  if (!v) return false;
  if (v === ASSET_VER) return true;
  if (relPath) {
    const normalized = String(relPath).replace(/^\/+/, "").toLowerCase();
    const fileHash = ASSET_FILE_HASHES.get(normalized);
    if (fileHash && v === fileHash) return true;
  }
  return false;
}

app.use(["/api/auth", "/api/family/auth", "/api/family/mobile"], (_req, res, next) => {
  res.set("Cache-Control", "no-store");
  res.set("Vary", "Cookie");
  next();
});

app.get("/manifest.webmanifest", (_req, res) => {
  res.set("Content-Type", "application/manifest+json; charset=utf-8");
  res.set("Cache-Control", "no-cache, no-store");
  try {
    const manifestObj = JSON.parse(MANIFEST_BODY);
    manifestObj.name = `${CANONICAL_APP_NAME} · 家庭广场`;
    manifestObj.short_name = CANONICAL_APP_NAME;
    manifestObj.description = APP_DESCRIPTION;
    manifestObj.lang = DEFAULT_LOCALE;
    res.send(JSON.stringify(manifestObj, null, 2));
  } catch {
    res.send(MANIFEST_BODY);
  }
});

app.get("/family-sw.js", (_req, res) => {
  res.set("Content-Type", "application/javascript; charset=utf-8");
  res.set("Cache-Control", "no-cache, no-store");
  res.send(FAMILY_SW_BODY);
});

app.get("/assets/family/jsQR.js", (req, res) => {
  res.set("Cache-Control", matchesCurrentAssetVersion(req) ? "public, max-age=31536000, immutable" : "no-cache");
  res.sendFile(require.resolve("jsqr/dist/jsQR.js"));
});

app.get("/assets/family/pdfjs/pdf.min.mjs", (req, res) => {
  res.set("Content-Type", "application/javascript; charset=utf-8");
  res.set("Cache-Control", matchesCurrentAssetVersion(req) ? "public, max-age=31536000, immutable" : "no-cache");
  res.sendFile(path.join(PDFJS_LEGACY_DIR, "pdf.min.mjs"));
});
app.get("/assets/family/pdfjs/pdf.worker.min.mjs", (req, res) => {
  res.set("Content-Type", "application/javascript; charset=utf-8");
  res.set("Cache-Control", matchesCurrentAssetVersion(req) ? "public, max-age=31536000, immutable" : "no-cache");
  res.sendFile(path.join(PDFJS_LEGACY_DIR, "pdf.worker.min.mjs"));
});

app.get("/assets/family/brand-icon", (req, res) => {
  const cf = BRAND_ICON_CONFIG.customFile;
  if (!cf) return res.status(404).end();
  const reqVer = req.query && typeof req.query.v === "string" ? req.query.v.trim() : "";
  res.set("Content-Type", cf.mime);
  res.set("X-Content-Type-Options", "nosniff");
  if (cf.isSvg) {
    res.set("Content-Security-Policy", "default-src 'none'; sandbox");
  }
  res.set("Cache-Control", reqVer === cf.hash ? "public, max-age=31536000, immutable" : "no-cache");
  return res.send(cf.buf);
});

app.use("/assets/family", (req, res, next) => {
  const relPath = String(req.path || "").toLowerCase();
  if (relPath === "/family-sw.js" || relPath === "/manifest.webmanifest") {
    res.set("Cache-Control", "no-cache, no-store");
  } else if (matchesCurrentAssetVersion(req, relPath)) {
    res.set("Cache-Control", "public, max-age=31536000, immutable");
  } else {
    res.set("Cache-Control", "no-cache");
  }
  next();
}, express.static(path.join(__dirname, "public"), { cacheControl: false }));

app.get("/api/family/health", (_req, res) => {
  res.json({ ok: true, service: "family-hub", version: "0.1.0" });
});

function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

function getOptionalScalarQuery(query, key) {
  if (!query || !Object.prototype.hasOwnProperty.call(query, key) || query[key] === undefined) {
    return { ok: true, present: false, value: "" };
  }
  const raw = query[key];
  if (typeof raw !== "string") {
    return { ok: false, present: true, value: "" };
  }
  return { ok: true, present: true, value: raw };
}

const AUTH_FLOW_ID_RE = /^[A-Za-z0-9_-]{16,80}$/;

function isHttpsRequest(req) {
  if (req && req.secure) return true;
  const xfp = String((req && req.headers && req.headers["x-forwarded-proto"]) || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  return xfp === "https";
}

function clearPingvinSessionCookies(req, res) {
  const secure = isHttpsRequest(req);
  res.clearCookie("access_token", { path: "/", sameSite: "lax", secure });
  res.clearCookie("refresh_token", { path: "/api/auth/token", httpOnly: true, sameSite: "strict", secure });
  res.clearCookie("refresh_token", { path: "/", httpOnly: true, sameSite: "lax", secure });
}

// Web OAuth Flow Start: binds an opaque tab-scoped flow nonce (never a target URL) to the initiating login flow
app.get("/api/family/auth/start", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.clearCookie("family_return_to", { path: "/" });
  res.clearCookie("family_return_attempt", { path: "/" });
  clearPingvinSessionCookies(req, res);
  const cfg = getPingvinRuntimeConfig();
  const modeParam = getOptionalScalarQuery(req.query, "mode");
  const providerParam = getOptionalScalarQuery(req.query, "provider");
  const flowParam = getOptionalScalarQuery(req.query, "flow");
  if (!modeParam.ok || !providerParam.ok || !flowParam.ok) {
    return res.status(400).send("Invalid auth start parameters");
  }
  const flow = flowParam.present ? flowParam.value.trim() : "";
  if (flow) {
    if (!AUTH_FLOW_ID_RE.test(flow)) {
      return res.status(400).send("Invalid auth flow token");
    }
    res.cookie("family_auth_flow", flow, {
      path: "/",
      httpOnly: true,
      secure: isHttpsRequest(req),
      sameSite: "lax",
      maxAge: 5 * 60 * 1000,
    });
  } else {
    res.clearCookie("family_auth_flow", { path: "/" });
  }
  if (modeParam.present && modeParam.value === "local") {
    return res.redirect(302, "/auth/signIn");
  }
  const provider = providerParam.present && providerParam.value ? providerParam.value : (cfg.oauthProviders[0] || "microsoft");
  if (!cfg.oauthProviders.includes(provider)) {
    return res.status(400).send("Unsupported OAuth provider");
  }
  return res.redirect(302, `/api/oauth/auth/${encodeURIComponent(provider)}`);
});

// Mobile OAuth Handoff (Chrome Custom Tabs -> Android App WebView)
app.get("/api/family/mobile/auth-start", (req, res) => {
  res.set("Cache-Control", "no-store");
  const cfg = getPingvinRuntimeConfig();
  const providerParam = getOptionalScalarQuery(req.query, "provider");
  if (!providerParam.ok) {
    return res.status(400).send("Unsupported OAuth provider");
  }
  const provider = providerParam.present && providerParam.value ? providerParam.value : (cfg.oauthProviders[0] || "microsoft");
  if (!cfg.oauthProviders.includes(provider)) {
    return res.status(400).send("Unsupported OAuth provider");
  }
  // Clear any stale Chrome Custom Tab Pingvin session cookie (e.g. from downloading APK in Chrome)
  // so Pingvin treats OAuth callback as sign-in rather than account-linking ("already_linked").
  clearPingvinSessionCookies(req, res);
  res.cookie("family_mobile_auth", "1", {
    path: "/",
    httpOnly: true,
    secure: isHttpsRequest(req),
    sameSite: "lax",
    maxAge: 5 * 60 * 1000,
  });
  return res.redirect(302, `/api/oauth/auth/${encodeURIComponent(provider)}`);
});

app.get("/api/family/mobile/exchange", (req, res) => {
  res.set("Cache-Control", "no-store");
  const codeParam = getOptionalScalarQuery(req.query, "code");
  if (!codeParam.ok) {
    return res.status(400).send("Invalid handoff code");
  }
  const code = codeParam.value.trim();
  if (!code || code.length < 32) {
    return res.status(400).send("Invalid handoff code");
  }
  hubDb.prepare("DELETE FROM mobile_auth_codes WHERE expires_at < ?").run(Date.now());
  const row = hubDb.prepare("SELECT code, user_id, expires_at FROM mobile_auth_codes WHERE code = ?").get(code);
  if (!row) {
    return res.status(401).send("Login code expired or already used");
  }
  // Single-use: burn immediately
  hubDb.prepare("DELETE FROM mobile_auth_codes WHERE code = ?").run(code);
  if (Number(row.expires_at) < Date.now()) {
    return res.status(401).send("Login code expired");
  }

  const cfg = getPingvinRuntimeConfig();
  const user = withPingvinDb((db) =>
    db.prepare("SELECT id, username, email, isAdmin, typeof(isAdmin) AS isAdminType FROM User WHERE id = ?").get(row.user_id)
  );
  if (!user || !cfg.jwtSecret) {
    return res.status(401).send("User not found");
  }

  const accessToken = jwt.sign(
    {
      sub: user.id,
      email: user.email,
      isAdmin: isCanonicalSqliteAdmin(user.isAdmin, user.isAdminType),
      mobileApp: true,
    },
    cfg.jwtSecret,
    { expiresIn: "30d" }
  );

  res.cookie("access_token", accessToken, {
    path: "/",
    sameSite: "lax",
    secure: true,
    maxAge: 1000 * 60 * 60 * 24 * 30,
  });

  // Never redirect from origin-wide cookies; clear any legacy return cookies and mark mobile login completion for the WebView
  if (req.cookies && (req.cookies.family_return_to || req.cookies.family_return_attempt)) {
    res.clearCookie("family_return_to", { path: "/" });
    res.clearCookie("family_return_attempt", { path: "/" });
  }
  res.cookie("family_mobile_login_done", String(user.id), {
    path: "/",
    httpOnly: true,
    secure: isHttpsRequest(req),
    sameSite: "lax",
    maxAge: 60 * 1000,
  });
  return res.redirect(302, "/");
});

// Caddy forward_auth endpoint for /api/shares* (fail-closed)
app.all("/_auth/api", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.set("Vary", "Cookie");
  const rawUri = String(req.headers["x-forwarded-uri"] || "");
  const rawMethod = String(req.headers["x-forwarded-method"] || "GET").toUpperCase();
  const method = rawMethod === "HEAD" ? "GET" : rawMethod;
  const rawPathOnly = rawUri.split("?")[0];

  let decodedPath;
  try {
    decodedPath = decodeURIComponent(rawPathOnly);
  } catch {
    return res.status(400).json({ statusCode: 400, error: "bad_request", message: "Invalid URI encoding" });
  }

  // Collapse repeated slashes and strip trailing slashes
  const collapsed = decodedPath.replace(/\/{2,}/g, "/").replace(/\/+$/, "") || "/";
  const segments = collapsed.split("/").filter(Boolean);

  if (segments.some((s) => s === "." || s === ".." || s.includes("\0") || s.includes("\\"))) {
    return res.status(403).json({ statusCode: 403, error: "forbidden", message: "Forbidden path" });
  }

  const lower = segments.map((s) => s.toLowerCase());
  if (lower[0] !== "api" || lower[1] !== "shares") {
    return res.status(403).json({ statusCode: 403, error: "forbidden", message: "Forbidden path" });
  }

  // 1. Authenticated list & helper endpoints
  if (method === "GET" && lower.length === 2) {
    // GET /api/shares (my shares, Pingvin JwtGuard)
    const user = getAuthUser(req);
    if (!user) {
      return res.status(401).json({ statusCode: 401, error: "auth_required", message: "Authentication required" });
    }
    res.set("X-Family-User", user.id);
    return res.status(200).end();
  }

  if (method === "GET" && lower.length === 3 && lower[2] === "all") {
    // GET /api/shares/all (admin only)
    const user = getAuthUser(req);
    if (!user) {
      return res.status(401).json({ statusCode: 401, error: "auth_required", message: "Authentication required" });
    }
    if (!user.isAdmin) {
      return res.status(403).json({ statusCode: 403, error: "admin_required", message: "Administrator required" });
    }
    res.set("X-Family-User", user.id);
    return res.status(200).end();
  }

  if (method === "GET" && lower.length === 4 && lower[2] === "isshareidavailable") {
    // GET /api/shares/isShareIdAvailable/:id
    const user = getAuthUser(req);
    if (!user) {
      return res.status(401).json({ statusCode: 401, error: "auth_required", message: "Authentication required" });
    }
    res.set("X-Family-User", user.id);
    return res.status(200).end();
  }

  // 2. Share read / download / token routes -> enforce Family Hub visibility
  let shareId = null;
  if (method === "GET" && lower.length === 3 && lower[2] !== "all") {
    shareId = segments[2];
  } else if (method === "GET" && lower.length === 4 && (lower[3] === "metadata" || lower[3] === "from-owner")) {
    shareId = segments[2];
  } else if (method === "POST" && lower.length === 4 && lower[3] === "token") {
    shareId = segments[2];
  } else if (method === "GET" && lower.length === 5 && lower[3] === "files") {
    shareId = segments[2];
  }

  if (shareId !== null) {
    const user = getAuthUser(req);
    if (lower.length === 4 && lower[3] === "from-owner" && !user) {
      return res.status(401).json({ statusCode: 401, error: "auth_required", message: "Authentication required" });
    }
    const access = checkShareAccess(shareId, user);
    if (access.status === 401) {
      return res.status(401).json({ statusCode: 401, error: access.error, message: access.message });
    }
    if (access.status === 403) {
      return res.status(403).json({ statusCode: 403, error: access.error, message: access.message });
    }
    if (access.status === 410) {
      return res.status(410).json({ statusCode: 410, error: access.error, message: access.message });
    }
    if (user) {
      res.set("X-Family-User", user.id);
    }
    res.set("X-Family-Visibility", access.visibility || "private");
    return res.status(200).end();
  }

  // 3. Explicit whitelist of Pingvin owner-authenticated write operations
  const isWhitelistedWrite =
    (method === "POST" && lower.length === 2) || // POST /api/shares (create)
    (method === "POST" && lower.length === 4 && lower[3] === "files") || // POST /api/shares/:id/files (upload)
    (method === "POST" && lower.length === 4 && lower[3] === "complete") || // POST /api/shares/:id/complete
    (method === "DELETE" && lower.length === 4 && lower[3] === "complete") || // DELETE /api/shares/:id/complete
    (method === "DELETE" && lower.length === 3 && lower[2] !== "all") || // DELETE /api/shares/:id
    (method === "DELETE" && lower.length === 5 && lower[3] === "files"); // DELETE /api/shares/:id/files/:fileId

  if (isWhitelistedWrite) {
    const user = getAuthUser(req);
    if (!user) {
      return res.status(401).json({ statusCode: 401, error: "auth_required", message: "Authentication required" });
    }
    if (method === "POST" && lower.length === 4 && lower[3] === "files") {
      // Folder uploads send a relative path as the file name; Pingvin stores it verbatim and uses it as
      // the ZIP entry name, so reject traversal / absolute / malformed paths before they reach Pingvin.
      const nameCheck = sharePaths.validateShareUploadUri(rawUri);
      if (!nameCheck.ok) {
        return res.status(400).json({
          statusCode: 400,
          error: "invalid_file_path",
          reason: nameCheck.error,
          message: "文件名或文件夹路径不合法",
        });
      }
    }
    if (method === "DELETE" && lower.length === 3 && lower[2] !== "all") {
      let attemptId = String(req.headers["x-upload-attempt-id"] || "").trim();
      const reclaimAttemptId = String(req.headers["x-reclaim-attempt-id"] || "").trim();
      const reclaimCreatedAt = String(req.headers["x-reclaim-created-at"] || "").trim();
      const reclaimMode = String(req.headers["x-reclaim-mode"] || "").trim();
      if (!attemptId && rawUri.includes("?")) {
        try {
          attemptId = String(new URLSearchParams(rawUri.split("?").slice(1).join("?")).get("uploadAttemptId") || "").trim();
        } catch {}
      }
      if (attemptId || reclaimAttemptId || reclaimCreatedAt || reclaimMode) {
        // P0-03: Manual deletion (DELETE /api/shares/:id) and automatic draft reclamation MUST be separated.
        // Auto-reclaim MUST execute via POST /api/family/shares/:id/reclaim so record identity & uncommitted checks
        // run atomically on the deleting side with zero forward_auth -> upstream TOCTOU window.
        return res.status(400).json({
          statusCode: 400,
          error: "use_reclaim_endpoint",
          message: "自动回收必须通过专用的 POST /api/family/shares/:id/reclaim 接口执行",
        });
      }
    }
    invalidateShareAndArtifactCaches();
    res.set("X-Family-User", user.id);
    return res.status(200).end();
  }

  // 4. Fail-closed default: deny unknown /api/shares* paths & methods
  return res.status(403).json({ statusCode: 403, error: "forbidden", message: "Forbidden share API path" });
});

// === Layer 3: Lightweight Per-UserId In-Flight Dedup & Ultra-Short Read Cache (Zero Redis / Zero External Deps) ===
const HUB_READ_CACHE_TTL_MS = (() => {
  const raw = process.env.HUB_READ_CACHE_TTL_MS;
  if (raw === undefined || raw === "") return 8000;
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0) return 8000;
  return Math.min(10000, n);
})();
const HUB_READ_CACHE_MAX_ENTRIES = Math.max(
  16,
  Math.min(5000, parseInt(process.env.HUB_READ_CACHE_MAX_ENTRIES || "500", 10) || 500)
);

function createServerReadCache(opts) {
  const options = opts || {};
  const nowFn = typeof options.now === "function" ? options.now : () => Date.now();
  const maxEntries = Math.max(
    1,
    Number.isInteger(options.maxEntries) ? options.maxEntries : HUB_READ_CACHE_MAX_ENTRIES
  );
  const maxKeySeqEntries = Math.max(
    4,
    Number.isInteger(options.maxKeySeqEntries) ? options.maxKeySeqEntries : Math.max(256, maxEntries * 2)
  );
  const entries = new Map(); // key -> { status, payload, expiresAt, scope, userId, pubSeq }
  const inFlight = new Map(); // key -> flight
  const activeKeyCounts = new Map(); // key -> active publisher count (includes bypass!)
  const scopeEpochs = new Map(); // scope -> int
  const userScopeEpochs = new Map(); // `${userId}::${scope}` -> int
  const latestKeySeq = new Map(); // key -> int
  const MAX_USER_SCOPE_EPOCHS = 2000;
  const MAX_INVALIDATION_RETRIES = 4;
  let globalEpochSeq = 0;
  let userScopeEpochFloor = 0;
  let globalFlightSeq = 0;
  let keySeqFloor = 0;

  function getEpoch(scope, userId) {
    const g = scopeEpochs.get(scope) || 0;
    const u = userScopeEpochs.get(`${userId}::${scope}`) || 0;
    return Math.max(g, u, userScopeEpochFloor);
  }

  function evictOverflow() {
    while (entries.size > maxEntries) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      entries.delete(oldestKey);
    }
  }

  function pruneKeySeqMap() {
    if (latestKeySeq.size <= maxKeySeqEntries) return;
    for (const [k, seq] of latestKeySeq) {
      if (!entries.has(k) && !inFlight.has(k) && !(activeKeyCounts.get(k) > 0)) {
        keySeqFloor = Math.max(keySeqFloor, seq || 0);
        latestKeySeq.delete(k);
      }
      if (latestKeySeq.size <= Math.floor(maxKeySeqEntries / 2)) break;
    }
  }

  function invalidate({ scopes = [], userId = "", allUsers = false } = {}) {
    const uid = String(userId || "").trim();
    for (const scope of scopes) {
      if (!scope) continue;
      globalEpochSeq += 1;
      if (allUsers || !uid) {
        scopeEpochs.set(scope, globalEpochSeq);
        for (const [k, v] of entries) {
          if (v.scope === scope) entries.delete(k);
        }
        for (const [k, f] of inFlight) {
          if (f.scope === scope) {
            f.invalidated = true;
            inFlight.delete(k);
          }
        }
      } else {
        if (userScopeEpochs.size >= MAX_USER_SCOPE_EPOCHS) {
          globalEpochSeq += 1;
          userScopeEpochFloor = globalEpochSeq;
          userScopeEpochs.clear();
          entries.clear();
          for (const [k, f] of inFlight) {
            f.invalidated = true;
            inFlight.delete(k);
          }
        }
        const uk = `${uid}::${scope}`;
        userScopeEpochs.set(uk, globalEpochSeq);
        for (const [k, v] of entries) {
          if (v.scope === scope && v.userId === uid) entries.delete(k);
        }
        for (const [k, f] of inFlight) {
          if (f.scope === scope && f.userId === uid) {
            f.invalidated = true;
            inFlight.delete(k);
          }
        }
      }
    }
    pruneKeySeqMap();
  }

  async function execute({
    scope,
    userId,
    subKey = "default",
    getRevision = null,
    resolveAttempt = null,
    bypassCache = false,
    ttlMs = HUB_READ_CACHE_TTL_MS,
    req,
    res,
    producer,
  }) {
    const uid = String(userId || "").trim();
    if (!uid) {
      const ac = new AbortController();
      const attempt = typeof resolveAttempt === "function" ? resolveAttempt() : null;
      if (attempt && attempt.shortCircuit) {
        return {
          status: attempt.shortCircuit.status || 200,
          payload: structuredClone(attempt.shortCircuit.payload),
          cacheStatus: "SHORT_CIRCUIT",
        };
      }
      const rev = attempt ? attempt.rev : (typeof getRevision === "function" ? getRevision() : null);
      const raw = await producer(ac.signal, rev, attempt ? attempt.state : undefined);
      return {
        status: raw.status || 200,
        payload: structuredClone(raw.payload),
        cacheStatus: "BYPASS",
      };
    }

    const effectiveTtl = Math.max(0, Math.min(10000, Number.isFinite(ttlMs) ? ttlMs : HUB_READ_CACHE_TTL_MS));

    for (let attemptIdx = 0; attemptIdx < MAX_INVALIDATION_RETRIES; attemptIdx++) {
      if ((req && req.aborted) || (res && res.writableEnded)) {
        return { status: 499, payload: null, cacheStatus: "ABORTED" };
      }

      const attempt = typeof resolveAttempt === "function" ? resolveAttempt() : null;
      if (attempt && attempt.shortCircuit) {
        return {
          status: attempt.shortCircuit.status || 200,
          payload: structuredClone(attempt.shortCircuit.payload),
          cacheStatus: "SHORT_CIRCUIT",
        };
      }

      const startRev = attempt ? attempt.rev : (typeof getRevision === "function" ? getRevision() : null);
      const resolvedSubKey = attempt
        ? String(attempt.subKey || "default")
        : typeof subKey === "function"
        ? subKey(startRev)
        : startRev !== null
        ? `${subKey}:rev=${startRev}`
        : subKey;
      const attemptState = attempt ? attempt.state : undefined;
      const key = `${uid}::${scope}::${resolvedSubKey}`;
      const now = nowFn();

      if (!bypassCache && effectiveTtl > 0) {
        const cached = entries.get(key);
        if (cached) {
          if (cached.expiresAt > now) {
            // Refresh LRU order
            entries.delete(key);
            entries.set(key, cached);
            return {
              status: cached.status,
              payload: structuredClone(cached.payload),
              cacheStatus: "HIT",
              epoch: getEpoch(scope, uid),
            };
          }
          entries.delete(key);
        }
      }

      const existingFlight = !bypassCache ? inFlight.get(key) : null;
      if (existingFlight) {
        if (
          existingFlight.settled ||
          existingFlight.aborted ||
          existingFlight.invalidated ||
          existingFlight.abortController.signal.aborted
        ) {
          if (inFlight.get(key) === existingFlight) inFlight.delete(key);
        } else {
          existingFlight.waiters += 1;
          let released = false;
          const onClose = () => {
            if (released) return;
            released = true;
            existingFlight.waiters -= 1;
            if (existingFlight.waiters <= 0 && !existingFlight.settled) {
              existingFlight.aborted = true;
              if (inFlight.get(key) === existingFlight) inFlight.delete(key);
              existingFlight.abortController.abort(new Error("client_aborted"));
            }
          };
          if (req) req.on("aborted", onClose);
          if (res) res.on("close", onClose);
          let result;
          try {
            result = await existingFlight.promise;
          } finally {
            if (req) req.off("aborted", onClose);
            if (res) res.off("close", onClose);
            if (!released) {
              released = true;
              existingFlight.waiters -= 1;
            }
          }
          if (result && result.invalidated) {
            continue;
          }
          return {
            status: (result && result.status) || 200,
            payload: structuredClone(result ? result.payload : null),
            cacheStatus: "COALESCED",
            epoch: existingFlight.startEpoch,
          };
        }
      }

      const startEpoch = getEpoch(scope, uid);
      const flightSeq = ++globalFlightSeq;
      activeKeyCounts.set(key, (activeKeyCounts.get(key) || 0) + 1);
      latestKeySeq.set(key, Math.max(latestKeySeq.get(key) || 0, flightSeq));
      pruneKeySeqMap();

      const ac = new AbortController();
      const flight = {
        scope,
        userId: uid,
        startEpoch,
        startRev,
        flightSeq,
        waiters: 1,
        settled: false,
        aborted: false,
        invalidated: false,
        abortController: ac,
        promise: null,
      };

      flight.promise = Promise.resolve()
        .then(() => producer(ac.signal, startRev, attemptState))
        .then((result) => {
          const epochChanged = getEpoch(scope, uid) !== startEpoch;
          let revChanged = false;
          if (typeof resolveAttempt === "function") {
            const endAttempt = resolveAttempt();
            revChanged = Boolean(
              !endAttempt ||
                endAttempt.shortCircuit ||
                endAttempt.rev !== startRev ||
                String(endAttempt.subKey || "default") !== resolvedSubKey
            );
          } else if (typeof getRevision === "function") {
            revChanged = getRevision() !== startRev;
          }
          if (flight.invalidated || epochChanged || revChanged) {
            flight.invalidated = true;
            return { invalidated: true };
          }
          const status = result && typeof result.status === "number" ? result.status : 200;
          const payload = result ? result.payload : null;
          const existingCached = entries.get(key);
          const latestSeq = Math.max(latestKeySeq.get(key) || 0, keySeqFloor);
          const isNewestForKey =
            !flight.aborted &&
            flightSeq >= latestSeq &&
            (!existingCached || flightSeq > existingCached.pubSeq);
          const publishNow = nowFn();
          const rawExpiry = publishNow + effectiveTtl;
          const maxExpiresAt =
            result && typeof result.maxExpiresAt === "number" && result.maxExpiresAt > 0
              ? result.maxExpiresAt
              : 0;
          const boundedExpiry = maxExpiresAt > 0 ? Math.min(rawExpiry, maxExpiresAt) : rawExpiry;
          const cacheable = Boolean(
            effectiveTtl > 0 &&
              boundedExpiry > publishNow &&
              result &&
              result.cacheable !== false &&
              status >= 200 &&
              status < 300 &&
              isNewestForKey
          );
          const clonedPayload = structuredClone(payload);
          if (cacheable) {
            entries.delete(key);
            entries.set(key, {
              status,
              payload: clonedPayload,
              expiresAt: boundedExpiry,
              scope,
              userId: uid,
              pubSeq: flightSeq,
            });
            evictOverflow();
          }
          return { invalidated: false, status, payload: clonedPayload };
        })
        .finally(() => {
          flight.settled = true;
          if (inFlight.get(key) === flight) {
            inFlight.delete(key);
          }
          const rem = (activeKeyCounts.get(key) || 0) - 1;
          if (rem <= 0) activeKeyCounts.delete(key);
          else activeKeyCounts.set(key, rem);
          pruneKeySeqMap();
        });

      if (!bypassCache) {
        inFlight.set(key, flight);
      }

      let released = false;
      const onClose = () => {
        if (released) return;
        released = true;
        flight.waiters -= 1;
        if (flight.waiters <= 0 && !flight.settled) {
          flight.aborted = true;
          if (inFlight.get(key) === flight) inFlight.delete(key);
          flight.abortController.abort(new Error("client_aborted"));
        }
      };
      if (req) req.on("aborted", onClose);
      if (res) res.on("close", onClose);

      let result;
      try {
        result = await flight.promise;
      } finally {
        if (req) req.off("aborted", onClose);
        if (res) res.off("close", onClose);
        if (!released) {
          released = true;
          flight.waiters -= 1;
        }
      }
      if (result && result.invalidated) {
        continue;
      }
      return {
        status: (result && result.status) || 200,
        payload: structuredClone(result ? result.payload : null),
        cacheStatus: bypassCache ? "BYPASS" : "MISS",
        epoch: startEpoch,
      };
    }

    return {
      status: 503,
      payload: { statusCode: 503, error: "concurrent_update_retry", message: "数据正在更新，请稍后重试" },
      cacheStatus: "INVALIDATED",
    };
  }

  return { execute, invalidate, getEpoch };
}

const hubReadCache = createServerReadCache();

let storeRevisionEpoch = 0;
let albumsRevisionEpoch = 0;
const MEDIA_REV_INCARNATION = `${Date.now().toString(36)}-${crypto.randomBytes(6).toString("hex")}`;
let mediaRevisionSeq = 0;
let mediaRevisionFloor = 0;
const userMediaRevisions = new Map();
const MAX_USER_MEDIA_REVS = 2000;
let immichBindingGenSeq = 0;
let immichBindingGenFloor = 0;
const userImmichBindingGens = new Map();
const MAX_USER_BINDING_GENS = 2000;

function bumpUserImmichBindingGen(userId) {
  immichBindingGenSeq += 1;
  const uid = String(userId || "").trim();
  if (!uid) {
    immichBindingGenFloor = immichBindingGenSeq;
    userImmichBindingGens.clear();
    return immichBindingGenSeq;
  }
  if (userImmichBindingGens.size >= MAX_USER_BINDING_GENS) {
    immichBindingGenSeq += 1;
    immichBindingGenFloor = immichBindingGenSeq;
    userImmichBindingGens.clear();
  }
  userImmichBindingGens.set(uid, immichBindingGenSeq);
  return immichBindingGenSeq;
}

function getUserImmichBindingGen(userId) {
  const uid = String(userId || "").trim();
  if (!uid) return immichBindingGenFloor;
  return Math.max(userImmichBindingGens.get(uid) || 0, immichBindingGenFloor);
}

function captureImmichBindingSnapshot(user, row) {
  const uid = user && user.id ? String(user.id).trim() : "";
  const r = row || (uid ? getUserImmichKeyRow(user) : null);
  if (!uid || !r || !r.api_key) return null;
  return {
    userId: uid,
    immichUserId: String(r.immich_user_id || "").trim(),
    keyHash: hashApiKeyForCache(r.api_key),
    updatedAt: String(r.updated_at || ""),
    bindingGen: getUserImmichBindingGen(uid),
    mediaRev: getUserMediaRev(user),
  };
}

function verifyImmichBindingSnapshot(user, snap) {
  if (!snap || !user || !user.id) {
    return { ok: false, status: 412, error: "immich_not_configured", message: "当前账号未配置云相册" };
  }
  const uid = String(user.id).trim();
  if (!uid || uid !== snap.userId) {
    return { ok: false, status: 409, error: "immich_binding_changed", message: "云相册绑定已变更，请重试" };
  }
  const liveRow = getUserImmichKeyRow(user);
  if (!liveRow || !liveRow.api_key) {
    return { ok: false, status: 412, error: "immich_not_configured", message: "当前账号未配置云相册" };
  }
  if (
    getUserImmichBindingGen(uid) !== snap.bindingGen ||
    String(liveRow.immich_user_id || "").trim() !== snap.immichUserId ||
    hashApiKeyForCache(liveRow.api_key) !== snap.keyHash ||
    String(liveRow.updated_at || "") !== snap.updatedAt
  ) {
    return { ok: false, status: 409, error: "immich_binding_changed", message: "云相册绑定已变更，请重试" };
  }
  return { ok: true };
}

function bumpUserMediaRevision(userId) {
  mediaRevisionSeq += 1;
  const uid = String(userId || "").trim();
  if (!uid) {
    mediaRevisionFloor = mediaRevisionSeq;
    userMediaRevisions.clear();
    return;
  }
  if (userMediaRevisions.size >= MAX_USER_MEDIA_REVS) {
    mediaRevisionSeq += 1;
    mediaRevisionFloor = mediaRevisionSeq;
    userMediaRevisions.clear();
  }
  userMediaRevisions.set(uid, mediaRevisionSeq);
}

// 删除不轮转 mediaRev（缩略图缓存按资产精准清除），但整理分组版本必须随每次删除失效，防止旧版本被重放。
let deleteRevisionSeq = 0;
let deleteRevisionFloor = 0;
const userDeleteRevisions = new Map();

function bumpUserDeleteRevision(userId) {
  deleteRevisionSeq += 1;
  const uid = String(userId || "").trim();
  if (!uid) {
    deleteRevisionFloor = deleteRevisionSeq;
    userDeleteRevisions.clear();
    return;
  }
  if (userDeleteRevisions.size >= MAX_USER_MEDIA_REVS) {
    deleteRevisionSeq += 1;
    deleteRevisionFloor = deleteRevisionSeq;
    userDeleteRevisions.clear();
  }
  userDeleteRevisions.set(uid, deleteRevisionSeq);
}

function getUserReviewRev(user) {
  const mediaRev = getUserMediaRev(user);
  if (!mediaRev) return "";
  const uid = String(user.id).trim();
  return `${mediaRev}:d${Math.max(userDeleteRevisions.get(uid) || 0, deleteRevisionFloor)}`;
}

function getUserMediaRev(user) {
  if (!user || !user.id) return "";
  const uid = String(user.id).trim();
  const revNum = Math.max(userMediaRevisions.get(uid) || 0, mediaRevisionFloor);
  let bindSig = "none";
  try {
    const row = getUserImmichKeyRow(user);
    if (row && row.api_key) {
      bindSig = crypto
        .createHash("sha256")
        .update(`${String(row.immich_user_id || "")}:${String(row.api_key)}:${String(row.updated_at || "")}`)
        .digest("hex")
        .slice(0, 10);
    }
  } catch {}
  return `${bindSig}:${MEDIA_REV_INCARNATION}-${revNum}`;
}

function getAlbumsAuthRev() {
  return String(albumsRevisionEpoch);
}

function computeAuthoritativeStoreState(now = Date.now()) {
  const hash = crypto.createHash("sha256");
  hash.update(String(storeRevisionEpoch));
  hash.update("\n");
  let nextExpiryAt = 0;
  try {
    const pingvinState = withPingvinDb((db) => {
      const rawShareRows = db
        .prepare(
          `SELECT s.id, s.createdAt, s.name, s.description, s.creatorId, s.expiration,
                  s.uploadLocked, s.isZipReady, s.views,
                  CASE WHEN sec.password IS NOT NULL THEN 1 ELSE 0 END AS hasPwd,
                  sec.maxViews AS maxViews
           FROM Share s
           LEFT JOIN ShareSecurity sec ON sec.shareId = s.id
           ORDER BY s.id ASC`
        )
        .all();
      const shareRows = rawShareRows.map((r) => {
        const exp = Number(r.expiration || 0);
        const expired = isShareExpired(exp, now) ? 1 : 0;
        if (!expired && exp > now && (nextExpiryAt === 0 || exp < nextExpiryAt)) {
          nextExpiryAt = exp;
        }
        return { ...r, expired };
      });
      const fileRows = db.prepare("SELECT id, name, size, shareId FROM File ORDER BY id ASC").all();
      return JSON.stringify({ shareRows, fileRows });
    });
    hash.update(pingvinState);
  } catch {
    hash.update("pingvin_err");
  }
  hash.update("\n");
  try {
    const visRows = hubDb
      .prepare(
        "SELECT share_id, visibility, category, pinned, updated_at, share_created_at, share_creator_id FROM share_visibility ORDER BY share_id ASC"
      )
      .all();
    const likeRows = hubDb.prepare("SELECT share_id, user_id FROM share_likes ORDER BY share_id ASC, user_id ASC").all();
    hash.update(JSON.stringify({ visRows, likeRows }));
  } catch {
    hash.update("hub_err");
  }
  hash.update("\n");
  try {
    const sitesDir = path.join(ARTIFACTS_DIR, "sites");
    const entries = fs.readdirSync(sitesDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (!ent.isDirectory() || !ARTIFACT_SLUG_RE.test(ent.name)) continue;
      const metaPath = getArtifactMetaPath(ent.name);
      try {
        hash.update(ent.name);
        hash.update(":");
        hash.update(fs.readFileSync(metaPath, "utf8"));
        hash.update("\n");
      } catch {}
    }
  } catch {}
  return { rev: hash.digest("hex").slice(0, 20), nextExpiryAt };
}

function computeAuthoritativeStoreRevision(now = Date.now()) {
  return computeAuthoritativeStoreState(now).rev;
}

function resolveLiveImmichBindingAttempt(user, subKeySuffix, unboundPayload, extraRevFn) {
  const row = getUserImmichKeyRow(user);
  if (!row || !row.api_key) {
    return { shortCircuit: { status: 200, payload: unboundPayload } };
  }
  const immichUid = String(row.immich_user_id || "").trim();
  const keyHash = hashApiKeyForCache(row.api_key).slice(0, 12);
  const mediaRev = getUserMediaRev(user);
  const extraRev = typeof extraRevFn === "function" ? String(extraRevFn()) : "";
  const rev = `${immichUid}:${keyHash}:${String(row.updated_at || "")}:${mediaRev}:${extraRev}`;
  const subKey = `u=${immichUid}&k=${keyHash}&m=${mediaRev}${subKeySuffix ? `&${subKeySuffix}` : ""}${extraRev ? `&r=${extraRev}` : ""}`;
  return { rev, subKey, state: { row, expectedOwner: immichUid, mediaRev } };
}

function invalidateShareAndArtifactCaches(userId) {
  storeRevisionEpoch += 1;
  hubReadCache.invalidate({ scopes: ["store"], allUsers: true });
  if (userId) {
    hubReadCache.invalidate({ scopes: ["mine"], userId: String(userId) });
  } else {
    hubReadCache.invalidate({ scopes: ["mine"], allUsers: true });
  }
}

function invalidateUserPhotosReadCache(userId, opts) {
  const uid = String(userId || "").trim();
  const allUsersAlbums = Boolean(opts && opts.allUsersAlbums);
  const allUsersTimeline = Boolean(opts && opts.allUsersTimeline);
  const mediaChanged = Boolean(opts && opts.mediaChanged);
  if (uid) {
    hubReadCache.invalidate({
      scopes: ["photos:timeline", "photos:albums", "photos:people", "photos:explore", "photos:stats"],
      userId: uid,
    });
    if (typeof invalidatePhotoRecCache === "function" && !(opts && opts.skipPhotoRecInvalidation)) invalidatePhotoRecCache(uid);
  }
  if (allUsersAlbums) {
    albumsRevisionEpoch += 1;
    hubReadCache.invalidate({ scopes: ["photos:albums"], allUsers: true });
  }
  if (allUsersTimeline) {
    hubReadCache.invalidate({ scopes: ["photos:timeline"], allUsers: true });
  }
  if (mediaChanged) {
    bumpUserMediaRevision(uid || "");
  }
  // 已确认删除的资产只需失效服务端归属缓存；前端随后精准清除这些缩略图，
  // 不再为单张/批量删除轮转 mediaRev（那会清空该账号全部缩略图缓存）。
  if (mediaChanged || (opts && opts.assetsRemoved)) {
    bumpUserDeleteRevision(uid || "");
    if (typeof invalidateOwnedAssetCache === "function") {
      invalidateOwnedAssetCache(opts && opts.immichUserId ? String(opts.immichUserId) : "", opts && opts.assetIds);
    }
  }
}

function parseRefreshBypassQuery(req, res) {
  const q = getOptionalScalarQuery(req.query, "refresh");
  if (!q.ok) {
    res.status(400).json({ statusCode: 400, error: "invalid_refresh", message: "无效的刷新参数" });
    return null;
  }
  const val = q.present ? q.value.trim() : "";
  if (q.present && val !== "" && val !== "0" && val !== "1") {
    res.status(400).json({ statusCode: 400, error: "invalid_refresh", message: "无效的刷新参数" });
    return null;
  }
  return val === "1";
}

app.get("/api/family/me", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.set("Vary", "Cookie");
  const cfg = getPingvinRuntimeConfig();
  const user = getAuthUser(req);
  if (!user) {
    return res.json({
      authenticated: false,
      appName: cfg.appName,
      appUrl: cfg.appUrl,
      oauthProviders: cfg.oauthProviders,
      features: { immich: IMMICH_ENABLED, artifacts: ARTIFACT_HOST_ENABLED },
    });
  }
  return res.json({
    authenticated: true,
    user,
    mediaRev: getUserMediaRev(user),
    appName: cfg.appName,
    appUrl: cfg.appUrl,
    oauthProviders: cfg.oauthProviders,
    chunkSize: cfg.chunkSize,
    maxSize: cfg.maxSize,
    features: { immich: IMMICH_ENABLED, artifacts: ARTIFACT_HOST_ENABLED },
  });
});

app.get("/api/family/cache-rev", (req, res) => {
  res.set("Cache-Control", "private, no-store");
  res.set("Vary", "Cookie");
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  }
  const storeState = computeAuthoritativeStoreState();
  return res.json({
    userId: user.id,
    storeRev: storeState.rev,
    nextStoreExpiryAt: storeState.nextExpiryAt,
    albumsRev: getAlbumsAuthRev(),
    mediaRev: getUserMediaRev(user),
  });
});

app.get("/api/family/store", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  res.set("Vary", "Cookie");
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  }
  const bypass = parseRefreshBypassQuery(req, res);
  if (bypass === null) return;
  const out = await hubReadCache.execute({
    scope: "store",
    userId: user.id,
    resolveAttempt: () => {
      const now = Date.now();
      const st = computeAuthoritativeStoreState(now);
      return { rev: st.rev, subKey: `store:rev=${st.rev}`, state: { now, nextExpiryAt: st.nextExpiryAt } };
    },
    bypassCache: bypass,
    req,
    res,
    producer: async (_signal, startRev, attemptState) => {
      const now = attemptState ? attemptState.now : Date.now();
      const shareItems = await hydrateDocxCardPreviews(
        loadSharesBundle("WHERE s.uploadLocked = 1", [], user).filter(
          (item) => (item.visibility === "family" || item.visibility === "public") && !isShareExpired(item.expiration, now)
        )
      );
      const artifactItems = loadArtifactsBundle(user).filter(
        (item) => item.visibility === "family" || item.visibility === "public"
      );
      const items = [...shareItems, ...artifactItems].sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt);
      });
      const nextExpiryAt = (attemptState && attemptState.nextExpiryAt) || 0;
      return {
        status: 200,
        maxExpiresAt: nextExpiryAt,
        payload: { items, total: items.length, rev: startRev, nextExpiryAt },
      };
    },
  });
  if (res.writableEnded) return;
  return res.status(out.status).json(out.payload);
}));

const PHOTOS_PUBLIC_URL = (process.env.PHOTOS_PUBLIC_URL || "").trim().replace(/\/+$/, "");
const IMMICH_ENABLED =
  process.env.ENABLE_IMMICH != null && String(process.env.ENABLE_IMMICH).trim() !== ""
    ? String(process.env.ENABLE_IMMICH).trim().toLowerCase() === "true"
    : Boolean(PHOTOS_PUBLIC_URL);
const IMMICH_INTERNAL_URL = (process.env.IMMICH_INTERNAL_URL || "http://immich-server:2283").trim().replace(/\/+$/, "");
const IMMICH_INTERNAL_ORIGIN = (() => {
  if (!IMMICH_INTERNAL_URL) return "";
  try {
    return new URL(IMMICH_INTERNAL_URL).origin;
  } catch {
    return "";
  }
})();
const IMMICH_JSON_MAX_BYTES = Math.max(
  1024,
  parseInt(process.env.IMMICH_JSON_MAX_BYTES || String(4 * 1024 * 1024), 10) || 4 * 1024 * 1024
);
const IMMICH_STREAM_IDLE_TIMEOUT_MS = Math.max(
  250,
  parseInt(process.env.IMMICH_STREAM_IDLE_TIMEOUT_MS || "30000", 10) || 30000
);
const IMMICH_DOWNSTREAM_WRITE_TIMEOUT_MS = Math.max(
  250,
  parseInt(process.env.IMMICH_DOWNSTREAM_WRITE_TIMEOUT_MS || String(IMMICH_STREAM_IDLE_TIMEOUT_MS), 10) ||
    IMMICH_STREAM_IDLE_TIMEOUT_MS
);
const PHOTOS_MAX_TIMELINE_ITEMS = Math.max(
  1,
  Math.min(5000, parseInt(process.env.PHOTOS_MAX_TIMELINE_ITEMS || "500", 10) || 500)
);
const PHOTO_OWNERSHIP_CACHE_TTL_MS = 60 * 1000;
const PHOTO_OWNERSHIP_CACHE_MAX = 5000;
const photoOwnershipCache = new Map();
const ORIGINAL_CAPABILITY_CACHE_TTL_MS = 5 * 60 * 1000;
const ORIGINAL_CAPABILITY_CACHE_MAX = 256;
const originalCapabilityCache = new Map();

function getCachedOwnedAsset(immichUserId, assetId) {
  const key = `${immichUserId}:${assetId}`;
  const entry = photoOwnershipCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    photoOwnershipCache.delete(key);
    return null;
  }
  return entry;
}

function setCachedOwnedAsset(immichUserId, assetId, meta) {
  if (!immichUserId || !assetId) return;
  const key = `${immichUserId}:${assetId}`;
  if (photoOwnershipCache.size >= PHOTO_OWNERSHIP_CACHE_MAX && !photoOwnershipCache.has(key)) {
    const oldestKey = photoOwnershipCache.keys().next().value;
    if (oldestKey !== undefined) photoOwnershipCache.delete(oldestKey);
  }
  photoOwnershipCache.set(key, {
    ownerId: immichUserId,
    originalFileName: meta && typeof meta.originalFileName === "string" ? meta.originalFileName : "",
    expiresAt: Date.now() + PHOTO_OWNERSHIP_CACHE_TTL_MS,
  });
}

function invalidateOwnedAssetCache(immichUserId, assetIds) {
  const owner = String(immichUserId || "").trim();
  const ids = Array.isArray(assetIds) ? new Set(assetIds.map((x) => String(x || "").trim()).filter(Boolean)) : null;
  if (!owner && !ids) {
    photoOwnershipCache.clear();
    return;
  }
  for (const key of photoOwnershipCache.keys()) {
    const sep = key.indexOf(":");
    const kOwner = sep >= 0 ? key.slice(0, sep) : "";
    const kAsset = sep >= 0 ? key.slice(sep + 1) : "";
    if (owner && kOwner !== owner) continue;
    if (ids && ids.size > 0 && !ids.has(kAsset)) continue;
    photoOwnershipCache.delete(key);
  }
}

function hashApiKeyForCache(apiKey) {
  return crypto.createHash("sha256").update(String(apiKey || "")).digest("hex");
}

function setOriginalCapabilityCached(apiKey, canDownloadOriginal) {
  const key = hashApiKeyForCache(apiKey);
  if (originalCapabilityCache.size >= ORIGINAL_CAPABILITY_CACHE_MAX && !originalCapabilityCache.has(key)) {
    const oldestKey = originalCapabilityCache.keys().next().value;
    if (oldestKey !== undefined) originalCapabilityCache.delete(oldestKey);
  }
  originalCapabilityCache.set(key, {
    canDownloadOriginal: Boolean(canDownloadOriginal),
    expiresAt: Date.now() + ORIGINAL_CAPABILITY_CACHE_TTL_MS,
  });
}

function getOriginalCapabilityCached(apiKey) {
  const key = hashApiKeyForCache(apiKey);
  const entry = originalCapabilityCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    originalCapabilityCache.delete(key);
    return null;
  }
  return entry.canDownloadOriginal;
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BUCKET_RE = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_RANGE_RE = /^bytes=\d*-\d*(,\s*\d*-\d*)*$/;

function assertImmichOrigin(targetUrl) {
  const parsed = new URL(targetUrl);
  if (parsed.origin !== IMMICH_INTERNAL_ORIGIN) {
    const err = new Error("immich_origin_mismatch");
    err.code = "IMMICH_ORIGIN_MISMATCH";
    throw err;
  }
  return parsed.toString();
}

function getUserImmichKey(user) {
  if (!user || !user.id) return null;
  const uid = String(user.id).trim();
  if (!uid) return null;
  return (
    hubDb
      .prepare(
        "SELECT pingvin_user_id, immich_user_id, immich_email, api_key, updated_at FROM immich_backup_keys WHERE pingvin_user_id = ?"
      )
      .get(uid) || null
  );
}

function loadHostManagedImmichBindings() {
  const entries = [];
  const errors = [];
  const bindingsFile = (process.env.IMMICH_KEY_USER_BINDINGS_FILE || "").trim();
  if (bindingsFile && fs.existsSync(bindingsFile)) {
    try {
      const rawFile = fs.readFileSync(bindingsFile, "utf8").trim();
      if (rawFile) {
        const parsed = JSON.parse(rawFile);
        if (!Array.isArray(parsed)) {
          errors.push(`IMMICH_KEY_USER_BINDINGS_FILE (${bindingsFile}) must contain a JSON array`);
        } else {
          for (const item of parsed) entries.push(item);
        }
      }
    } catch (err) {
      errors.push(`Failed to read/parse IMMICH_KEY_USER_BINDINGS_FILE (${bindingsFile}): ${err.message}`);
    }
  }
  const rawEnv = process.env.IMMICH_KEY_USER_BINDINGS;
  if (rawEnv && rawEnv.trim()) {
    try {
      const parsed = JSON.parse(rawEnv);
      if (!Array.isArray(parsed)) {
        errors.push("IMMICH_KEY_USER_BINDINGS must be a JSON array");
      } else {
        for (const item of parsed) entries.push(item);
      }
    } catch (err) {
      errors.push(`Invalid IMMICH_KEY_USER_BINDINGS JSON: ${err.message}`);
    }
  }
  return { entries, errors };
}

function validateAndPlanImmichBindings(rawEntries, existingRows, lookupPingvinUser) {
  const errors = [];
  const plannedMigrations = [];

  const rowByEmail = new Map();
  const boundPingvinIds = new Set();
  for (const r of existingRows) {
    const normEmail = String(r.login_email || "").trim().toLowerCase();
    const uid = r.pingvin_user_id ? String(r.pingvin_user_id).trim() : "";
    rowByEmail.set(normEmail, {
      login_email: r.login_email,
      pingvin_user_id: uid || null,
      immich_user_id: String(r.immich_user_id || "").trim(),
    });
    if (uid) boundPingvinIds.add(uid);
  }

  // Pass 1: parse every entry and detect duplicate/conflicting loginEmail or pingvinUserId across all entries
  const parsedEntries = [];
  const emailEntriesMap = new Map();
  const uidEntriesMap = new Map();

  for (let i = 0; i < rawEntries.length; i++) {
    const entry = rawEntries[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      errors.push(`entry[${i}]: invalid_entry_format (expected object)`);
      continue;
    }
    const normEmail = typeof entry.loginEmail === "string" ? entry.loginEmail.trim().toLowerCase() : "";
    const normUid = typeof entry.pingvinUserId === "string" ? entry.pingvinUserId.trim() : "";
    const normImmichUid = typeof entry.immichUserId === "string" ? entry.immichUserId.trim() : "";
    if (!normEmail || !normUid || !normImmichUid) {
      errors.push(`entry[${i}]: invalid_arguments (loginEmail, pingvinUserId, immichUserId are required non-empty strings)`);
      continue;
    }
    const rec = { index: i, normEmail, normUid, normImmichUid };
    parsedEntries.push(rec);
    if (!emailEntriesMap.has(normEmail)) emailEntriesMap.set(normEmail, []);
    emailEntriesMap.get(normEmail).push(rec);
    if (!uidEntriesMap.has(normUid)) uidEntriesMap.set(normUid, []);
    uidEntriesMap.get(normUid).push(rec);
  }

  const badEmails = new Set();
  for (const [normEmail, list] of emailEntriesMap.entries()) {
    if (list.length > 1) {
      badEmails.add(normEmail);
      const distinctTargets = new Set(list.map((r) => `${r.normUid}|${r.normImmichUid}`));
      const kind = distinctTargets.size > 1 ? "conflicting_login_email" : "duplicate_login_email";
      const idxs = list.map((r) => `entry[${r.index}]`).join(", ");
      errors.push(`${idxs}: ${kind} (${normEmail})`);
    }
  }

  const badUids = new Set();
  for (const [normUid, list] of uidEntriesMap.entries()) {
    if (list.length > 1) {
      badUids.add(normUid);
      const distinctEmails = new Set(list.map((r) => r.normEmail));
      const kind = distinctEmails.size > 1 ? "conflicting_pingvin_user_id" : "duplicate_pingvin_user_id";
      const idxs = list.map((r) => `entry[${r.index}]`).join(", ");
      errors.push(`${idxs}: ${kind} (${normUid})`);
    }
  }

  // Pass 2: validate each non-duplicate/non-conflicting entry against existing rows & Pingvin User table
  for (const rec of parsedEntries) {
    if (badEmails.has(rec.normEmail) || badUids.has(rec.normUid)) {
      continue;
    }
    const existing = rowByEmail.get(rec.normEmail);
    if (!existing) {
      errors.push(`entry[${rec.index}] (${rec.normEmail}): key_row_not_found`);
      continue;
    }
    if (existing.pingvin_user_id) {
      if (existing.pingvin_user_id === rec.normUid && existing.immich_user_id === rec.normImmichUid) {
        continue;
      }
      errors.push(`entry[${rec.index}] (${rec.normEmail}): already_bound_to_different_user`);
      continue;
    }
    if (existing.immich_user_id !== rec.normImmichUid) {
      errors.push(`entry[${rec.index}] (${rec.normEmail}): immich_user_id_mismatch`);
      continue;
    }
    if (boundPingvinIds.has(rec.normUid)) {
      errors.push(`entry[${rec.index}] (${rec.normEmail}): pingvin_user_already_has_key`);
      continue;
    }
    const pingvinUser = lookupPingvinUser(rec.normUid);
    if (!pingvinUser) {
      errors.push(`entry[${rec.index}] (${rec.normEmail}): pingvin_user_not_found`);
      continue;
    }
    if (String(pingvinUser.email || "").trim().toLowerCase() !== rec.normEmail) {
      errors.push(`entry[${rec.index}] (${rec.normEmail}): pingvin_email_mismatch`);
      continue;
    }

    existing.pingvin_user_id = rec.normUid;
    boundPingvinIds.add(rec.normUid);
    plannedMigrations.push({
      loginEmail: existing.login_email,
      pingvinUserId: rec.normUid,
      immichUserId: rec.normImmichUid,
    });
  }

  const unresolved = [];
  for (const r of rowByEmail.values()) {
    if (!r.pingvin_user_id) unresolved.push(r.login_email);
  }

  return { plannedMigrations, unresolved, errors };
}

function evaluateImmichBindingPlan(loadErrors, plan) {
  const errors = [...loadErrors, ...plan.errors];
  if (plan.unresolved.length > 0) {
    errors.push(
      `${plan.unresolved.length} legacy immich_backup_keys row(s) lack verified pingvin_user_id bindings. ` +
        `Provide verified mappings via IMMICH_KEY_USER_BINDINGS_FILE or IMMICH_KEY_USER_BINDINGS before rollout.`
    );
  }
  return {
    accepted: errors.length === 0 && plan.unresolved.length === 0,
    unresolvedCount: plan.unresolved.length,
    plannedMigrations: plan.plannedMigrations,
    errors,
  };
}

function runExplicitImmichKeyMigrations() {
  const { entries, errors: loadErrors } = loadHostManagedImmichBindings();
  const lookupPingvinUser = (uid) =>
    withPingvinDb((db) => db.prepare("SELECT id, email FROM User WHERE id = ?").get(uid));

  const allErrors = [];
  let appliedCount = 0;

  hubDb.exec("BEGIN IMMEDIATE");
  try {
    const existingRows = hubDb
      .prepare("SELECT login_email, pingvin_user_id, immich_user_id FROM immich_backup_keys")
      .all();
    const plan = validateAndPlanImmichBindings(entries, existingRows, lookupPingvinUser);
    const verdict = evaluateImmichBindingPlan(loadErrors, plan);

    if (!verdict.accepted) {
      hubDb.exec("ROLLBACK");
      allErrors.push(...verdict.errors);
      for (const msg of allErrors) {
        console.error(`Immich key migration error: ${msg}`);
      }
    } else if (verdict.plannedMigrations.length > 0) {
      const updateStmt = hubDb.prepare(
        "UPDATE immich_backup_keys SET pingvin_user_id = ?, updated_at = ? WHERE login_email = ? AND pingvin_user_id IS NULL"
      );
      const nowMs = Date.now();
      for (const m of verdict.plannedMigrations) {
        const res = updateStmt.run(m.pingvinUserId, nowMs, m.loginEmail);
        if (!res || Number(res.changes) !== 1) {
          throw new Error(`concurrent_or_missing_row (${m.loginEmail})`);
        }
        appliedCount++;
      }
      hubDb.exec("COMMIT");
    } else {
      hubDb.exec("COMMIT");
    }
  } catch (err) {
    try {
      hubDb.exec("ROLLBACK");
    } catch {}
    appliedCount = 0;
    const msg = `transaction_aborted: ${err && err.message ? err.message : String(err)}`;
    allErrors.push(msg);
    console.error(`Immich key migration error: ${msg}`);
  }

  const unbound = hubDb
    .prepare("SELECT COUNT(*) AS cnt FROM immich_backup_keys WHERE pingvin_user_id IS NULL")
    .get();
  const unboundCount = unbound ? Number(unbound.cnt) : 0;
  if (unboundCount > 0) {
    console.warn(
      `Warning: ${unboundCount} legacy immich_backup_keys row(s) have no pingvin_user_id and remain disabled until explicitly verified via IMMICH_KEY_USER_BINDINGS or IMMICH_KEY_USER_BINDINGS_FILE.`
    );
  }
  return { unboundCount, appliedCount, errors: allErrors };
}

function isImmichMissingUserReadScope(statusCode, bodyText) {
  if (statusCode !== 403) return false;
  const raw = String(bodyText || "");
  let msg = raw;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.message === "string") {
      msg = parsed.message;
    } else if (parsed && Array.isArray(parsed.message)) {
      msg = parsed.message.join(" ");
    }
  } catch {}
  const lower = `${msg} ${raw}`.toLowerCase();
  if (lower.includes("user.read")) return true;
  if (
    lower.includes("permission") &&
    (lower.includes("missing") || lower.includes("required") || lower.includes("insufficient") || lower.includes("scope"))
  ) {
    return true;
  }
  return false;
}

async function verifyImmichKeyUserRead(apiKey, expectedImmichUserId, expectedImmichEmail, externalSignal, timeoutMs = 8000) {
  const cleanKey = String(apiKey || "").trim();
  if (!cleanKey) {
    return {
      ok: false,
      reason: "immich_auth_failed",
      httpStatus: 401,
      message: "云相册备份密钥缺失，请重新配置",
    };
  }
  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort(new Error("immich_timeout"));
  }, timeoutMs);
  const onExtAbort = () => ac.abort(externalSignal && externalSignal.reason ? externalSignal.reason : new Error("client_aborted"));
  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      return { ok: false, reason: "client_aborted", httpStatus: null, message: "请求已取消" };
    }
    externalSignal.addEventListener("abort", onExtAbort, { once: true });
  }
  try {
    const res = await fetch(`${IMMICH_INTERNAL_URL}/api/users/me`, {
      method: "GET",
      headers: {
        "x-api-key": cleanKey,
        Accept: "application/json",
        Connection: "close",
      },
      redirect: "manual",
      signal: ac.signal,
    });
    if (res.status >= 300 && res.status < 400) {
      return {
        ok: false,
        reason: "immich_redirect_blocked",
        httpStatus: res.status,
        message: "云相册身份校验响应异常",
      };
    }
    if (res.status === 401) {
      return {
        ok: false,
        reason: "immich_auth_failed",
        httpStatus: 401,
        message: "云相册备份密钥已失效（HTTP 401），请重新配置",
      };
    }
    if (res.status === 403) {
      let errBody = "";
      try {
        errBody = (await res.text()).slice(0, 16384);
      } catch {}
      if (isImmichMissingUserReadScope(403, errBody)) {
        return {
          ok: false,
          reason: "missing_user_read_scope",
          httpStatus: 403,
          missingPermissions: ["user.read"],
          message: "云相册密钥缺少 user.read 权限，无法校验账号身份；请在 Immich 中为该 API 密钥添加 user.read 权限后再开启自动备份",
        };
      }
      return {
        ok: false,
        reason: "immich_forbidden",
        httpStatus: 403,
        message: "云相册密钥无权访问身份校验接口（HTTP 403），请检查 Immich 密钥权限配置",
      };
    }
    if (!res.ok) {
      return {
        ok: false,
        reason: "immich_unreachable",
        httpStatus: res.status,
        message: `云相册身份校验暂时不可用（HTTP ${res.status}），请稍后重试`,
      };
    }
    let bodyText = "";
    try {
      bodyText = (await res.text()).slice(0, 65536);
    } catch {
      return {
        ok: false,
        reason: "immich_unreachable",
        httpStatus: 200,
        message: "读取云相册身份校验响应失败，请稍后重试",
      };
    }
    let obj = null;
    try {
      obj = JSON.parse(bodyText);
    } catch {
      return {
        ok: false,
        reason: "immich_invalid_response",
        httpStatus: 200,
        message: "云相册身份校验返回格式异常",
      };
    }
    const serverId = String((obj && obj.id) || "").trim();
    const serverEmail = String((obj && obj.email) || "").trim().toLowerCase();
    if (!serverEmail) {
      return {
        ok: false,
        reason: "immich_invalid_response",
        httpStatus: 200,
        message: "云相册身份校验缺少账号邮箱信息",
      };
    }
    const expId = String(expectedImmichUserId || "").trim();
    const expEmail = String(expectedImmichEmail || "").trim().toLowerCase();
    if ((expId && serverId && serverId !== expId) || (expEmail && serverEmail !== expEmail)) {
      return {
        ok: false,
        reason: "immich_account_mismatch",
        httpStatus: 200,
        message: "云相册密钥所属账号与当前绑定不一致，请重新配置",
      };
    }
    return {
      ok: true,
      reason: "ok",
      httpStatus: 200,
      serverId,
      serverEmail,
      message: "",
    };
  } catch (err) {
    return {
      ok: false,
      reason: timedOut ? "immich_timeout" : "immich_unreachable",
      httpStatus: null,
      message: "暂时无法连接云相册校验密钥权限，请稍后重试",
    };
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener("abort", onExtAbort);
  }
}

async function verifyAllImmichKeysUserRead(rows) {
  const errors = [];
  for (const r of rows || []) {
    const label = String(r.login_email || r.immich_email || r.immich_user_id || "unknown").trim();
    const probe = await verifyImmichKeyUserRead(r.api_key, r.immich_user_id, r.immich_email);
    if (!probe.ok) {
      if (probe.reason === "missing_user_read_scope") {
        errors.push(
          `row (${label}): missing_user_read_permission — Immich API key lacks required user.read permission for GET /api/users/me; grant user.read before rollout`
        );
      } else {
        const statusSuffix = probe.httpStatus ? `, HTTP ${probe.httpStatus}` : "";
        errors.push(`row (${label}): user_read_prerequisite_failed (${probe.reason}${statusSuffix})`);
      }
    }
  }
  return errors;
}

async function checkImmichBindingsDryRun() {
  const { entries, errors: loadErrors } = loadHostManagedImmichBindings();
  const lookupPingvinUser = (uid) =>
    withPingvinDb((db) => db.prepare("SELECT id, email FROM User WHERE id = ?").get(uid));

  let rows = [];
  if (fs.existsSync(HUB_DB_PATH)) {
    const roDb = new DatabaseSync(HUB_DB_PATH, { readOnly: true });
    try {
      roDb.exec("PRAGMA busy_timeout = 3000;");
      const tbl = roDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'immich_backup_keys'")
        .get();
      if (tbl) {
        const cols = roDb.prepare("PRAGMA table_info(immich_backup_keys)").all().map((c) => c.name);
        const hasPingvinCol = cols.includes("pingvin_user_id");
        rows = hasPingvinCol
          ? roDb.prepare("SELECT login_email, pingvin_user_id, immich_user_id, immich_email, api_key FROM immich_backup_keys").all()
          : roDb.prepare("SELECT login_email, NULL AS pingvin_user_id, immich_user_id, immich_email, api_key FROM immich_backup_keys").all();
      }
    } finally {
      roDb.close();
    }
  }

  const plan = validateAndPlanImmichBindings(entries, rows, lookupPingvinUser);
  const verdict = evaluateImmichBindingPlan(loadErrors, plan);
  const scopeErrors = rows.length > 0 ? await verifyAllImmichKeysUserRead(rows) : [];
  const allErrors = [...verdict.errors, ...scopeErrors];
  return {
    ok: verdict.accepted && scopeErrors.length === 0,
    unboundCount: verdict.unresolvedCount,
    migratedCount: verdict.plannedMigrations.length,
    errors: allErrors,
  };
}

function parseDurationMs(val) {
  if (typeof val === "number" && Number.isFinite(val) && val > 0) {
    return Math.round(val);
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    const parts = trimmed.match(/^(\d+):(\d{1,2}):(\d{1,2})(?:\.(\d+))?$/);
    if (parts) {
      const h = parseInt(parts[1], 10);
      const m = parseInt(parts[2], 10);
      const s = parseInt(parts[3], 10);
      const frac = parts[4] ? parseInt(parts[4].padEnd(3, "0").slice(0, 3), 10) : 0;
      const total = ((h * 3600 + m * 60 + s) * 1000) + frac;
      return total > 0 ? total : null;
    }
    const num = Number(trimmed);
    if (Number.isFinite(num) && num > 0) return Math.round(num);
  }
  return null;
}

function formatDurationLabel(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const totalSec = Math.max(1, Math.round(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

function truncateByUtf8Bytes(str, maxBytes) {
  let bytes = 0;
  const out = [];
  for (const ch of str) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes) break;
    out.push(ch);
    bytes += chBytes;
  }
  return out.join("");
}

function sanitizeDownloadFilename(rawName, fallbackName) {
  const rawStr = typeof rawName === "string" ? rawName : String(rawName || "");
  const normalizedBase = path.basename(rawStr.replace(/\\/g, "/"));
  const safeChars = [];
  for (const ch of normalizedBase) {
    const cp = ch.codePointAt(0);
    if (
      cp === undefined ||
      cp < 0x20 ||
      cp === 0x7f ||
      (cp >= 0xd800 && cp <= 0xdfff) ||
      (cp > 0x7e && cp < 0xa0) ||
      '"\\;<>|:*?/'.includes(ch)
    ) {
      safeChars.push("_");
    } else {
      safeChars.push(ch);
    }
  }
  let clean = safeChars.join("").trim().replace(/^\.+/, "").trim();
  if (!clean) return fallbackName;

  // Keep comfortably under 255-byte filesystem limits (e.g. Android/ext4 + DownloadManager suffix)
  const MAX_UTF8_BYTES = 180;
  if (Buffer.byteLength(clean, "utf8") > MAX_UTF8_BYTES) {
    const dotIdx = clean.lastIndexOf(".");
    const candidateExt = dotIdx > 0 ? clean.slice(dotIdx) : "";
    const hasPreservableExt = /^\.[A-Za-z0-9]{1,15}$/.test(candidateExt);
    if (hasPreservableExt) {
      const extBytes = Buffer.byteLength(candidateExt, "utf8");
      const maxStemBytes = Math.max(1, MAX_UTF8_BYTES - extBytes);
      const trimmedStem = truncateByUtf8Bytes(clean.slice(0, dotIdx), maxStemBytes)
        .trim()
        .replace(/\.+$/, "");
      clean = (trimmedStem || "file") + candidateExt;
    } else {
      clean = truncateByUtf8Bytes(clean, MAX_UTF8_BYTES).trim();
    }
  }
  return clean || fallbackName;
}

function buildAttachmentDisposition(filename) {
  const safe = sanitizeDownloadFilename(filename, "photo.bin");
  const asciiFallback =
    Array.from(safe)
      .map((ch) => {
        const cp = ch.codePointAt(0);
        if (cp >= 0x21 && cp <= 0x7e && !'"\\;'.includes(ch)) return ch;
        return "_";
      })
      .join("") || "photo.bin";
  const encodedUtf8 = encodeURIComponent(safe).replace(
    /['()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase()
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`;
}

function extractFilenameFromDisposition(headerVal) {
  if (!headerVal || typeof headerVal !== "string") return "";
  const starMatch = headerVal.match(/filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i);
  if (starMatch && starMatch[1]) {
    try {
      return decodeURIComponent(starMatch[1].trim().replace(/^"|"$/g, ""));
    } catch {}
  }
  const plainMatch =
    headerVal.match(/filename\s*=\s*"([^"\r\n]+)"/i) ||
    headerVal.match(/filename\s*=\s*([^;\r\n]+)/i);
  if (plainMatch && plainMatch[1]) {
    return plainMatch[1].trim();
  }
  return "";
}

function extFromContentType(ct, fallback) {
  const lower = String(ct || "").split(";")[0].trim().toLowerCase();
  const map = {
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/gif": "gif",
    "image/heic": "heic",
    "image/heif": "heif",
    "image/avif": "avif",
    "video/mp4": "mp4",
    "video/quicktime": "mov",
    "video/webm": "webm",
    "video/x-matroska": "mkv",
  };
  return map[lower] || fallback;
}

const COLUMNAR_OPTIONAL_ARRAY_KEYS = [
  "isTrashed",
  "fileCreatedAt",
  "createdAt",
  "localOffsetHours",
  "ratio",
  "width",
  "height",
  "duration",
  "isFavorite",
  "thumbhash",
  "city",
  "country",
  "originalFileName",
];

function validateTimelineBucketPayload(raw) {
  if (Array.isArray(raw)) {
    for (let i = 0; i < raw.length; i++) {
      const entry = raw[i];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        return { ok: false, reason: "row_not_object" };
      }
      if (typeof entry.id !== "string" || !UUID_RE.test(entry.id.trim())) {
        return { ok: false, reason: "row_invalid_id" };
      }
      if (typeof entry.ownerId !== "string" || !entry.ownerId.trim()) {
        return { ok: false, reason: "row_invalid_owner_id" };
      }
      if (entry.isImage !== undefined && typeof entry.isImage !== "boolean") {
        return { ok: false, reason: "row_invalid_is_image" };
      }
      if (entry.type !== undefined && (typeof entry.type !== "string" || !entry.type.trim())) {
        return { ok: false, reason: "row_invalid_type" };
      }
      if (entry.isImage === undefined && entry.type === undefined) {
        return { ok: false, reason: "row_missing_media_kind" };
      }
      if (entry.isTrashed !== undefined && typeof entry.isTrashed !== "boolean") {
        return { ok: false, reason: "row_invalid_is_trashed" };
      }
      if (entry.fileCreatedAt !== undefined && entry.fileCreatedAt !== null && typeof entry.fileCreatedAt !== "string") {
        return { ok: false, reason: "row_invalid_file_created_at" };
      }
      if (entry.createdAt !== undefined && entry.createdAt !== null && typeof entry.createdAt !== "string") {
        return { ok: false, reason: "row_invalid_created_at" };
      }
    }
    return { ok: true, format: "rows", count: raw.length };
  }

  if (raw && typeof raw === "object" && !Array.isArray(raw) && Array.isArray(raw.id)) {
    const len = raw.id.length;
    for (let i = 0; i < len; i++) {
      if (typeof raw.id[i] !== "string" || !UUID_RE.test(raw.id[i].trim())) {
        return { ok: false, reason: "columnar_invalid_id" };
      }
    }
    if (len > 0) {
      if (!Array.isArray(raw.ownerId) || raw.ownerId.length !== len) {
        return { ok: false, reason: "columnar_missing_or_mismatched_owner_id" };
      }
      for (let i = 0; i < len; i++) {
        if (typeof raw.ownerId[i] !== "string" || !raw.ownerId[i].trim()) {
          return { ok: false, reason: "columnar_invalid_owner_id_entry" };
        }
      }
      if (!Array.isArray(raw.isImage) || raw.isImage.length !== len) {
        return { ok: false, reason: "columnar_missing_or_mismatched_is_image" };
      }
      for (let i = 0; i < len; i++) {
        if (typeof raw.isImage[i] !== "boolean") {
          return { ok: false, reason: "columnar_invalid_is_image_entry" };
        }
      }
      if (raw.isTrashed !== undefined) {
        if (!Array.isArray(raw.isTrashed) || raw.isTrashed.length !== len || !raw.isTrashed.every((v) => typeof v === "boolean")) {
          return { ok: false, reason: "columnar_invalid_is_trashed" };
        }
      }
    } else {
      if (raw.ownerId !== undefined && (!Array.isArray(raw.ownerId) || raw.ownerId.length !== 0)) {
        return { ok: false, reason: "columnar_empty_owner_id_mismatch" };
      }
      if (raw.isImage !== undefined && (!Array.isArray(raw.isImage) || raw.isImage.length !== 0)) {
        return { ok: false, reason: "columnar_empty_is_image_mismatch" };
      }
    }
    for (const key of COLUMNAR_OPTIONAL_ARRAY_KEYS) {
      if (raw[key] !== undefined) {
        if (!Array.isArray(raw[key]) || raw[key].length !== len) {
          return { ok: false, reason: `columnar_column_mismatch:${key}` };
        }
      }
    }
    return { ok: true, format: "columnar", count: len };
  }

  return { ok: false, reason: "unsupported_bucket_shape" };
}

function normalizeTimelineBucket(bucketKey, raw, offset, maxItems, expectedOwnerId, opts) {
  const allowTrashed = Boolean(opts && opts.allowTrashed);
  const items = [];
  let hasMoreInBucket = false;
  const startOffset = Number.isInteger(offset) && offset > 0 ? offset : 0;
  if (!raw) return { items, hasMoreInBucket, nextOffset: startOffset };
  const cap = Number.isFinite(maxItems) && maxItems >= 0 ? maxItems : Infinity;
  const normExpectedOwner = typeof expectedOwnerId === "string" ? expectedOwnerId.trim() : "";
  if (!normExpectedOwner) {
    return { items, hasMoreInBucket: false, nextOffset: startOffset };
  }
  let validIndex = 0;

  const pushNormalized = (rec) => {
    const id = String(rec.id || "").trim();
    if (!UUID_RE.test(id)) return true;
    if (!allowTrashed && rec.isTrashed === true) return true;
    const recOwner = typeof rec.ownerId === "string" ? rec.ownerId.trim() : "";
    if (!recOwner || recOwner !== normExpectedOwner) {
      return true;
    }
    const currentIdx = validIndex++;
    if (currentIdx < startOffset) {
      return true;
    }
    if (items.length >= cap) {
      hasMoreInBucket = true;
      return false;
    }
    const isVideo =
      typeof rec.isImage === "boolean"
        ? !rec.isImage
        : String(rec.type || "").toUpperCase() === "VIDEO";
    const type = isVideo ? "VIDEO" : "IMAGE";
    const typeParam = isVideo ? "video" : "image";
    const rawRatio = Number(rec.ratio);
    const ratio = Number.isFinite(rawRatio) && rawRatio > 0 ? Math.round(rawRatio * 1000) / 1000 : 1;
    const width =
      Number.isFinite(Number(rec.width)) && Number(rec.width) > 0
        ? Math.round(Number(rec.width))
        : Math.round(1000 * ratio);
    const height =
      Number.isFinite(Number(rec.height)) && Number(rec.height) > 0
        ? Math.round(Number(rec.height))
        : 1000;
    const durationMs = isVideo ? parseDurationMs(rec.duration) : null;
    const duration = isVideo ? formatDurationLabel(durationMs) : null;
    const fileCreatedAt = typeof rec.fileCreatedAt === "string" && rec.fileCreatedAt ? rec.fileCreatedAt : `${bucketKey}T00:00:00.000Z`;
    const createdAt = typeof rec.createdAt === "string" && rec.createdAt ? rec.createdAt : fileCreatedAt;
    const localOffsetHours =
      typeof rec.localOffsetHours === "number" && Number.isFinite(rec.localOffsetHours)
        ? rec.localOffsetHours
        : null;
    const ext = isVideo ? "mp4" : "jpg";
    const filename = sanitizeDownloadFilename(
      rec.originalFileName || rec.filename || `photo-${id}.${ext}`,
      `photo-${id}.${ext}`
    );

    if (normExpectedOwner && recOwner && recOwner === normExpectedOwner) {
      setCachedOwnedAsset(normExpectedOwner, id, {
        originalFileName: typeof rec.originalFileName === "string" ? rec.originalFileName : "",
      });
    }

    const trashedSuffix = allowTrashed ? "&trashed=1" : "";
    const trashedQuery = allowTrashed ? "?trashed=1" : "";
    items.push({
      id,
      bucket: bucketKey,
      type,
      fileCreatedAt,
      localOffsetHours,
      createdAt,
      ratio,
      aspectRatio: ratio,
      width,
      height,
      durationMs,
      duration,
      isFavorite: Boolean(rec.isFavorite),
      isTrashed: Boolean(rec.isTrashed || allowTrashed),
      thumbhash: typeof rec.thumbhash === "string" ? rec.thumbhash : null,
      city: typeof rec.city === "string" && rec.city ? rec.city : null,
      country: typeof rec.country === "string" && rec.country ? rec.country : null,
      // 行程匹配按坐标距离判断，需保留 Immich 时间线返回的经纬度（无坐标时省略）。
      ...(Number.isFinite(rec.latitude) && Number.isFinite(rec.longitude) ? { latitude: rec.latitude, longitude: rec.longitude } : {}),
      filename,
      thumbUrl: `/api/family/photos/assets/${id}/thumbnail${trashedQuery}`,
      viewUrl: `/api/family/photos/assets/${id}/view?type=${typeParam}${trashedSuffix}`,
      downloadUrl: `/api/family/photos/assets/${id}/download?type=${typeParam}${trashedSuffix}`,
      downloadVariant: "original",
      downloadLabel: "下载原件",
      isOwner: true,
    });
    return true;
  };

  if (Array.isArray(raw)) {
    for (const obj of raw) {
      if (obj && typeof obj === "object") {
        if (!pushNormalized(obj)) break;
      }
    }
    return { items, hasMoreInBucket, nextOffset: startOffset + items.length };
  }

  if (typeof raw === "object" && Array.isArray(raw.id)) {
    const len = raw.id.length;
    for (let i = 0; i < len; i++) {
      const keepGoing = pushNormalized({
        id: raw.id[i],
        ownerId: Array.isArray(raw.ownerId) ? raw.ownerId[i] : null,
        isImage: Array.isArray(raw.isImage) ? raw.isImage[i] : true,
        isTrashed: Array.isArray(raw.isTrashed) ? raw.isTrashed[i] : false,
        fileCreatedAt: Array.isArray(raw.fileCreatedAt) ? raw.fileCreatedAt[i] : null,
        localOffsetHours: Array.isArray(raw.localOffsetHours) ? raw.localOffsetHours[i] : null,
        createdAt: Array.isArray(raw.createdAt) ? raw.createdAt[i] : null,
        ratio: Array.isArray(raw.ratio) ? raw.ratio[i] : 1,
        width: Array.isArray(raw.width) ? raw.width[i] : null,
        height: Array.isArray(raw.height) ? raw.height[i] : null,
        duration: Array.isArray(raw.duration) ? raw.duration[i] : null,
        isFavorite: Array.isArray(raw.isFavorite) ? raw.isFavorite[i] : false,
        thumbhash: Array.isArray(raw.thumbhash) ? raw.thumbhash[i] : null,
        city: Array.isArray(raw.city) ? raw.city[i] : null,
        country: Array.isArray(raw.country) ? raw.country[i] : null,
        latitude: Array.isArray(raw.latitude) ? raw.latitude[i] : null,
        longitude: Array.isArray(raw.longitude) ? raw.longitude[i] : null,
        originalFileName: Array.isArray(raw.originalFileName) ? raw.originalFileName[i] : null,
      });
      if (!keepGoing) break;
    }
  }
  return { items, hasMoreInBucket, nextOffset: startOffset + items.length };
}

async function fetchImmichJson(url, apiKey, signal, timeoutMs, maxBytes) {
  const safeUrl = assertImmichOrigin(url);
  const effectiveMaxBytes = maxBytes || IMMICH_JSON_MAX_BYTES;
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(signal.reason || new Error("client_aborted"));
  if (signal) {
    if (signal.aborted) {
      controller.abort(signal.reason || new Error("client_aborted"));
    } else {
      signal.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  let timedOut = false;
  let reader = null;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("upstream_timeout"));
    if (reader) {
      reader.cancel(new Error("upstream_timeout")).catch(() => {});
    }
  }, timeoutMs || 15000);
  try {
    const res = await fetch(safeUrl, {
      method: "GET",
      headers: {
        "x-api-key": apiKey,
        Accept: "application/json",
      },
      signal: controller.signal,
      redirect: "manual",
    });
    if (res.status >= 300 && res.status < 400) {
      try { await res.body?.cancel(); } catch {}
      const err = new Error(`immich_redirect_${res.status}`);
      err.code = "IMMICH_REDIRECT";
      throw err;
    }
    if (res.status === 404) {
      try { await res.body?.cancel(); } catch {}
      const err = new Error("immich_not_found");
      err.code = "IMMICH_NOT_FOUND";
      throw err;
    }
    if (res.status === 401 || res.status === 403) {
      try { await res.body?.cancel(); } catch {}
      const err = new Error("immich_auth_failed");
      err.code = "IMMICH_AUTH";
      throw err;
    }
    if (!res.ok) {
      try { await res.body?.cancel(); } catch {}
      const err = new Error(`immich_http_${res.status}`);
      err.code = "IMMICH_UPSTREAM";
      throw err;
    }
    const contentLength = Number(res.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > effectiveMaxBytes) {
      try { await res.body?.cancel(); } catch {}
      const err = new Error("immich_response_too_large");
      err.code = "IMMICH_TOO_LARGE";
      throw err;
    }
    if (!res.body) {
      return null;
    }
    reader = res.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          totalBytes += value.byteLength;
          if (totalBytes > effectiveMaxBytes) {
            await reader.cancel(new Error("immich_response_too_large")).catch(() => {});
            const err = new Error("immich_response_too_large");
            err.code = "IMMICH_TOO_LARGE";
            throw err;
          }
          chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        }
      }
    } finally {
      try { reader.releaseLock(); } catch {}
      reader = null;
    }
    const text = Buffer.concat(chunks, totalBytes).toString("utf8");
    try {
      return JSON.parse(text);
    } catch {
      const err = new Error("immich_invalid_json");
      err.code = "IMMICH_UPSTREAM";
      throw err;
    }
  } catch (err) {
    if (timedOut) {
      const te = new Error("immich_timeout");
      te.code = "IMMICH_TIMEOUT";
      throw te;
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onParentAbort);
  }
}

async function detectImmichOriginalDownloadCapability(apiKey, sampleAssetId, signal) {
  const cached = getOriginalCapabilityCached(apiKey);
  if (cached !== null) return cached;
  if (!sampleAssetId || !UUID_RE.test(sampleAssetId)) return true;

  const controller = new AbortController();
  const onParentAbort = () => controller.abort(signal.reason || new Error("client_aborted"));
  if (signal) {
    if (signal.aborted) {
      controller.abort(signal.reason || new Error("client_aborted"));
    } else {
      signal.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  const timer = setTimeout(() => controller.abort(new Error("capability_probe_timeout")), 8000);
  try {
    const safeUrl = assertImmichOrigin(`${IMMICH_INTERNAL_URL}/api/assets/${sampleAssetId}/original`);
    const r = await fetch(safeUrl, {
      method: "GET",
      headers: {
        "x-api-key": apiKey,
        Range: "bytes=0-0",
      },
      signal: controller.signal,
      redirect: "manual",
    });
    try { await r.body?.cancel(); } catch {}
    if (r.status === 403) {
      setOriginalCapabilityCached(apiKey, false);
      return false;
    }
    if (r.status === 200 || r.status === 206 || r.status === 416) {
      setOriginalCapabilityCached(apiKey, true);
      return true;
    }
    return true;
  } catch {
    return true;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onParentAbort);
  }
}

async function streamImmichResponse(req, res, upstreamUrl, apiKey, opts) {
  const options = opts || {};
  const headerTimeoutMs = options.headerTimeoutMs || 15000;
  const bodyIdleTimeoutMs = options.bodyIdleTimeoutMs || IMMICH_STREAM_IDLE_TIMEOUT_MS;
  const writeIdleTimeoutMs = options.writeIdleTimeoutMs || IMMICH_DOWNSTREAM_WRITE_TIMEOUT_MS;
  const controller = new AbortController();
  let clientClosed = false;
  let timedOut = false;
  let downstreamTimedOut = false;
  let timer = null;
  let activeReader = null;
  let upstream = null;
  let bodyHandedToReader = false;

  const onClientClose = () => {
    if (!res.writableEnded) {
      clientClosed = true;
      controller.abort(new Error("client_aborted"));
      if (activeReader) {
        activeReader.cancel(new Error("client_aborted")).catch(() => {});
      }
    }
  };
  req.on("aborted", onClientClose);
  res.on("close", onClientClose);

  const etagScopeHash = options.etagScope
    ? crypto.createHash("sha256").update(String(options.etagScope)).digest("hex").slice(0, 12)
    : "";
  const wrapScopedEtag = (rawEtag) => {
    const clean = String(rawEtag || "").replace(/[\r\n]/g, "").trim();
    if (!clean) return "";
    if (!etagScopeHash) return clean;
    const encoded = Buffer.from(clean, "utf8").toString("base64url");
    return `W/"fh-${etagScopeHash}-${encoded}"`;
  };
  const normalizeWeakEtagToken = (rawToken) => {
    const t = String(rawToken || "").trim();
    if (!t) return "";
    if (t === "*") return "*";
    return t.startsWith("W/") ? t.slice(2) : t;
  };
  const matchesIfNoneMatch = (rawHeader, candidateEtag) => {
    if (!rawHeader || !candidateEtag) return false;
    const target = normalizeWeakEtagToken(candidateEtag);
    if (!target) return false;
    const parts = String(rawHeader).replace(/[\r\n]/g, "").slice(0, 1024).split(",");
    for (const part of parts) {
      const tok = normalizeWeakEtagToken(part);
      if (tok === "*" || (tok && tok === target)) return true;
    }
    return false;
  };
  let forwardedRawEtag = "";
  const unwrapScopedIfNoneMatch = (rawHeader) => {
    const raw = String(rawHeader || "").replace(/[\r\n]/g, "").slice(0, 512).trim();
    if (!raw) return "";
    if (!etagScopeHash) return raw;
    const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
    for (const part of parts) {
      if (/^(?:W\/)?"fh-[0-9a-f]{12}-b-[A-Za-z0-9_-]{1,80}"$/.test(part)) {
        continue;
      }
      const m = part.match(/^(?:W\/)?"fh-([0-9a-f]{12})-([A-Za-z0-9_-]{1,220})"$/);
      if (m && m[1] === etagScopeHash) {
        try {
          const decoded = Buffer.from(m[2], "base64url").toString("utf8").replace(/[\r\n]/g, "").trim();
          if (decoded) {
            forwardedRawEtag = decoded;
            return decoded;
          }
        } catch {}
      }
    }
    return "";
  };

  const buildHeaders = (allowRange) => {
    const h = { "x-api-key": apiKey, "Accept-Encoding": "identity" };
    if (options.forwardRange && allowRange && typeof req.headers.range === "string") {
      const rangeVal = req.headers.range.trim();
      if (SAFE_RANGE_RE.test(rangeVal)) {
        h["Range"] = rangeVal;
        if (typeof req.headers["if-range"] === "string") {
          const ifRange = req.headers["if-range"].replace(/[\r\n]/g, "").trim().slice(0, 256);
          if (ifRange) h["If-Range"] = ifRange;
        }
      }
    }
    if (options.forwardIfNoneMatch && typeof req.headers["if-none-match"] === "string") {
      const inm = unwrapScopedIfNoneMatch(req.headers["if-none-match"]);
      if (inm) h["If-None-Match"] = inm;
    }
    return h;
  };

  const fetchWithHeaderTimeout = async (targetUrl, allowRange) => {
    const safeUrl = assertImmichOrigin(targetUrl);
    timedOut = false;
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error("upstream_timeout"));
    }, headerTimeoutMs);
    try {
      const r = await fetch(safeUrl, {
        method: "GET",
        headers: buildHeaders(allowRange),
        signal: controller.signal,
        redirect: "manual",
      });
      clearTimeout(timer);
      timer = null;
      return r;
    } catch (err) {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      throw err;
    }
  };

  try {
    upstream = await fetchWithHeaderTimeout(upstreamUrl, true);
    let fallbackUsed = null;

    if (upstream.status === 403 && options.fallbackUrl) {
      setOriginalCapabilityCached(apiKey, false);
      try { await upstream.body?.cancel(); } catch {}
      // Representation changed from original to fallback variant: never forward Range/If-Range
      // so a resumed download receives a full 200 rather than a corrupt 206 from a different file.
      upstream = await fetchWithHeaderTimeout(options.fallbackUrl, false);
      fallbackUsed = options.fallbackLabel || "fallback";
    }

    if (clientClosed) {
      try { await upstream.body?.cancel(); } catch {}
      upstream = null;
      return;
    }

    const abortIfBindingChanged = async () => {
      if (typeof options.verifyBeforeStream !== "function") return false;
      const check = options.verifyBeforeStream();
      if (check && check.ok) return false;
      if (activeReader) {
        try { controller.abort(new Error("immich_binding_changed")); } catch {}
        try { await activeReader.cancel(new Error("immich_binding_changed")); } catch {}
      } else {
        try { await upstream?.body?.cancel(); } catch {}
        upstream = null;
      }
      if (!res.headersSent && !res.writableEnded) {
        const status = (check && check.status) || 409;
        res.removeHeader("ETag");
        res.removeHeader("Content-Length");
        res.removeHeader("Content-Range");
        res.removeHeader("Accept-Ranges");
        res.removeHeader("Content-Disposition");
        res.removeHeader("X-FH-Thumb-Owner");
        res.removeHeader("X-FH-Thumb-Media-Rev");
        res.removeHeader("X-FH-Thumb-Revocable");
        res.set("Cache-Control", "private, no-store");
        res.set("Vary", "Cookie");
        res.set("Content-Type", "application/json; charset=utf-8");
        res.status(status).end(
          JSON.stringify({
            statusCode: status,
            error: (check && check.error) || "immich_binding_changed",
            message: (check && check.message) || "云相册绑定已变更，请重试",
          })
        );
      } else if (!res.destroyed && !res.writableEnded) {
        res.destroy();
      }
      return true;
    };

    if (upstream.status === 304) {
      if (await abortIfBindingChanged()) return;
      let rawEtag = upstream.headers.get("etag") || forwardedRawEtag;
      if (!rawEtag && !etagScopeHash && typeof req.headers["if-none-match"] === "string") {
        const candidate = req.headers["if-none-match"].replace(/[\r\n]/g, "").trim();
        if (/^(?:W\/)?"[^"\r\n]{1,200}"$/.test(candidate)) {
          rawEtag = candidate;
        }
      }
      const outEtag = wrapScopedEtag(rawEtag);
      try { await upstream.body?.cancel(); } catch {}
      upstream = null;
      if (outEtag) res.set("ETag", outEtag);
      res.set("Cache-Control", options.cacheControl || THUMB_CACHE_CONTROL);
      res.set("Vary", "Cookie");
      res.set("X-Content-Type-Options", "nosniff");
      if (options.thumbOwnerUserId) res.set("X-FH-Thumb-Owner", String(options.thumbOwnerUserId));
      if (options.thumbMediaRev) res.set("X-FH-Thumb-Media-Rev", String(options.thumbMediaRev));
      if (options.revocableThumb) res.set("X-FH-Thumb-Revocable", "1");
      res.status(304).end();
      return;
    }

    if (upstream.status >= 300 && upstream.status < 400) {
      try { await upstream.body?.cancel(); } catch {}
      upstream = null;
      res.set("Cache-Control", "private, no-store");
      res.set("Vary", "Cookie");
      res.status(502).json({ statusCode: 502, error: "immich_redirect_blocked", message: "云相册响应异常" });
      return;
    }

    if (upstream.status === 404) {
      try { await upstream.body?.cancel(); } catch {}
      upstream = null;
      res.set("Cache-Control", "private, no-store");
      res.set("Vary", "Cookie");
      res.status(404).json({ statusCode: 404, error: "asset_not_found", message: "未找到该媒体文件" });
      return;
    }

    if (upstream.status === 401 || upstream.status === 403) {
      try { await upstream.body?.cancel(); } catch {}
      upstream = null;
      res.set("Cache-Control", "private, no-store");
      res.set("Vary", "Cookie");
      res.status(502).json({ statusCode: 502, error: "immich_auth_failed", message: "云相册鉴权失败" });
      return;
    }

    if (upstream.status === 416) {
      const cr = upstream.headers.get("content-range");
      try { await upstream.body?.cancel(); } catch {}
      upstream = null;
      if (cr) res.set("Content-Range", cr);
      res.set("Vary", "Cookie");
      res.status(416).end();
      return;
    }

    if (upstream.status !== 200 && upstream.status !== 206) {
      try { await upstream.body?.cancel(); } catch {}
      upstream = null;
      res.set("Cache-Control", "private, no-store");
      res.set("Vary", "Cookie");
      res.status(502).json({ statusCode: 502, error: "immich_upstream_error", message: "云相册加载失败" });
      return;
    }

    // Node 22 undici fetch automatically decodes ONLY chains whose every coding is in this set.
    // Any unsupported coding or mixed chain (including "identity" in a chain or empty tokens) leaves
    // the body undecoded in undici; reject fail-closed rather than mislabeling encoded bytes as media.
    const NODE_FETCH_DECODED_CODINGS = new Set(["gzip", "x-gzip", "deflate", "br"]);
    const rawContentEncoding = (upstream.headers.get("content-encoding") || "").trim().toLowerCase();
    let encodingValid = true;
    let bodyTransformed = false;
    if (rawContentEncoding) {
      const codings = rawContentEncoding.split(",").map((c) => c.trim());
      if (codings.some((c) => !c)) {
        encodingValid = false;
      } else if (codings.length === 1 && codings[0] === "identity") {
        bodyTransformed = false;
      } else if (codings.every((c) => NODE_FETCH_DECODED_CODINGS.has(c))) {
        bodyTransformed = true;
      } else {
        encodingValid = false;
      }
    }
    if (!encodingValid) {
      try { await upstream.body?.cancel(); } catch {}
      upstream = null;
      res.set("Cache-Control", "private, no-store");
      res.set("Vary", "Cookie");
      res.status(502).json({
        statusCode: 502,
        error: "immich_unsupported_encoding",
        message: "云相册返回了不受支持的媒体压缩编码",
      });
      return;
    }
    if (bodyTransformed && upstream.status === 206) {
      try { await upstream.body?.cancel(); } catch {}
      upstream = null;
      res.set("Cache-Control", "private, no-store");
      res.set("Vary", "Cookie");
      res.status(502).json({
        statusCode: 502,
        error: "immich_encoding_mismatch",
        message: "云相册媒体编码异常，无法安全分段传输",
      });
      return;
    }

    const contentType = upstream.headers.get("content-type") || "application/octet-stream";
    const upstreamRawEtag = !bodyTransformed ? upstream.headers.get("etag") : null;
    const needsFallbackValidator = Boolean(
      options.fallbackContentEtag &&
        upstream.status === 200 &&
        !options.asAttachment &&
        !upstreamRawEtag
    );

    if (needsFallbackValidator) {
      const FALLBACK_ETAG_MAX_BYTES = 10 * 1024 * 1024;
      const declaredLen = parseInt(upstream.headers.get("content-length") || "", 10);
      if (!Number.isFinite(declaredLen) || declaredLen <= FALLBACK_ETAG_MAX_BYTES) {
        const chunks = [];
        let totalLen = 0;
        let overflowed = false;
        let streamCompleted = false;
        let idleTimer = null;
        const clearIdleTimer = () => {
          if (idleTimer) {
            clearTimeout(idleTimer);
            idleTimer = null;
          }
        };
        const reader = upstream.body ? upstream.body.getReader() : null;
        if (reader) {
          bodyHandedToReader = true;
          activeReader = reader;
          const armIdleTimer = () => {
            clearIdleTimer();
            idleTimer = setTimeout(() => {
              timedOut = true;
              controller.abort(new Error("upstream_body_timeout"));
              reader.cancel(new Error("upstream_body_timeout")).catch(() => {});
            }, bodyIdleTimeoutMs);
          };
          try {
            while (true) {
              if (clientClosed || res.destroyed) return;
              armIdleTimer();
              const { done, value } = await reader.read();
              clearIdleTimer();
              if (clientClosed || res.destroyed) return;
              if (await abortIfBindingChanged()) return;
              if (done) {
                streamCompleted = true;
                break;
              }
              if (value && value.byteLength > 0) {
                totalLen += value.byteLength;
                if (totalLen > FALLBACK_ETAG_MAX_BYTES) {
                  overflowed = true;
                  break;
                }
                chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
              }
            }
          } finally {
            clearIdleTimer();
            activeReader = null;
            if (!streamCompleted) {
              try { controller.abort(new Error("stream_incomplete")); } catch {}
              try { await reader.cancel(new Error("stream_incomplete")); } catch {}
            }
            try { reader.releaseLock(); } catch {}
          }
        }
        if (clientClosed || res.destroyed) return;
        if (!overflowed) {
          if (await abortIfBindingChanged()) return;
          const buf = Buffer.concat(chunks, totalLen);
          const digest = crypto
            .createHash("sha256")
            .update(contentType)
            .update("\0")
            .update(buf)
            .digest("base64url")
            .slice(0, 27);
          const fallbackEtag = etagScopeHash ? `W/"fh-${etagScopeHash}-b-${digest}"` : `W/"fh-b-${digest}"`;
          res.set("ETag", fallbackEtag);
          res.set("Cache-Control", options.cacheControl || "private, no-store");
          res.set("Vary", "Cookie");
          res.set("X-Content-Type-Options", "nosniff");
          if (options.thumbOwnerUserId) res.set("X-FH-Thumb-Owner", String(options.thumbOwnerUserId));
          if (options.thumbMediaRev) res.set("X-FH-Thumb-Media-Rev", String(options.thumbMediaRev));
          if (options.revocableThumb) res.set("X-FH-Thumb-Revocable", "1");
          if (options.forwardIfNoneMatch && matchesIfNoneMatch(req.headers["if-none-match"], fallbackEtag)) {
            res.status(304).end();
            return;
          }
          res.set("Content-Type", contentType);
          res.set("Content-Length", String(buf.byteLength));
          res.status(200);
          if (req.method === "HEAD") res.end();
          else res.end(buf);
          return;
        }
        // Oversized representation without upstream ETag -> fail closed with 502 instead of truncating
        res.set("Cache-Control", "private, no-store");
        res.set("Vary", "Cookie");
        res.status(502).json({ statusCode: 502, error: "immich_thumb_too_large", message: "缩略图体积过大" });
        return;
      }
    }

    if (await abortIfBindingChanged()) return;

    const commitDownstreamHeaders = () => {
      res.set("Content-Type", contentType);
      if (!bodyTransformed) {
        const contentLength = upstream.headers.get("content-length");
        if (contentLength) res.set("Content-Length", contentLength);
        const contentRange = upstream.headers.get("content-range");
        if (contentRange) res.set("Content-Range", contentRange);
        const acceptRanges = upstream.headers.get("accept-ranges");
        if (acceptRanges) {
          res.set("Accept-Ranges", acceptRanges);
        } else if (options.forwardRange) {
          res.set("Accept-Ranges", "bytes");
        }
        const rawEtag = upstream.headers.get("etag");
        const outEtag = wrapScopedEtag(rawEtag);
        if (outEtag) res.set("ETag", outEtag);
      }

      res.set("Cache-Control", options.cacheControl || "private, no-store");
      res.set("Vary", "Cookie");
      res.set("X-Content-Type-Options", "nosniff");
      if (options.thumbOwnerUserId) res.set("X-FH-Thumb-Owner", String(options.thumbOwnerUserId));
      if (options.thumbMediaRev) res.set("X-FH-Thumb-Media-Rev", String(options.thumbMediaRev));
      if (options.revocableThumb) res.set("X-FH-Thumb-Revocable", "1");

      if (options.asAttachment) {
        const upstreamDisp = upstream.headers.get("content-disposition");
        const parsedName = extractFilenameFromDisposition(upstreamDisp);
        const defaultExt = extFromContentType(contentType, options.mediaType === "video" ? "mp4" : "jpg");
        const fallbackFile = `photo-${options.assetId || "media"}.${defaultExt}`;
        const chosenName = fallbackUsed || options.explicitVariant ? fallbackFile : (parsedName || fallbackFile);
        res.set("Content-Disposition", buildAttachmentDisposition(chosenName));
        if (fallbackUsed) {
          res.set("X-Photo-Fallback", fallbackUsed);
          if (options.fallbackContentLocation) {
            res.set("Content-Location", options.fallbackContentLocation);
          }
        }
      }

      res.status(upstream.status);
    };

    if (req.method === "HEAD" || !upstream.body) {
      if (await abortIfBindingChanged()) return;
      commitDownstreamHeaders();
      try { await upstream.body?.cancel(); } catch {}
      upstream = null;
      res.end();
      return;
    }

    const reader = upstream.body.getReader();
    bodyHandedToReader = true;
    activeReader = reader;
    let streamCompleted = false;
    let headersCommitted = false;
    let idleTimer = null;
    const clearIdleTimer = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };
    const armIdleTimer = () => {
      clearIdleTimer();
      idleTimer = setTimeout(() => {
        timedOut = true;
        controller.abort(new Error("upstream_body_timeout"));
        reader.cancel(new Error("upstream_body_timeout")).catch(() => {});
      }, bodyIdleTimeoutMs);
    };

    try {
      while (true) {
        if (clientClosed || res.destroyed) {
          return;
        }
        armIdleTimer();
        const { done, value } = await reader.read();
        clearIdleTimer();
        if (clientClosed || res.destroyed) {
          return;
        }
        // R2-B06: Revalidate binding immediately before committing downstream headers & writing first bytes,
        // and abort/destroy an already-started stream if the binding was revoked mid-transfer.
        if (await abortIfBindingChanged()) {
          return;
        }
        if (done) {
          streamCompleted = true;
          if (!headersCommitted) {
            commitDownstreamHeaders();
            headersCommitted = true;
          }
          break;
        }
        if (value && value.byteLength > 0) {
          if (!headersCommitted) {
            commitDownstreamHeaders();
            headersCommitted = true;
          }
          const canContinue = res.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
          if (!canContinue) {
            await new Promise((resolve, reject) => {
              if (clientClosed || res.destroyed || res.writableEnded) {
                resolve();
                return;
              }
              let writeTimer = null;
              const cleanup = () => {
                if (writeTimer) {
                  clearTimeout(writeTimer);
                  writeTimer = null;
                }
                res.off("drain", onDrain);
                res.off("close", onClose);
                res.off("error", onErr);
              };
              const onDrain = () => { cleanup(); resolve(); };
              const onClose = () => { cleanup(); resolve(); };
              const onErr = (e) => { cleanup(); reject(e); };
              writeTimer = setTimeout(() => {
                cleanup();
                downstreamTimedOut = true;
                const err = new Error("downstream_write_timeout");
                err.code = "DOWNSTREAM_WRITE_TIMEOUT";
                controller.abort(err);
                reader.cancel(err).catch(() => {});
                reject(err);
              }, writeIdleTimeoutMs);
              res.once("drain", onDrain);
              res.once("close", onClose);
              res.once("error", onErr);
            });
            if (clientClosed || res.destroyed) {
              return;
            }
            if (await abortIfBindingChanged()) {
              return;
            }
          }
        }
      }
      if (!clientClosed && !res.destroyed && !res.writableEnded) {
        if (await abortIfBindingChanged()) {
          return;
        }
        res.end();
      }
    } finally {
      clearIdleTimer();
      activeReader = null;
      if (!streamCompleted) {
        try { controller.abort(new Error("stream_incomplete")); } catch {}
        try { await reader.cancel(new Error("stream_incomplete")); } catch {}
      }
      try { reader.releaseLock(); } catch {}
    }
  } catch (err) {
    if (
      !downstreamTimedOut &&
      (clientClosed ||
        err?.code === "ERR_STREAM_PREMATURE_CLOSE" ||
        (err?.name === "AbortError" && !timedOut))
    ) {
      return;
    }
    if (!res.headersSent) {
      res.set("Cache-Control", "private, no-store");
      res.set("Vary", "Cookie");
      if (timedOut) {
        res.status(504).json({ statusCode: 504, error: "immich_timeout", message: "云相册响应超时" });
      } else {
        res.status(502).json({ statusCode: 502, error: "immich_unreachable", message: "云相册服务暂时不可用" });
      }
    } else if (!res.destroyed && !res.writableEnded) {
      res.destroy();
    }
  } finally {
    if (timer) clearTimeout(timer);
    if (upstream && upstream.body && !bodyHandedToReader) {
      try { await upstream.body.cancel(); } catch {}
    }
    req.off("aborted", onClientClose);
    res.off("close", onClientClose);
  }
}

function extractApkVersion(name, shareName) {
  const m = (name || "").match(/v?(\d+\.\d+\.\d+)/i) || (shareName || "").match(/v?(\d+\.\d+\.\d+)/i) || (shareName || "").match(/v?(\d+\.\d+)/i);
  if (!m) return "0.0.0";
  const parts = m[1].split(".");
  while (parts.length < 3) parts.push("0");
  return parts.slice(0, 3).join(".");
}

const apkSha256Cache = new Map();

function computeFileSha256Cached(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, "r");
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    const cacheKey = `${filePath}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    const cached = apkSha256Cache.get(cacheKey);
    if (cached) return cached;
    const hasher = crypto.createHash("sha256");
    const buf = Buffer.allocUnsafe(65536);
    while (true) {
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
      if (bytesRead <= 0) break;
      hasher.update(buf.subarray(0, bytesRead));
    }
    const hash = hasher.digest("hex");
    if (apkSha256Cache.size >= 16) {
      apkSha256Cache.clear();
    }
    apkSha256Cache.set(cacheKey, hash);
    return hash;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function extractApkVersionCode(description) {
  const m = String(description || "").match(/\bversionCode\s*[:=]\s*([^\s,);]+)/i);
  if (!m) return null;
  const raw = m[1];
  if (!/^[1-9][0-9]*$/.test(raw)) return null;
  const code = Number(raw);
  return Number.isSafeInteger(code) && code > 0 && code <= 2147483647 ? code : null;
}

function extractDeclaredApkSha256(description) {
  const m = String(description || "").match(/\bsha256\s*[:=]\s*([^\s,);]+)/i);
  if (!m) return null;
  const raw = m[1].toLowerCase();
  return /^[0-9a-f]{64}$/.test(raw) ? raw : null;
}

function isSafePathSegment(val) {
  return typeof val === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(val);
}

app.get("/api/family/app/latest", (req, res) => {
  res.set("Cache-Control", "no-store");
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  }
  const shareId = process.env.ANDROID_APP_SHARE_ID || "orange-hub-android";
  if (!isSafePathSegment(shareId)) {
    return res.status(503).json({
      statusCode: 503,
      available: false,
      error: "invalid_app_share_id",
      message: "安装包分享配置异常",
    });
  }

  // Read share metadata, creator admin flag, files, and appUrl in one consistent read-only DB snapshot
  const snapshot = withPingvinDb((db) => {
    db.exec("BEGIN DEFERRED");
    try {
      const share = db
        .prepare(
          `SELECT s.id, s.createdAt, s.name, s.description, s.creatorId, s.expiration,
                  s.uploadLocked, u.id AS creatorUserId, u.isAdmin AS creatorIsAdmin,
                  typeof(u.isAdmin) AS creatorIsAdminType
           FROM Share s
           LEFT JOIN User u ON u.id = s.creatorId
           WHERE s.id = ? AND s.uploadLocked = 1`
        )
        .get(shareId);
      if (!share) {
        db.exec("COMMIT");
        return null;
      }
      const files = db
        .prepare("SELECT id, name, size, shareId FROM File WHERE shareId = ? ORDER BY name ASC")
        .all(share.id);
      const appUrlRow = db
        .prepare("SELECT value, defaultValue FROM Config WHERE category = 'general' AND name = 'appUrl'")
        .get();
      db.exec("COMMIT");
      return {
        share,
        files,
        appUrl: ((appUrlRow && (appUrlRow.value || appUrlRow.defaultValue)) || process.env.APP_URL || "").replace(/\/+$/, ""),
      };
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw err;
    }
  });

  if (!snapshot || isShareExpired(snapshot.share.expiration)) {
    return res.json({ available: false });
  }
  if (
    snapshot.share.creatorUserId == null ||
    !isCanonicalSqliteAdmin(snapshot.share.creatorIsAdmin, snapshot.share.creatorIsAdminType)
  ) {
    return res.status(403).json({
      statusCode: 403,
      available: false,
      error: "untrusted_app_share_creator",
      message: "安装包发布者未通过管理员校验",
    });
  }

  const apk = (snapshot.files || []).find((f) => getExt(f.name) === ".apk");
  if (!apk || !isSafePathSegment(apk.id)) {
    return res.json({ available: false });
  }

  const version = extractApkVersion(apk.name, snapshot.share.name);
  const versionCode = extractApkVersionCode(snapshot.share.description);
  const declaredSha256 = extractDeclaredApkSha256(snapshot.share.description);
  if (version === "0.0.0" || versionCode === null || !declaredSha256) {
    return res.status(503).json({
      statusCode: 503,
      available: false,
      error: "invalid_apk_metadata",
      message: "安装包版本或校验元数据缺失/无效，已中止分发",
    });
  }

  const apkDiskPath = path.join(PINGVIN_UPLOADS_DIR, snapshot.share.id, apk.id);
  const sha256 = computeFileSha256Cached(apkDiskPath);
  if (!sha256) {
    return res.status(503).json({
      statusCode: 503,
      available: false,
      error: "apk_file_unavailable",
      message: "安装包文件暂不可用，无法计算校验哈希",
    });
  }
  if (declaredSha256 !== sha256) {
    return res.status(503).json({
      statusCode: 503,
      available: false,
      error: "apk_checksum_mismatch",
      message: "安装包校验哈希不一致，已中止分发",
    });
  }

  return res.json({
    available: true,
    shareId: snapshot.share.id,
    version,
    versionCode,
    sha256,
    title: snapshot.share.name || snapshot.share.id,
    notes: snapshot.share.description || "",
    fileName: apk.name,
    fileSize: Number(apk.size || 0),
    updatedAt: Number(snapshot.share.createdAt || 0),
    downloadUrl: `/api/shares/${encodeURIComponent(snapshot.share.id)}/files/${encodeURIComponent(apk.id)}?download=true`,
    shareUrl: `${snapshot.appUrl}/s/${encodeURIComponent(snapshot.share.id)}`,
  });
});

app.use("/api/family/photos", (req, res, next) => {
  if (IMMICH_ENABLED) return next();
  res.set("Cache-Control", "no-store");
  if (req.method === "GET" && (req.path === "/config" || req.path === "/config/")) {
    const user = getAuthUser(req);
    if (!user) {
      return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
    }
    return res.json({
      enabled: false,
      photosUrl: "",
      backupReady: false,
      backupReadyReason: "immich_disabled",
      backupReadyMessage: "云相册模块未启用",
      missingPermissions: [],
      immichEmail: "",
      apiKey: "",
    });
  }
  return res.status(404).json({
    statusCode: 404,
    error: "immich_disabled",
    message: "云相册模块未启用",
  });
});

app.get("/api/family/photos/config", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "no-store");
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  }
  const row = getUserImmichKey(user);
  if (!row) {
    return res.json({
      photosUrl: PHOTOS_PUBLIC_URL,
      backupReady: false,
      backupReadyReason: "not_configured",
      backupReadyMessage: "",
      missingPermissions: [],
      immichEmail: "",
      apiKey: "",
    });
  }
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort(new Error("client_aborted"));
  };
  req.on("aborted", onClose);
  res.on("close", onClose);
  try {
    const probe = await verifyImmichKeyUserRead(
      row.api_key,
      row.immich_user_id,
      row.immich_email,
      controller.signal
    );
    if (res.writableEnded) return;
    if (!probe.ok) {
      return res.json({
        photosUrl: PHOTOS_PUBLIC_URL,
        backupReady: false,
        backupReadyReason: probe.reason,
        backupReadyMessage: probe.message,
        missingPermissions: probe.missingPermissions || [],
        immichEmail: "",
        apiKey: "",
      });
    }
    return res.json({
      photosUrl: PHOTOS_PUBLIC_URL,
      backupReady: true,
      backupReadyReason: "ok",
      backupReadyMessage: "",
      missingPermissions: [],
      immichEmail: row.immich_email,
      apiKey: row.api_key,
    });
  } finally {
    req.off("aborted", onClose);
    res.off("close", onClose);
  }
}));

app.put("/api/family/photos/binding", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "no-store");
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  }
  const rawKey = req.body && typeof req.body.apiKey === "string" ? req.body.apiKey.trim() : "";
  if (!rawKey || rawKey.length < 16 || rawKey.length > 256 || /[\s\u0000-\u001f\u007f]/.test(rawKey)) {
    return res.status(400).json({ statusCode: 400, error: "invalid_api_key", message: "请输入有效的 Immich API 密钥" });
  }

  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort(new Error("client_aborted"));
  };
  req.on("aborted", onClose);
  res.on("close", onClose);
  try {
    const probe = await verifyImmichKeyUserRead(rawKey, "", "", controller.signal);
    if (res.writableEnded) return;
    if (!probe.ok || !probe.serverId || !probe.serverEmail) {
      const status = probe.httpStatus === 401 || probe.httpStatus === 403 ? probe.httpStatus : 400;
      return res.status(status).json({
        statusCode: status,
        error: probe.reason || "immich_key_invalid",
        message: probe.message || "Immich 密钥校验失败，请确认密钥有效且包含 user.read 权限",
        missingPermissions: probe.missingPermissions || [],
      });
    }

    const otherBound = hubDb
      .prepare(
        "SELECT pingvin_user_id FROM immich_backup_keys WHERE immich_user_id = ? AND pingvin_user_id IS NOT NULL AND pingvin_user_id != ? LIMIT 1"
      )
      .get(probe.serverId, user.id);
    if (otherBound) {
      const stillLive = withPingvinDb((db) =>
        db.prepare("SELECT id FROM User WHERE id = ?").get(otherBound.pingvin_user_id)
      );
      if (stillLive) {
        return res.status(409).json({
          statusCode: 409,
          error: "immich_account_already_bound",
          message: "该 Immich 账号已绑定到其他家庭成员",
        });
      }
    }

    const now = Date.now();
    const loginEmail = String(user.email || user.id).trim().toLowerCase();
    const prevBoundRow = getUserImmichKeyRow(user);
    hubDb.exec("BEGIN IMMEDIATE");
    try {
      const existingByUid = hubDb
        .prepare("SELECT login_email FROM immich_backup_keys WHERE pingvin_user_id = ? LIMIT 1")
        .get(user.id);
      if (existingByUid) {
        hubDb
          .prepare(
            "UPDATE immich_backup_keys SET immich_user_id = ?, immich_email = ?, api_key = ?, updated_at = ? WHERE pingvin_user_id = ?"
          )
          .run(probe.serverId, probe.serverEmail, rawKey, now, user.id);
      } else {
        const existingByEmail = hubDb
          .prepare("SELECT login_email, pingvin_user_id FROM immich_backup_keys WHERE LOWER(login_email) = ? LIMIT 1")
          .get(loginEmail);
        if (existingByEmail) {
          const emailRowLiveOwner = existingByEmail.pingvin_user_id
            ? withPingvinDb((db) =>
                db.prepare("SELECT id FROM User WHERE id = ?").get(existingByEmail.pingvin_user_id)
              )
            : null;
          if (emailRowLiveOwner && existingByEmail.pingvin_user_id !== user.id) {
            hubDb.exec("ROLLBACK");
            return res.status(409).json({
              statusCode: 409,
              error: "email_binding_conflict",
              message: "绑定邮箱存在冲突，请联系管理员处理",
            });
          }
          hubDb
            .prepare(
              "UPDATE immich_backup_keys SET pingvin_user_id = ?, immich_user_id = ?, immich_email = ?, api_key = ?, updated_at = ? WHERE login_email = ?"
            )
            .run(user.id, probe.serverId, probe.serverEmail, rawKey, now, existingByEmail.login_email);
        } else {
          hubDb
            .prepare(
              "INSERT INTO immich_backup_keys (login_email, pingvin_user_id, immich_user_id, immich_email, api_key, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
            )
            .run(loginEmail, user.id, probe.serverId, probe.serverEmail, rawKey, now);
        }
      }
      hubDb.exec("COMMIT");
    } catch (dbErr) {
      try { hubDb.exec("ROLLBACK"); } catch {}
      throw dbErr;
    }

    bumpUserImmichBindingGen(user.id);
    if (typeof scheduleSubjectReviews?.purgeUser === "function") scheduleSubjectReviews.purgeUser(user.id);
    invalidateUserPhotosReadCache(user.id, {
      allUsersAlbums: true,
      mediaChanged: true,
      immichUserId: prevBoundRow && prevBoundRow.immich_user_id ? String(prevBoundRow.immich_user_id) : "",
    });
    return res.json({
      ok: true,
      backupReady: true,
      immichEmail: probe.serverEmail,
      immichUserId: probe.serverId,
      mediaRev: getUserMediaRev(user),
    });
  } finally {
    req.off("aborted", onClose);
    res.off("close", onClose);
  }
}));

app.delete("/api/family/photos/binding", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "no-store");
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  }
  const existingRow = getUserImmichKeyRow(user);
  const del = hubDb.prepare("DELETE FROM immich_backup_keys WHERE pingvin_user_id = ?").run(user.id);
  bumpUserImmichBindingGen(user.id);
  if (typeof scheduleSubjectReviews?.purgeUser === "function") scheduleSubjectReviews.purgeUser(user.id);
  invalidateUserPhotosReadCache(user.id, {
    allUsersAlbums: true,
    mediaChanged: true,
    immichUserId: existingRow && existingRow.immich_user_id ? String(existingRow.immich_user_id) : "",
  });
  return res.json({
    ok: true,
    unbound: Number((del && del.changes) || 0) > 0,
  });
}));

app.get("/api/family/photos/stats", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  res.set("Vary", "Cookie");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const force = parseRefreshBypassQuery(req, res);
  if (force === null) return;
  const unboundStats = { ready: false, images: 0, videos: 0, total: 0, usageBytes: 0, quotaBytes: null };
  const out = await hubReadCache.execute({
    scope: "photos:stats",
    userId: user.id,
    resolveAttempt: () => resolveLiveImmichBindingAttempt(user, "stats", unboundStats),
    bypassCache: force,
    req,
    res,
    producer: async (signal, _startRev, attemptState) => {
      const liveRow = attemptState && attemptState.row;
      if (!liveRow || !liveRow.api_key) {
        return { status: 200, cacheable: false, payload: unboundStats };
      }
      const [statObj, meObj] = await Promise.all([
        fetchImmichJson(`${IMMICH_INTERNAL_URL}/api/assets/statistics`, liveRow.api_key, signal, 8000).catch(() => null),
        fetchImmichJson(`${IMMICH_INTERNAL_URL}/api/users/me`, liveRow.api_key, signal, 8000).catch(() => null),
      ]);
      if (!statObj && !meObj) {
        return {
          status: 200,
          cacheable: false,
          payload: unboundStats,
        };
      }
      const degraded = !statObj || !meObj;
      const images = Number(statObj && statObj.images) || 0;
      const videos = Number(statObj && statObj.videos) || 0;
      const total = Number(statObj && statObj.total) || images + videos;
      const usageBytes = Number(meObj && meObj.quotaUsageInBytes) || 0;
      const quotaBytes = meObj && Number(meObj.quotaSizeInBytes) > 0 ? Number(meObj.quotaSizeInBytes) : null;
      const data = degraded
        ? { ready: true, degraded: true, images, videos, total, usageBytes, quotaBytes }
        : { ready: true, images, videos, total, usageBytes, quotaBytes };
      return { status: 200, cacheable: !degraded, payload: data };
    },
  });
  if (res.writableEnded) return;
  return res.status(out.status).json(out.payload);
}));

app.get("/api/family/photos/timeline", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  res.set("Vary", "Cookie");
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  }
  const unboundTimeline = {
    connected: false,
    immichEmail: "",
    canDownloadOriginal: false,
    totalCount: 0,
    buckets: [],
    loadedBuckets: [],
    nextBucket: null,
    nextOffset: 0,
    hasMore: false,
    truncated: false,
    items: [],
  };
  if (!getUserImmichKey(user)) {
    return res.json(unboundTimeline);
  }

  const bucketQ = getOptionalScalarQuery(req.query, "bucket");
  if (!bucketQ.ok) {
    return res.status(400).json({ statusCode: 400, error: "invalid_bucket", message: "无效的时间分组" });
  }
  const bucketParam = bucketQ.present ? bucketQ.value.trim() : "";
  if (bucketQ.present && !BUCKET_RE.test(bucketParam)) {
    return res.status(400).json({ statusCode: 400, error: "invalid_bucket", message: "无效的时间分组" });
  }

  const offsetQ = getOptionalScalarQuery(req.query, "offset");
  if (!offsetQ.ok) {
    return res.status(400).json({ statusCode: 400, error: "invalid_offset", message: "无效的分页偏移" });
  }
  let startOffset = 0;
  if (offsetQ.present) {
    const trimmedOffset = offsetQ.value.trim();
    if (!/^\d+$/.test(trimmedOffset)) {
      return res.status(400).json({ statusCode: 400, error: "invalid_offset", message: "无效的分页偏移" });
    }
    const parsedOffset = Number(trimmedOffset);
    if (!Number.isInteger(parsedOffset) || parsedOffset < 0 || parsedOffset > 1000000) {
      return res.status(400).json({ statusCode: 400, error: "invalid_offset", message: "分页偏移超出范围" });
    }
    if (parsedOffset > 0 && !bucketParam) {
      return res.status(400).json({ statusCode: 400, error: "invalid_offset", message: "指定偏移量时必须提供时间分组" });
    }
    startOffset = parsedOffset;
  }

  const limitQ = getOptionalScalarQuery(req.query, "limitBuckets");
  if (!limitQ.ok) {
    return res.status(400).json({ statusCode: 400, error: "invalid_limit", message: "无效的分页数量" });
  }
  let limitBuckets = bucketParam ? 1 : 3;
  if (limitQ.present) {
    const trimmedLimit = limitQ.value.trim();
    if (!/^\d+$/.test(trimmedLimit)) {
      return res.status(400).json({ statusCode: 400, error: "invalid_limit", message: "无效的分页数量" });
    }
    const parsedLimit = Number(trimmedLimit);
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 12) {
      return res.status(400).json({ statusCode: 400, error: "invalid_limit", message: "分页数量超出范围" });
    }
    limitBuckets = parsedLimit;
  }

  const filterQ = getOptionalScalarQuery(req.query, "filter");
  if (!filterQ.ok) {
    return res.status(400).json({ statusCode: 400, error: "invalid_filter", message: "无效的筛选类型" });
  }
  const filterParam = filterQ.present ? filterQ.value.trim().toLowerCase() : "all";
  if (!["all", "favorites", "archive", "trash"].includes(filterParam)) {
    return res.status(400).json({ statusCode: 400, error: "invalid_filter", message: "无效的筛选类型" });
  }

  const bypass = parseRefreshBypassQuery(req, res);
  if (bypass === null) return;

  const querySuffix = `f=${filterParam}&b=${bucketParam}&o=${startOffset}&l=${limitBuckets}`;

  try {
    const out = await hubReadCache.execute({
      scope: "photos:timeline",
      userId: user.id,
      resolveAttempt: () => resolveLiveImmichBindingAttempt(user, querySuffix, unboundTimeline),
      bypassCache: bypass,
      req,
      res,
      producer: async (signal, _startRev, attemptState) => {
        const liveRow = attemptState && attemptState.row;
        if (!liveRow || !liveRow.api_key) {
          return { status: 200, cacheable: false, payload: unboundTimeline };
        }
        const qs =
          filterParam === "trash"
            ? "isTrashed=true&withStacked=true&withPartners=false&order=desc"
            : filterParam === "archive"
            ? "visibility=archive&isTrashed=false&withStacked=true&withPartners=false&order=desc"
            : filterParam === "favorites"
            ? "visibility=timeline&isTrashed=false&isFavorite=true&withStacked=true&withPartners=false&order=desc"
            : "visibility=timeline&isTrashed=false&withStacked=true&withPartners=false&order=desc";
        const rawBuckets = await fetchImmichJson(
          `${IMMICH_INTERNAL_URL}/api/timeline/buckets?${qs}`,
          liveRow.api_key,
          signal,
          15000
        );

        if (!Array.isArray(rawBuckets)) {
          return {
            status: 502,
            cacheable: false,
            payload: {
              statusCode: 502,
              error: "immich_invalid_buckets",
              retryable: true,
              message: "云相册分组列表格式异常，请重试",
            },
          };
        }

        const buckets = [];
        const seenBucketIds = new Set();
        for (const b of rawBuckets) {
          if (!b || typeof b !== "object" || Array.isArray(b)) {
            return {
              status: 502,
              cacheable: false,
              payload: {
                statusCode: 502,
                error: "immich_invalid_buckets",
                retryable: true,
                message: "云相册分组结构异常，请重试",
              },
            };
          }
          if (typeof b.timeBucket !== "string" || !BUCKET_RE.test(b.timeBucket) || seenBucketIds.has(b.timeBucket)) {
            return {
              status: 502,
              cacheable: false,
              payload: {
                statusCode: 502,
                error: "immich_invalid_buckets",
                retryable: true,
                message: "云相册分组标识异常，请重试",
              },
            };
          }
          let parsedCount = -1;
          if (typeof b.count === "number") {
            if (Number.isSafeInteger(b.count) && b.count >= 0) parsedCount = b.count;
          } else if (typeof b.count === "string" && /^\d+$/.test(b.count.trim())) {
            const n = Number(b.count.trim());
            if (Number.isSafeInteger(n) && n >= 0) parsedCount = n;
          }
          if (parsedCount < 0) {
            return {
              status: 502,
              cacheable: false,
              payload: {
                statusCode: 502,
                error: "immich_invalid_buckets",
                retryable: true,
                message: "云相册分组计数异常，请重试",
              },
            };
          }
          seenBucketIds.add(b.timeBucket);
          buckets.push({
            timeBucket: b.timeBucket,
            count: parsedCount,
          });
        }
        const totalCount = buckets.reduce((sum, b) => sum + b.count, 0);

        let startIdx = 0;
        if (bucketParam) {
          startIdx = buckets.findIndex((b) => b.timeBucket === bucketParam);
          if (startIdx === -1) {
            return {
              status: 409,
              cacheable: false,
              payload: {
                statusCode: 409,
                error: "immich_cursor_bucket_missing",
                retryable: true,
                message: "云相册目标时间分组已变更，请重试或刷新相册",
              },
            };
          }
        }

        const slice = buckets.slice(startIdx, startIdx + limitBuckets);
        const loadedBuckets = [];
        const items = [];
        let truncated = false;
        let nextBucket = null;
        let nextOffset = 0;

        for (let i = 0; i < slice.length; i++) {
          if (signal.aborted) {
            const abortErr = new Error("client_aborted");
            abortErr.name = "AbortError";
            throw abortErr;
          }
          const remaining = PHOTOS_MAX_TIMELINE_ITEMS - items.length;
          if (remaining <= 0) {
            truncated = true;
            nextBucket = slice[i].timeBucket;
            nextOffset = 0;
            break;
          }
          const tb = slice[i].timeBucket;
          const bucketOffset = i === 0 ? startOffset : 0;
          const bucketData = await fetchImmichJson(
            `${IMMICH_INTERNAL_URL}/api/timeline/bucket?timeBucket=${encodeURIComponent(tb)}&${qs}`,
            liveRow.api_key,
            signal,
            15000
          );
          const bucketPayloadCheck = validateTimelineBucketPayload(bucketData);
          if (!bucketPayloadCheck.ok) {
            return {
              status: 502,
              cacheable: false,
              payload: {
                statusCode: 502,
                error: "immich_invalid_bucket_payload",
                retryable: true,
                message: "云相册分组数据格式异常，请重试",
              },
            };
          }
          const normalized = normalizeTimelineBucket(tb, bucketData, bucketOffset, remaining, liveRow.immich_user_id, {
            allowTrashed: filterParam === "trash",
          });
          for (let j = 0; j < normalized.items.length; j++) {
            items.push(normalized.items[j]);
          }
          if (normalized.hasMoreInBucket) {
            truncated = true;
            nextBucket = tb;
            nextOffset = normalized.nextOffset;
            break;
          }
          loadedBuckets.push(tb);
        }

        if (!nextBucket) {
          const nextIdx = startIdx + slice.length;
          if (nextIdx < buckets.length) {
            nextBucket = buckets[nextIdx].timeBucket;
            nextOffset = 0;
          }
        }

        let canDownloadOriginal = true;
        if (items.length > 0) {
          canDownloadOriginal = await detectImmichOriginalDownloadCapability(
            liveRow.api_key,
            items[0].id,
            signal
          );
          if (signal.aborted) {
            const abortErr = new Error("client_aborted");
            abortErr.name = "AbortError";
            throw abortErr;
          }
          if (!canDownloadOriginal) {
            for (let i = 0; i < items.length; i++) {
              const item = items[i];
              const typeParam = item.type === "VIDEO" ? "video" : "image";
              const variant = item.type === "VIDEO" ? "playback" : "preview";
              item.downloadVariant = variant;
              item.downloadUrl = `/api/family/photos/assets/${item.id}/download?type=${typeParam}&variant=${variant}`;
              item.downloadLabel = item.type === "VIDEO" ? "下载播放版" : "下载预览图";
            }
          }
        } else {
          const cachedCap = getOriginalCapabilityCached(liveRow.api_key);
          if (cachedCap !== null) canDownloadOriginal = cachedCap;
        }

        const hasMore = Boolean(nextBucket);
        if (!hasMore) {
          nextBucket = null;
          nextOffset = 0;
        }
        if (truncated && !hasMore) {
          return {
            status: 502,
            cacheable: false,
            payload: {
              statusCode: 502,
              error: "immich_cursor_inconsistent",
              message: "云相册分页游标不一致，请重试",
            },
          };
        }
        if (hasMore) {
          const validCursorShape =
            typeof nextBucket === "string" &&
            BUCKET_RE.test(nextBucket) &&
            Number.isSafeInteger(nextOffset) &&
            nextOffset >= 0 &&
            nextOffset <= 1000000;
          if (!validCursorShape) {
            return {
              status: 502,
              cacheable: false,
              payload: {
                statusCode: 502,
                error: "immich_cursor_invalid",
                message: "云相册分页游标格式异常，请重试",
              },
            };
          }
          const nextBucketIdx = buckets.findIndex((b) => b.timeBucket === nextBucket);
          if (nextBucketIdx === -1) {
            return {
              status: 502,
              cacheable: false,
              payload: {
                statusCode: 502,
                error: "immich_cursor_invalid",
                message: "云相册分页游标指向未知分组，请重试",
              },
            };
          }
          if (bucketParam) {
            if (nextBucket === bucketParam && nextOffset <= startOffset) {
              return {
                status: 502,
                cacheable: false,
                payload: {
                  statusCode: 502,
                  error: "immich_cursor_stalled",
                  message: "云相册分页游标未前进，请重试",
                },
              };
            }
            if (nextBucket !== bucketParam && nextBucketIdx <= startIdx) {
              return {
                status: 502,
                cacheable: false,
                payload: {
                  statusCode: 502,
                  error: "immich_cursor_regressed",
                  message: "云相册分页游标异常回退，请重试",
                },
              };
            }
          }
        } else if (buckets.length > 0) {
          const expectedTail = buckets.slice(startIdx).map((b) => b.timeBucket);
          if (
            loadedBuckets.length !== expectedTail.length ||
            !expectedTail.every((tb, idx) => loadedBuckets[idx] === tb)
          ) {
            return {
              status: 502,
              cacheable: false,
              payload: {
                statusCode: 502,
                error: "immich_cursor_inconsistent",
                retryable: true,
                message: "云相册分页覆盖不一致，请重试",
              },
            };
          }
        }

        return {
          status: 200,
          payload: {
            connected: true,
            immichEmail: liveRow.immich_email,
            canDownloadOriginal,
            totalCount,
            buckets,
            loadedBuckets,
            nextBucket,
            nextOffset,
            hasMore,
            truncated,
            items,
          },
        };
      },
    });
    if (res.writableEnded) return;
    return res.status(out.status).json(out.payload);
  } catch (err) {
    if (res.headersSent || res.writableEnded || (err && err.name === "AbortError" && req.aborted)) return;
    if (err && err.code === "IMMICH_AUTH") {
      return res.status(502).json({ statusCode: 502, error: "immich_auth_failed", message: "云相册鉴权失败" });
    }
    if (err && err.code === "IMMICH_TIMEOUT") {
      return res.status(504).json({ statusCode: 504, error: "immich_timeout", message: "云相册响应超时" });
    }
    if (err && err.code === "IMMICH_TOO_LARGE") {
      return res.status(502).json({ statusCode: 502, error: "immich_response_too_large", message: "云相册响应超出大小限制" });
    }
    if (err && err.code === "IMMICH_REDIRECT") {
      return res.status(502).json({ statusCode: 502, error: "immich_redirect_blocked", message: "云相册响应异常" });
    }
    return res.status(502).json({ statusCode: 502, error: "immich_unreachable", message: "云相册服务暂时不可用" });
  }
}));

function requirePhotoAssetContext(req, res) {
  const user = getAuthUser(req);
  if (!user) {
    res.set("Cache-Control", "private, no-store");
    res.set("Vary", "Cookie");
    res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
    return null;
  }
  const id = typeof req.params.id === "string" ? req.params.id : "";
  if (!UUID_RE.test(id)) {
    res.set("Cache-Control", "private, no-store");
    res.set("Vary", "Cookie");
    res.status(400).json({ statusCode: 400, error: "invalid_asset_id", message: "无效的媒体 ID" });
    return null;
  }
  const row = getUserImmichKey(user);
  if (!row || !row.api_key) {
    res.set("Cache-Control", "private, no-store");
    res.set("Vary", "Cookie");
    res.status(412).json({ statusCode: 412, error: "immich_not_configured", message: "当前账号未配置云相册" });
    return null;
  }
  return { user, id, row };
}

function parseMediaTypeQuery(req, res) {
  const typeQ = getOptionalScalarQuery(req.query, "type");
  if (!typeQ.ok) {
    res.set("Cache-Control", "private, no-store");
    res.set("Vary", "Cookie");
    res.status(400).json({ statusCode: 400, error: "invalid_media_type", message: "无效的媒体类型" });
    return null;
  }
  if (!typeQ.present) return "image";
  const val = typeQ.value.trim().toLowerCase();
  if (val !== "image" && val !== "video") {
    res.set("Cache-Control", "private, no-store");
    res.set("Vary", "Cookie");
    res.status(400).json({ statusCode: 400, error: "invalid_media_type", message: "无效的媒体类型" });
    return null;
  }
  return val;
}

async function assertOwnedPhotoAsset(req, res, ctx, opts) {
  const allowTrashed = Boolean(opts && opts.allowTrashed);
  const expectedOwner = String(ctx.row.immich_user_id || "").trim();
  if (!expectedOwner) {
    res.set("Cache-Control", "private, no-store");
    res.set("Vary", "Cookie");
    res.status(403).json({ statusCode: 403, error: "asset_not_owned", message: "无权访问该媒体文件" });
    return null;
  }
  const cached = getCachedOwnedAsset(expectedOwner, ctx.id);
  if (cached) {
    return cached;
  }

  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort(new Error("client_aborted"));
  };
  req.on("aborted", onClose);
  res.on("close", onClose);

  try {
    const meta = await fetchImmichJson(
      `${IMMICH_INTERNAL_URL}/api/assets/${ctx.id}`,
      ctx.row.api_key,
      controller.signal,
      10000
    );
    if (controller.signal.aborted || res.headersSent) return null;
    if (!meta || typeof meta !== "object") {
      res.set("Cache-Control", "private, no-store");
      res.set("Vary", "Cookie");
      res.status(502).json({ statusCode: 502, error: "immich_upstream_error", message: "云相册加载失败" });
      return null;
    }
    if (!allowTrashed && meta.isTrashed === true) {
      res.set("Cache-Control", "private, no-store");
      res.set("Vary", "Cookie");
      res.status(404).json({ statusCode: 404, error: "asset_not_found", message: "未找到该媒体文件" });
      return null;
    }
    const actualOwner = typeof meta.ownerId === "string" ? meta.ownerId.trim() : "";
    if (!actualOwner || actualOwner !== expectedOwner) {
      res.set("Cache-Control", "private, no-store");
      res.set("Vary", "Cookie");
      res.status(403).json({ statusCode: 403, error: "asset_not_owned", message: "仅可访问本人云相册媒体" });
      return null;
    }
    const ownedMeta = {
      ownerId: actualOwner,
      originalFileName: typeof meta.originalFileName === "string" ? meta.originalFileName : "",
    };
    setCachedOwnedAsset(expectedOwner, ctx.id, ownedMeta);
    return ownedMeta;
  } catch (err) {
    if (controller.signal.aborted || res.headersSent) return null;
    res.set("Cache-Control", "private, no-store");
    res.set("Vary", "Cookie");
    if (err && err.code === "IMMICH_NOT_FOUND") {
      res.status(404).json({ statusCode: 404, error: "asset_not_found", message: "未找到该媒体文件" });
      return null;
    }
    if (err && err.code === "IMMICH_AUTH") {
      res.status(502).json({ statusCode: 502, error: "immich_auth_failed", message: "云相册鉴权失败" });
      return null;
    }
    if (err && err.code === "IMMICH_TIMEOUT") {
      res.status(504).json({ statusCode: 504, error: "immich_timeout", message: "云相册响应超时" });
      return null;
    }
    if (err && err.code === "IMMICH_REDIRECT") {
      res.status(502).json({ statusCode: 502, error: "immich_redirect_blocked", message: "云相册响应异常" });
      return null;
    }
    if (err && err.code === "IMMICH_TOO_LARGE") {
      res.status(502).json({ statusCode: 502, error: "immich_response_too_large", message: "云相册响应超出大小限制" });
      return null;
    }
    res.status(502).json({ statusCode: 502, error: "immich_unreachable", message: "云相册服务暂时不可用" });
    return null;
  } finally {
    req.off("aborted", onClose);
    res.off("close", onClose);
  }
}

function normalizeImmichAlbumAsset(asset, albumId, expectedOwnerId) {
  if (!asset || typeof asset !== "object") return null;
  const id = String(asset.id || "").trim();
  if (!UUID_RE.test(id)) return null;
  if (asset.isTrashed === true) return null;
  const isVideo = String(asset.type || "").toUpperCase() === "VIDEO";
  const type = isVideo ? "VIDEO" : "IMAGE";
  const typeParam = isVideo ? "video" : "image";
  const exif = asset.exifInfo && typeof asset.exifInfo === "object" ? asset.exifInfo : {};
  const width = Number(exif.exifImageWidth) > 0 ? Math.round(Number(exif.exifImageWidth)) : 1000;
  const height = Number(exif.exifImageHeight) > 0 ? Math.round(Number(exif.exifImageHeight)) : 1000;
  const ratio = height > 0 ? Math.round((width / height) * 1000) / 1000 : 1;
  const durationMs = isVideo ? parseDurationMs(asset.duration) : null;
  const duration = isVideo ? formatDurationLabel(durationMs) : null;
  const fileCreatedAt = typeof asset.fileCreatedAt === "string" ? asset.fileCreatedAt : (asset.createdAt || "");
  const ext = isVideo ? "mp4" : "jpg";
  const filename = sanitizeDownloadFilename(asset.originalFileName || `photo-${id}.${ext}`, `photo-${id}.${ext}`);
  const isOwner = Boolean(expectedOwnerId && asset.ownerId && String(asset.ownerId).trim() === String(expectedOwnerId).trim());
  const albumQs = albumId ? `&albumId=${encodeURIComponent(albumId)}` : "";
  const thumbQs = albumId ? `?albumId=${encodeURIComponent(albumId)}` : "";
  if (isOwner) {
    setCachedOwnedAsset(String(expectedOwnerId).trim(), id, {
      originalFileName: typeof asset.originalFileName === "string" ? asset.originalFileName : "",
    });
  }
  return {
    id,
    bucket: fileCreatedAt ? fileCreatedAt.slice(0, 7) : "",
    type,
    fileCreatedAt,
    createdAt: typeof asset.createdAt === "string" ? asset.createdAt : fileCreatedAt,
    ratio,
    aspectRatio: ratio,
    width,
    height,
    durationMs,
    duration,
    isFavorite: Boolean(asset.isFavorite),
    isTrashed: false,
    city: typeof exif.city === "string" && exif.city ? exif.city : null,
    country: typeof exif.country === "string" && exif.country ? exif.country : null,
    filename,
    thumbUrl: `/api/family/photos/assets/${id}/thumbnail${thumbQs}`,
    viewUrl: `/api/family/photos/assets/${id}/view?type=${typeParam}${albumQs}`,
    downloadUrl: `/api/family/photos/assets/${id}/download?type=${typeParam}${albumQs}`,
    downloadVariant: "original",
    downloadLabel: "下载原件",
    isOwner,
  };
}

function strictNonEmptyId(v) {
  return typeof v === "string" ? v.trim() : "";
}

function parseAlbumOwnership(album, expectedOwnerId) {
  const expected = strictNonEmptyId(expectedOwnerId);
  const rawUsers = Array.isArray(album && album.albumUsers) ? album.albumUsers : [];
  const ownerEntry = rawUsers.find((u) => u && String(u.role || "").toLowerCase() === "owner");
  const ownerUser = (ownerEntry && ownerEntry.user) || (album && album.owner) || null;
  const ownerId = strictNonEmptyId(ownerUser && ownerUser.id) || strictNonEmptyId(album && album.ownerId);
  const ownerName = String((ownerUser && (ownerUser.name || ownerUser.email)) || "").trim();
  const isOwned = Boolean(expected && ownerId && ownerId === expected);
  const members = rawUsers
    .filter((u) => u && typeof u === "object" && u.user && typeof u.user === "object" && strictNonEmptyId(u.user.id) && String(u.role || "").toLowerCase() !== "owner")
    .map((u) => ({
      userId: strictNonEmptyId(u.user.id),
      name: String(u.user.name || u.user.email || "家庭成员"),
      email: String(u.user.email || ""),
      role: String(u.role || "").toLowerCase() === "editor" ? "editor" : "viewer",
    }));
  const myMember = members.find((m) => m.userId === expected);
  const role = isOwned ? "owner" : myMember ? myMember.role : "viewer";
  const isMember = isOwned || Boolean(myMember);
  const shared = Boolean((album && album.shared) || members.length > 0);
  return { ownerId, ownerName, isOwned, isMember, members, role, shared };
}

function normalizeAlbumTimelineBucketItems(bucketKey, raw, albumId, expectedOwnerId) {
  const out = [];
  if (!raw) return out;
  const expected = String(expectedOwnerId || "").trim();
  const pushRec = (rec) => {
    const id = String(rec.id || "").trim();
    if (!UUID_RE.test(id)) return;
    if (rec.isTrashed === true) return;
    const isVideo = typeof rec.isImage === "boolean" ? !rec.isImage : String(rec.type || "").toUpperCase() === "VIDEO";
    const type = isVideo ? "VIDEO" : "IMAGE";
    const typeParam = isVideo ? "video" : "image";
    const rawRatio = Number(rec.ratio);
    const ratio = Number.isFinite(rawRatio) && rawRatio > 0 ? Math.round(rawRatio * 1000) / 1000 : 1;
    const width = Number.isFinite(Number(rec.width)) && Number(rec.width) > 0 ? Math.round(Number(rec.width)) : Math.round(1000 * ratio);
    const height = Number.isFinite(Number(rec.height)) && Number(rec.height) > 0 ? Math.round(Number(rec.height)) : 1000;
    const durationMs = isVideo ? parseDurationMs(rec.duration) : null;
    const duration = isVideo ? formatDurationLabel(durationMs) : null;
    const fileCreatedAt = typeof rec.fileCreatedAt === "string" && rec.fileCreatedAt ? rec.fileCreatedAt : `${bucketKey}T00:00:00.000Z`;
    const createdAt = typeof rec.createdAt === "string" && rec.createdAt ? rec.createdAt : fileCreatedAt;
    const ext = isVideo ? "mp4" : "jpg";
    const filename = sanitizeDownloadFilename(rec.originalFileName || rec.filename || `photo-${id}.${ext}`, `photo-${id}.${ext}`);
    const recOwner = typeof rec.ownerId === "string" ? rec.ownerId.trim() : "";
    const isOwner = Boolean(expected && recOwner && recOwner === expected);
    if (isOwner) setCachedOwnedAsset(expected, id, { originalFileName: typeof rec.originalFileName === "string" ? rec.originalFileName : "" });
    const albumQs = albumId ? `&albumId=${encodeURIComponent(albumId)}` : "";
    const thumbQs = albumId ? `?albumId=${encodeURIComponent(albumId)}` : "";
    out.push({
      id,
      bucket: bucketKey,
      type,
      fileCreatedAt,
      createdAt,
      ratio,
      aspectRatio: ratio,
      width,
      height,
      durationMs,
      duration,
      isFavorite: Boolean(rec.isFavorite),
      isTrashed: false,
      city: typeof rec.city === "string" && rec.city ? rec.city : null,
      country: typeof rec.country === "string" && rec.country ? rec.country : null,
      filename,
      thumbUrl: `/api/family/photos/assets/${id}/thumbnail${thumbQs}`,
      viewUrl: `/api/family/photos/assets/${id}/view?type=${typeParam}${albumQs}`,
      downloadUrl: `/api/family/photos/assets/${id}/download?type=${typeParam}${albumQs}`,
      downloadVariant: "original",
      downloadLabel: "下载原件",
      isOwner,
    });
  };
  if (Array.isArray(raw)) {
    for (const obj of raw) if (obj && typeof obj === "object") pushRec(obj);
  } else if (typeof raw === "object" && Array.isArray(raw.id)) {
    for (let i = 0; i < raw.id.length; i++) {
      pushRec({
        id: raw.id[i],
        ownerId: Array.isArray(raw.ownerId) ? raw.ownerId[i] : null,
        isImage: Array.isArray(raw.isImage) ? raw.isImage[i] : true,
        isTrashed: Array.isArray(raw.isTrashed) ? raw.isTrashed[i] : false,
        fileCreatedAt: Array.isArray(raw.fileCreatedAt) ? raw.fileCreatedAt[i] : null,
        createdAt: Array.isArray(raw.createdAt) ? raw.createdAt[i] : null,
        ratio: Array.isArray(raw.ratio) ? raw.ratio[i] : 1,
        width: Array.isArray(raw.width) ? raw.width[i] : null,
        height: Array.isArray(raw.height) ? raw.height[i] : null,
        duration: Array.isArray(raw.duration) ? raw.duration[i] : null,
        isFavorite: Array.isArray(raw.isFavorite) ? raw.isFavorite[i] : false,
        city: Array.isArray(raw.city) ? raw.city[i] : null,
        country: Array.isArray(raw.country) ? raw.country[i] : null,
        originalFileName: Array.isArray(raw.originalFileName) ? raw.originalFileName[i] : null,
      });
    }
  }
  return out;
}

async function assertPhotoAssetAccess(req, res, ctx, opts) {
  const allowTrashed = Boolean(opts && opts.allowTrashed);
  const albumIdQ = getOptionalScalarQuery(req.query, "albumId");
  if (!albumIdQ.ok) {
    res.set("Cache-Control", "private, no-store");
    res.set("Vary", "Cookie");
    res.status(400).json({ statusCode: 400, error: "invalid_album_id", message: "无效的相册 ID" });
    return null;
  }
  const albumId = albumIdQ.present ? albumIdQ.value.trim() : "";
  if (albumId) {
    if (!UUID_RE.test(albumId)) {
      res.set("Cache-Control", "private, no-store");
      res.set("Vary", "Cookie");
      res.status(400).json({ statusCode: 400, error: "invalid_album_id", message: "无效的相册 ID" });
      return null;
    }
    const expectedOwner = typeof ctx.row.immich_user_id === "string" ? ctx.row.immich_user_id.trim() : "";
    try {
      const album = await fetchImmichJson(
        `${IMMICH_INTERNAL_URL}/api/albums/${albumId}`,
        ctx.row.api_key,
        undefined,
        10000
      );
      const ownership = parseAlbumOwnership(album, expectedOwner);
      let hasAsset =
        album &&
        (String(album.albumThumbnailAssetId || "").trim() === ctx.id ||
          (Array.isArray(album.assets) && album.assets.some((a) => a && String(a.id || "").trim() === ctx.id)));
      if (ownership.isMember && !hasAsset) {
        // Immich v3 omits album.assets on GET /api/albums/:id; verify membership via timeline buckets for this album
        const buckets = await fetchImmichJson(
          `${IMMICH_INTERNAL_URL}/api/timeline/buckets?albumId=${encodeURIComponent(albumId)}&order=desc`,
          ctx.row.api_key,
          undefined,
          10000
        ).catch(() => []);
        for (const b of (Array.isArray(buckets) ? buckets : []).slice(0, 24)) {
          if (!b || !b.timeBucket) continue;
          const bData = await fetchImmichJson(
            `${IMMICH_INTERNAL_URL}/api/timeline/bucket?albumId=${encodeURIComponent(albumId)}&timeBucket=${encodeURIComponent(b.timeBucket)}&order=desc`,
            ctx.row.api_key,
            undefined,
            10000
          ).catch(() => null);
          const ids = bData && Array.isArray(bData.id) ? bData.id : [];
          if (ids.includes(ctx.id)) {
            hasAsset = true;
            break;
          }
        }
      }
      if (ownership.isMember && hasAsset) {
        return { ownerId: expectedOwner, viaAlbumId: albumId };
      }
      res.set("Cache-Control", "private, no-store");
      res.set("Vary", "Cookie");
      res.status(403).json({ statusCode: 403, error: "album_asset_forbidden", message: "无权访问该相册照片" });
      return null;
    } catch (_err) {
      res.set("Cache-Control", "private, no-store");
      res.set("Vary", "Cookie");
      res.status(403).json({ statusCode: 403, error: "album_asset_forbidden", message: "无权访问该相册照片" });
      return null;
    }
  }
  return assertOwnedPhotoAsset(req, res, ctx, { allowTrashed });
}

app.get("/api/family/photos/assets/:id/thumbnail", asyncHandler(async (req, res) => {
  const ctx = requirePhotoAssetContext(req, res);
  if (!ctx) return;
  const bindingSnap = captureImmichBindingSnapshot(ctx.user, ctx.row);
  if (!bindingSnap) {
    res.set("Cache-Control", "private, no-store");
    res.set("Vary", "Cookie");
    return res.status(412).json({ statusCode: 412, error: "immich_not_configured", message: "当前账号未配置云相册" });
  }
  const allowTrashed = req.query && String(req.query.trashed || "") === "1";
  const allowed = await assertPhotoAssetAccess(req, res, ctx, { allowTrashed });
  if (!allowed) return;
  const postAuthCheck = verifyImmichBindingSnapshot(ctx.user, bindingSnap);
  if (!postAuthCheck.ok) {
    res.set("Cache-Control", "private, no-store");
    res.set("Vary", "Cookie");
    return res.status(postAuthCheck.status).json({
      statusCode: postAuthCheck.status,
      error: postAuthCheck.error,
      message: postAuthCheck.message,
    });
  }
  const isRevocable = Boolean(allowed && allowed.viaAlbumId);
  const mediaRev = bindingSnap.mediaRev;
  const reqMr = req.query && typeof req.query.mr === "string" ? req.query.mr.trim() : "";
  const isStaleRevision = Boolean(reqMr && mediaRev && reqMr !== mediaRev);
  const etagScope = isRevocable
    ? `${ctx.user.id}:${ctx.row.immich_user_id}:${mediaRev}:album:${allowed.viaAlbumId}:${ctx.id}`
    : `${ctx.user.id}:${ctx.row.immich_user_id}:${mediaRev}:owned:${ctx.id}`;
  await streamImmichResponse(
    req,
    res,
    `${IMMICH_INTERNAL_URL}/api/assets/${ctx.id}/thumbnail?size=thumbnail`,
    ctx.row.api_key,
    {
      forwardIfNoneMatch: true,
      fallbackContentEtag: true,
      headerTimeoutMs: 15000,
      cacheControl: isRevocable || isStaleRevision ? REVOCABLE_THUMB_CACHE_CONTROL : THUMB_CACHE_CONTROL,
      thumbOwnerUserId: ctx.user.id,
      thumbMediaRev: mediaRev,
      revocableThumb: isRevocable,
      etagScope,
      verifyBeforeStream: () => verifyImmichBindingSnapshot(ctx.user, bindingSnap),
    }
  );
}));

app.get("/api/family/photos/assets/:id/view", asyncHandler(async (req, res) => {
  const ctx = requirePhotoAssetContext(req, res);
  if (!ctx) return;
  const bindingSnap = captureImmichBindingSnapshot(ctx.user, ctx.row);
  if (!bindingSnap) {
    res.set("Cache-Control", "private, no-store");
    res.set("Vary", "Cookie");
    return res.status(412).json({ statusCode: 412, error: "immich_not_configured", message: "当前账号未配置云相册" });
  }
  const mediaType = parseMediaTypeQuery(req, res);
  if (!mediaType) return;
  const allowTrashed = req.query && String(req.query.trashed || "") === "1";
  const allowed = await assertPhotoAssetAccess(req, res, ctx, { allowTrashed });
  if (!allowed) return;
  const postAuthCheck = verifyImmichBindingSnapshot(ctx.user, bindingSnap);
  if (!postAuthCheck.ok) {
    res.set("Cache-Control", "private, no-store");
    res.set("Vary", "Cookie");
    return res.status(postAuthCheck.status).json({
      statusCode: postAuthCheck.status,
      error: postAuthCheck.error,
      message: postAuthCheck.message,
    });
  }
  const isRevocable = Boolean(allowed && allowed.viaAlbumId);
  const mediaRev = bindingSnap.mediaRev;
  const reqMr = req.query && typeof req.query.mr === "string" ? req.query.mr.trim() : "";
  const isStaleRevision = Boolean(reqMr && mediaRev && reqMr !== mediaRev);
  const etagScope = isRevocable
    ? `${ctx.user.id}:${ctx.row.immich_user_id}:${mediaRev}:album-view:${allowed.viaAlbumId}:${ctx.id}:${mediaType}`
    : `${ctx.user.id}:${ctx.row.immich_user_id}:${mediaRev}:owned-view:${ctx.id}:${mediaType}`;
  const upstreamUrl =
    mediaType === "video"
      ? `${IMMICH_INTERNAL_URL}/api/assets/${ctx.id}/video/playback`
      : `${IMMICH_INTERNAL_URL}/api/assets/${ctx.id}/thumbnail?size=preview`;
  await streamImmichResponse(req, res, upstreamUrl, ctx.row.api_key, {
    forwardRange: true,
    forwardIfNoneMatch: mediaType !== "video",
    fallbackContentEtag: mediaType !== "video",
    headerTimeoutMs: mediaType === "video" ? 30000 : 15000,
    cacheControl:
      mediaType === "video"
        ? isRevocable || isStaleRevision
          ? REVOCABLE_THUMB_CACHE_CONTROL
          : "private, max-age=3600"
        : isRevocable || isStaleRevision
        ? REVOCABLE_THUMB_CACHE_CONTROL
        : THUMB_CACHE_CONTROL,
    thumbOwnerUserId: ctx.user.id,
    thumbMediaRev: mediaRev,
    revocableThumb: isRevocable,
    etagScope: mediaType !== "video" ? etagScope : "",
    verifyBeforeStream: () => verifyImmichBindingSnapshot(ctx.user, bindingSnap),
  });
}));

app.get("/api/family/photos/assets/:id/download", asyncHandler(async (req, res) => {
  const ctx = requirePhotoAssetContext(req, res);
  if (!ctx) return;
  const bindingSnap = captureImmichBindingSnapshot(ctx.user, ctx.row);
  if (!bindingSnap) {
    res.set("Cache-Control", "private, no-store");
    res.set("Vary", "Cookie");
    return res.status(412).json({ statusCode: 412, error: "immich_not_configured", message: "当前账号未配置云相册" });
  }
  const mediaType = parseMediaTypeQuery(req, res);
  if (!mediaType) return;

  const variantQ = getOptionalScalarQuery(req.query, "variant");
  if (!variantQ.ok) {
    res.set("Cache-Control", "private, no-store");
    res.set("Vary", "Cookie");
    return res.status(400).json({ statusCode: 400, error: "invalid_variant", message: "无效的下载版本" });
  }
  const variant = variantQ.present ? variantQ.value.trim().toLowerCase() : "original";
  const expectedFallbackLabel = mediaType === "video" ? "playback" : "preview";
  if (variant !== "original" && variant !== expectedFallbackLabel) {
    res.set("Cache-Control", "private, no-store");
    res.set("Vary", "Cookie");
    return res.status(400).json({ statusCode: 400, error: "invalid_variant", message: "无效的下载版本" });
  }

  const allowTrashed = req.query && String(req.query.trashed || "") === "1";
  const allowed = await assertPhotoAssetAccess(req, res, ctx, { allowTrashed });
  if (!allowed) return;
  const postAuthCheck = verifyImmichBindingSnapshot(ctx.user, bindingSnap);
  if (!postAuthCheck.ok) {
    res.set("Cache-Control", "private, no-store");
    res.set("Vary", "Cookie");
    return res.status(postAuthCheck.status).json({
      statusCode: postAuthCheck.status,
      error: postAuthCheck.error,
      message: postAuthCheck.message,
    });
  }

  const fallbackUrl =
    mediaType === "video"
      ? `${IMMICH_INTERNAL_URL}/api/assets/${ctx.id}/video/playback`
      : `${IMMICH_INTERNAL_URL}/api/assets/${ctx.id}/thumbnail?size=preview`;

  if (variant === expectedFallbackLabel) {
    await streamImmichResponse(req, res, fallbackUrl, ctx.row.api_key, {
      forwardRange: true,
      headerTimeoutMs: 30000,
      cacheControl: "private, no-store",
      asAttachment: true,
      explicitVariant: true,
      assetId: ctx.id,
      mediaType,
      verifyBeforeStream: () => verifyImmichBindingSnapshot(ctx.user, bindingSnap),
    });
    return;
  }

  await streamImmichResponse(
    req,
    res,
    `${IMMICH_INTERNAL_URL}/api/assets/${ctx.id}/original`,
    ctx.row.api_key,
    {
      forwardRange: true,
      headerTimeoutMs: 30000,
      cacheControl: "private, no-store",
      asAttachment: true,
      assetId: ctx.id,
      mediaType,
      fallbackUrl,
      fallbackLabel: expectedFallbackLabel,
      fallbackContentLocation: `/api/family/photos/assets/${ctx.id}/download?type=${mediaType}&variant=${expectedFallbackLabel}`,
      verifyBeforeStream: () => verifyImmichBindingSnapshot(ctx.user, bindingSnap),
    }
  );
}));

const photoArchiveTickets = new Map(); // ticket -> { userId, immichUserId, apiKey, assetIds, fileName, expiresAt }
const PHOTO_ARCHIVE_TICKET_TTL_MS = 5 * 60 * 1000;

function prunePhotoArchiveTickets() {
  const now = Date.now();
  for (const [k, v] of photoArchiveTickets.entries()) {
    if (!v || now >= v.expiresAt) photoArchiveTickets.delete(k);
  }
  while (photoArchiveTickets.size > 64) {
    const oldest = photoArchiveTickets.keys().next().value;
    if (!oldest) break;
    photoArchiveTickets.delete(oldest);
  }
}

app.post("/api/family/photos/download-archive", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  res.set("Vary", "Cookie");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const row = getUserImmichKeyRow(user);
  if (!row || !row.api_key) {
    return res.status(400).json({ statusCode: 400, error: "immich_not_linked", message: "当前账号尚未绑定云相册" });
  }
  const rawIds = req.body && Array.isArray(req.body.assetIds) ? req.body.assetIds : [];
  const assetIds = [...new Set(rawIds.map((x) => String(x || "").trim()).filter((x) => UUID_RE.test(x)))];
  if (assetIds.length === 0) {
    return res.status(400).json({ statusCode: 400, error: "invalid_ids", message: "请先选择要下载的照片或视频" });
  }
  if (assetIds.length > 200) {
    return res.status(400).json({ statusCode: 400, error: "too_many_ids", message: "单次最多打包下载 200 项，请分批选择" });
  }

  prunePhotoArchiveTickets();
  const ticket = crypto.randomBytes(16).toString("hex");
  const now = new Date();
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
    "-",
    String(now.getHours()).padStart(2, "0"),
    String(now.getMinutes()).padStart(2, "0"),
  ].join("");
  const fileName = `MikanHub-Photos-${stamp}-${assetIds.length}items.zip`;
  photoArchiveTickets.set(ticket, {
    userId: String(user.id),
    immichUserId: String(row.immich_user_id || "").trim(),
    apiKey: row.api_key,
    assetIds,
    fileName,
    expiresAt: Date.now() + PHOTO_ARCHIVE_TICKET_TTL_MS,
  });
  return res.json({
    ok: true,
    ticket,
    count: assetIds.length,
    fileName,
    downloadUrl: `/api/family/photos/download-archive/${ticket}`,
  });
}));

app.get("/api/family/photos/download-archive/:ticket", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  res.set("Vary", "Cookie");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const ticket = String(req.params.ticket || "").trim();
  if (!/^[a-f0-9]{32}$/.test(ticket)) {
    return res.status(400).json({ statusCode: 400, error: "invalid_ticket", message: "无效的下载凭证" });
  }
  prunePhotoArchiveTickets();
  const entry = photoArchiveTickets.get(ticket);
  if (!entry) {
    return res.status(404).json({ statusCode: 404, error: "ticket_expired", message: "下载链接已过期，请重新选择下载" });
  }
  if (entry.userId !== String(user.id)) {
    return res.status(403).json({ statusCode: 403, error: "forbidden_ticket", message: "无权使用此下载链接" });
  }

  const controller = new AbortController();
  const onAbort = () => {
    if (!res.writableEnded) controller.abort(new Error("client_aborted"));
  };
  req.on("aborted", onAbort);
  res.on("close", onAbort);

  const headerTimer = setTimeout(() => controller.abort(new Error("upstream_header_timeout")), 60000);
  try {
    const upstream = await fetch(`${IMMICH_INTERNAL_URL}/api/download/archive`, {
      method: "POST",
      headers: {
        "x-api-key": entry.apiKey,
        "Content-Type": "application/json",
        Accept: "application/octet-stream, application/zip, */*",
      },
      body: JSON.stringify({ assetIds: entry.assetIds }),
      redirect: "manual",
      signal: controller.signal,
    });
    clearTimeout(headerTimer);
    if (upstream.status >= 300 && upstream.status < 400) {
      return res.status(502).json({ statusCode: 502, error: "immich_redirect_blocked", message: "上游重定向已拦截" });
    }
    if (!upstream.ok || !upstream.body) {
      const errTxt = await upstream.text().catch(() => "");
      return res.status(upstream.status >= 400 ? upstream.status : 502).json({
        statusCode: upstream.status >= 400 ? upstream.status : 502,
        error: "immich_archive_failed",
        message: errTxt.slice(0, 160) || "打包下载原件失败",
      });
    }

    res.status(200);
    res.set("Content-Type", "application/zip");
    res.set("Content-Disposition", `attachment; filename="${entry.fileName}"`);
    res.set("X-Content-Type-Options", "nosniff");
    const cl = upstream.headers.get("content-length");
    if (cl && /^\d+$/.test(cl)) res.set("Content-Length", cl);

    const reader = upstream.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (res.destroyed || res.writableEnded) {
        await reader.cancel().catch(() => {});
        break;
      }
      if (!res.write(Buffer.from(value))) {
        await new Promise((resolve) => res.once("drain", resolve));
      }
    }
    if (!res.writableEnded) res.end();
  } catch (err) {
    clearTimeout(headerTimer);
    if (!res.headersSent) {
      const aborted = controller.signal.aborted && String(controller.signal.reason || "").includes("client_aborted");
      if (!aborted) {
        return res.status(502).json({ statusCode: 502, error: "immich_archive_error", message: `打包下载失败：${err.message}` });
      }
    } else if (!res.writableEnded) {
      res.end();
    }
  } finally {
    req.off("aborted", onAbort);
    res.off("close", onAbort);
  }
}));

app.get("/api/family/photos/assets/:id/info", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  res.set("Vary", "Cookie");
  const ctx = requirePhotoAssetContext(req, res);
  if (!ctx) return;
  const allowTrashed = req.query && String(req.query.trashed || "") === "1";
  const allowed = await assertPhotoAssetAccess(req, res, ctx, { allowTrashed });
  if (!allowed) return;
  try {
    const meta = await fetchImmichJson(`${IMMICH_INTERNAL_URL}/api/assets/${ctx.id}`, ctx.row.api_key, undefined, 10000);
    const exif = (meta && meta.exifInfo) || {};
    const expectedOwner = typeof ctx.row.immich_user_id === "string" ? ctx.row.immich_user_id.trim() : "";
    return res.json({
      id: meta.id,
      type: meta.type || "IMAGE",
      originalFileName: meta.originalFileName || "",
      fileCreatedAt: meta.fileCreatedAt || meta.createdAt || "",
      isFavorite: Boolean(meta.isFavorite),
      isArchived: meta.visibility === "archive" || Boolean(meta.isArchived),
      isTrashed: Boolean(meta.isTrashed),
      duration: meta.duration || null,
      isOwner: Boolean(expectedOwner && String(meta.ownerId || "").trim() === expectedOwner),
      exif: {
        fileSizeInByte: Number(exif.fileSizeInByte || 0),
        width: Number(exif.exifImageWidth || 0),
        height: Number(exif.exifImageHeight || 0),
        make: exif.make || "",
        model: exif.model || "",
        lensModel: exif.lensModel || "",
        fNumber: exif.fNumber ?? null,
        exposureTime: exif.exposureTime || "",
        iso: exif.iso ?? null,
        focalLength: exif.focalLength ?? null,
        city: exif.city || "",
        state: exif.state || "",
        country: exif.country || "",
        latitude: exif.latitude ?? null,
        longitude: exif.longitude ?? null,
        description: exif.description || "",
      },
    });
  } catch (err) {
    return res.status(502).json({ statusCode: 502, error: "immich_info_failed", message: `读取照片信息失败：${err.message}` });
  }
}));

app.put("/api/family/photos/assets/bulk", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  res.set("Vary", "Cookie");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const row = getUserImmichKey(user);
  if (!row || !row.api_key) return res.status(400).json({ statusCode: 400, error: "immich_not_linked", message: "当前账号尚未绑定云相册" });
  const rawIds = req.body && Array.isArray(req.body.ids) ? req.body.ids : [];
  const ids = [...new Set(rawIds.map((x) => String(x || "").trim()).filter((x) => UUID_RE.test(x)))].slice(0, 500);
  if (ids.length === 0) return res.status(400).json({ statusCode: 400, error: "invalid_ids", message: "请选择至少一张照片" });
  const payload = { ids };
  if (typeof req.body.isFavorite === "boolean") payload.isFavorite = req.body.isFavorite;
  if (req.body.visibility === "archive" || req.body.visibility === "timeline") payload.visibility = req.body.visibility;
  if (Object.keys(payload).length <= 1) {
    return res.status(400).json({ statusCode: 400, error: "empty_update", message: "请指定要更新的属性" });
  }
  try {
    const r = await fetchImmichNoRedirect(`${IMMICH_INTERNAL_URL}/api/assets`, row.api_key, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      timeoutMs: 20000,
    });
    if (!r.ok && r.status !== 204) {
      const b = await r.json().catch(() => ({}));
      return res.status(502).json({ statusCode: 502, error: "immich_update_failed", message: b.message || `更新失败 (${r.status})` });
    }
    invalidateUserPhotosReadCache(user.id);
    return res.json({ ok: true, count: ids.length });
  } catch (err) {
    return res.status(502).json({ statusCode: 502, error: "immich_unreachable", message: `更新失败：${err.message}` });
  }
}));

const PHOTO_BULK_DELETE_MAX_IDS = 500;

// 删除防回传：删除前读取指纹，按删除结果写入本人黑名单；任何缺失都记日志，不阻断删除本身。
async function prepareDeleteTombstones(user, row, ids) {
  const total = Array.isArray(ids) ? ids.length : 0;
  let lookup = { entries: [], missing: [] };
  try {
    lookup = await deleteTombstones.lookupChecksums({
      ids,
      owner: String((row && row.immich_user_id) || "").trim(),
      lookup: (id) => fetchImmichJson(`${IMMICH_INTERNAL_URL}/api/assets/${id}`, row.api_key, undefined, 5000),
    });
  } catch (err) {
    console.warn(`[delete-tombstone] user=${user.id} 读取指纹失败 (${total} 项): ${err && err.message}`);
  }
  if (lookup.missing.length > 0) {
    const reasons = {};
    for (const m of lookup.missing) reasons[m.reason] = (reasons[m.reason] || 0) + 1;
    console.warn(`[delete-tombstone] user=${user.id} 未取得 ${lookup.missing.length}/${total} 项指纹 ${JSON.stringify(reasons)}`);
  }
  const known = new Map(lookup.entries.map((x) => [x.assetId, x]));
  return {
    // 三态：明确成功 → 只记确认删除的成员；明确失败 → 不调用；结果未知（单张/批量删除超时）→ 调用方传全部请求 ID 保守记录。
    // 返回 { recorded, missing, failed }：missing 为应记录但未取得指纹的项，failed 为写库失败的项，均如实透出给前端。
    commit(assetIds) {
      const wanted = [...new Set((Array.isArray(assetIds) ? assetIds : []).map((x) => String(x).trim().toLowerCase()))];
      const rows = wanted.map((id) => known.get(id)).filter(Boolean);
      const status = { recorded: 0, missing: wanted.length - rows.length, failed: 0 };
      if (rows.length === 0) return status;
      try {
        status.recorded = deleteTombstones.record(hubDb, user.id, rows);
      } catch (err) {
        status.failed = rows.length;
        console.error(`[delete-tombstone] user=${user.id} 写入 ${rows.length} 项失败: ${err && err.message}`);
      }
      return status;
    },
  };
}

// 全部恢复后的自愈核对（可续跑）：遍历本人全部记录，未完成时返回 cursor/remaining/unresolved。
async function reconcileUserTombstones(user, row, afterRowId) {
  const out = await deleteTombstones.reconcileRestored({
    db: hubDb,
    userId: user.id,
    owner: String(row.immich_user_id || "").trim(),
    afterRowId,
    lookup: (id) =>
      fetchImmichJson(`${IMMICH_INTERNAL_URL}/api/assets/${id}`, row.api_key, undefined, 5000).catch((err) => {
        if (err && err.code === "IMMICH_NOT_FOUND") return null;
        throw err;
      }),
  });
  if (!out.complete) {
    console.warn(`[delete-tombstone] user=${user.id} 恢复后核对未完成：${out.unresolved} 项查询失败、${out.remaining} 项待续跑 (cursor=${out.cursor})`);
  }
  return out;
}

// 回收站恢复自愈：按 ID 恢复直接撤销对应指纹；全部恢复时完整核对本人记录。异常如实返回 complete:false，不影响恢复结果。
async function clearRestoredTombstones(user, row, restoredIds) {
  try {
    if (restoredIds) {
      return { cleared: deleteTombstones.forgetAssets(hubDb, user.id, restoredIds), unresolved: 0, remaining: 0, complete: true };
    }
    const out = await reconcileUserTombstones(user, row, 0);
    return { cleared: out.removed, unresolved: out.unresolved, remaining: out.remaining, complete: out.complete, cursor: out.cursor };
  } catch (err) {
    console.error(`[delete-tombstone] user=${user.id} 恢复后清理指纹失败: ${err && err.message}`);
    return { cleared: 0, unresolved: 0, remaining: 0, complete: false, error: "tombstone_reconcile_failed" };
  }
}

// 备份端查重：登录态或本人已绑定的云相册密钥均可调用，只返回请求指纹与本人黑名单的交集。
deleteTombstones.install(app, {
  db: () => hubDb,
  auth: getAuthUser,
  userForApiKey: (key) => {
    try {
      const row = hubDb
        .prepare("SELECT pingvin_user_id, api_key FROM immich_backup_keys WHERE api_key = ? AND pingvin_user_id IS NOT NULL")
        .get(key);
      if (!row) return null;
      const uid = String(row.pingvin_user_id).trim();
      const exists = withPingvinDb((db) => Boolean(db.prepare("SELECT 1 FROM User WHERE id = ?").get(uid)));
      return exists ? { userId: uid, apiKey: String(row.api_key) } : null;
    } catch (err) {
      console.error(`[delete-tombstone] 备份密钥身份校验失败: ${err && err.message}`);
      return null;
    }
  },
  reconcile: (user, afterRowId) => {
    const row = getUserImmichKey(user);
    return row && row.api_key ? reconcileUserTombstones(user, row, afterRowId) : null;
  },
});

function isImmichTimeoutOrAbortError(err) {
  let cur = err;
  for (let i = 0; i < 4 && cur; i++) {
    if (
      cur.name === "TimeoutError" ||
      cur.name === "AbortError" ||
      cur.code === "IMMICH_TIMEOUT" ||
      cur.code === "ABORT_ERR"
    ) {
      return true;
    }
    cur = cur.cause;
  }
  return false;
}

async function readImmichErrorBody(r) {
  try {
    const b = await r.json();
    return b && typeof b === "object" ? b : {};
  } catch (err) {
    if (isImmichTimeoutOrAbortError(err)) throw err;
    return {};
  }
}

app.post("/api/family/photos/assets/bulk-delete", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  res.set("Vary", "Cookie");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const row = getUserImmichKey(user);
  if (!row || !row.api_key) return res.status(400).json({ statusCode: 400, error: "immich_not_linked", message: "当前账号尚未绑定云相册" });
  const rawIds = req.body && Array.isArray(req.body.ids) ? req.body.ids : [];
  const ids = [...new Set(rawIds.map((x) => String(x || "").trim()).filter((x) => UUID_RE.test(x)))];
  if (ids.length === 0) return res.status(400).json({ statusCode: 400, error: "invalid_ids", message: "请选择至少一张照片" });
  if (ids.length > PHOTO_BULK_DELETE_MAX_IDS) {
    return res.status(400).json({
      statusCode: 400,
      error: "too_many_ids",
      max: PHOTO_BULK_DELETE_MAX_IDS,
      message: `单次最多删除 ${PHOTO_BULK_DELETE_MAX_IDS} 张照片（当前 ${ids.length} 张），请分批删除`,
    });
  }
  const force = Boolean(req.body && req.body.force === true);
  const tombstones = await prepareDeleteTombstones(user, row, ids);
  try {
    const r = await fetchImmichNoRedirect(`${IMMICH_INTERNAL_URL}/api/assets`, row.api_key, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids, force }),
      timeoutMs: 25000,
    });
    if (!r.ok && r.status !== 204) {
      const b = await readImmichErrorBody(r);
      if (r.status === 408 || r.status === 504) {
        const tombstoneStatus = tombstones.commit(ids);
        if (typeof invalidateUserPhotosReadCache === "function") invalidateUserPhotosReadCache(user.id, { allUsersAlbums: true, mediaChanged: true, immichUserId: row.immich_user_id, assetIds: ids });
        return res.status(r.status).json({ statusCode: r.status, error: "immich_timeout", message: b.message || `删除超时 (${r.status})`, tombstones: tombstoneStatus });
      }
      if (r.status === 503) {
        return res.status(503).json({ statusCode: 503, error: "immich_unavailable", message: b.message || `云相册服务暂时不可用 (${r.status})` });
      }
      if (r.status === 502) {
        return res.status(502).json({ statusCode: 502, error: "immich_unreachable", message: b.message || `云相册网关异常 (${r.status})` });
      }
      return res.status(502).json({ statusCode: 502, error: "immich_delete_failed", message: b.message || `删除失败 (${r.status})` });
    }
    const tombstoneStatus = tombstones.commit(ids);
    if (typeof invalidateUserPhotosReadCache === "function") invalidateUserPhotosReadCache(user.id, { allUsersAlbums: true, assetsRemoved: true, immichUserId: row.immich_user_id, assetIds: ids });
    else invalidatePhotoRecCache(user.id);
    return res.json({ ok: true, count: ids.length, deletedIds: ids, force, tombstones: tombstoneStatus });
  } catch (err) {
    if (isImmichTimeoutOrAbortError(err)) {
      const tombstoneStatus = tombstones.commit(ids);
      if (typeof invalidateUserPhotosReadCache === "function") invalidateUserPhotosReadCache(user.id, { allUsersAlbums: true, mediaChanged: true, immichUserId: row.immich_user_id, assetIds: ids });
      return res.status(504).json({ statusCode: 504, error: "immich_timeout", message: "删除请求超时，云相册可能仍在处理", tombstones: tombstoneStatus });
    }
    return res.status(502).json({ statusCode: 502, error: "immich_unreachable", message: `删除失败：${err.message}` });
  }
}));

app.post("/api/family/photos/trash/restore", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  res.set("Vary", "Cookie");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const row = getUserImmichKey(user);
  if (!row || !row.api_key) return res.status(400).json({ statusCode: 400, error: "immich_not_linked", message: "当前账号尚未绑定云相册" });
  const rawIds = req.body && Array.isArray(req.body.ids) ? req.body.ids : null;
  try {
    let r;
    let restoredIds = null;
    if (rawIds && rawIds.length > 0) {
      const ids = [...new Set(rawIds.map((x) => String(x || "").trim()).filter((x) => UUID_RE.test(x)))].slice(0, 500);
      if (ids.length === 0) return res.status(400).json({ statusCode: 400, error: "invalid_ids", message: "无效的照片 ID" });
      restoredIds = ids;
      r = await fetchImmichNoRedirect(`${IMMICH_INTERNAL_URL}/api/trash/restore/assets`, row.api_key, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids }),
        timeoutMs: 20000,
      });
    } else {
      r = await fetchImmichNoRedirect(`${IMMICH_INTERNAL_URL}/api/trash/restore`, row.api_key, {
        method: "POST",
        timeoutMs: 25000,
      });
    }
    if (!r.ok && r.status !== 204) {
      const b = await r.json().catch(() => ({}));
      return res.status(502).json({ statusCode: 502, error: "immich_restore_failed", message: b.message || `恢复失败 (${r.status})` });
    }
    invalidateUserPhotosReadCache(user.id, { allUsersAlbums: true });
    const tombstones = await clearRestoredTombstones(user, row, restoredIds);
    return res.json({ ok: true, tombstones });
  } catch (err) {
    return res.status(502).json({ statusCode: 502, error: "immich_unreachable", message: `恢复失败：${err.message}` });
  }
}));

app.post("/api/family/photos/trash/empty", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  res.set("Vary", "Cookie");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const row = getUserImmichKey(user);
  if (!row || !row.api_key) return res.status(400).json({ statusCode: 400, error: "immich_not_linked", message: "当前账号尚未绑定云相册" });
  try {
    const r = await fetchImmichNoRedirect(`${IMMICH_INTERNAL_URL}/api/trash/empty`, row.api_key, {
      method: "POST",
      timeoutMs: 30000,
    });
    if (!r.ok && r.status !== 204) {
      const b = await readImmichErrorBody(r);
      if (r.status === 408 || r.status === 504) {
        if (typeof invalidateUserPhotosReadCache === "function") invalidateUserPhotosReadCache(user.id, { allUsersAlbums: true, mediaChanged: true, immichUserId: row.immich_user_id });
        return res.status(r.status).json({ statusCode: r.status, error: "immich_timeout", message: b.message || `清空超时 (${r.status})` });
      }
      if (r.status === 503) {
        return res.status(503).json({ statusCode: 503, error: "immich_unavailable", message: b.message || `云相册服务暂时不可用 (${r.status})` });
      }
      if (r.status === 502) {
        return res.status(502).json({ statusCode: 502, error: "immich_unreachable", message: b.message || `云相册网关异常 (${r.status})` });
      }
      return res.status(502).json({ statusCode: 502, error: "immich_empty_failed", message: b.message || `清空失败 (${r.status})` });
    }
    if (typeof invalidateUserPhotosReadCache === "function") invalidateUserPhotosReadCache(user.id, { allUsersAlbums: true, mediaChanged: true, immichUserId: row.immich_user_id });
    else invalidatePhotoRecCache(user.id);
    return res.json({ ok: true });
  } catch (err) {
    if (isImmichTimeoutOrAbortError(err)) {
      if (typeof invalidateUserPhotosReadCache === "function") invalidateUserPhotosReadCache(user.id, { allUsersAlbums: true, mediaChanged: true, immichUserId: row.immich_user_id });
      return res.status(504).json({ statusCode: 504, error: "immich_timeout", message: "清空回收站超时，云相册可能仍在处理" });
    }
    return res.status(502).json({ statusCode: 502, error: "immich_unreachable", message: `清空失败：${err.message}` });
  }
}));

app.delete("/api/family/photos/assets/:id", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  res.set("Vary", "Cookie");
  const ctx = requirePhotoAssetContext(req, res);
  if (!ctx) return;
  const owned = await assertOwnedPhotoAsset(req, res, ctx);
  if (!owned) return;
  const tombstones = await prepareDeleteTombstones(ctx.user, ctx.row, [ctx.id]);
  // 结果未知（上游 408/504 或超时中止）：与批量删除一致，保守记录指纹并轮转 mediaRev，前端据此对账。
  const respondUnknownSingleDelete = () => {
    const tombstoneStatus = tombstones.commit([ctx.id]);
    invalidateUserPhotosReadCache(ctx.user.id, {
      allUsersAlbums: true,
      mediaChanged: true,
      immichUserId: ctx.row.immich_user_id,
      assetIds: [ctx.id],
    });
    return res.status(504).json({ statusCode: 504, error: "immich_timeout", message: "删除请求超时，云相册可能仍在处理", tombstones: tombstoneStatus });
  };
  try {
    const r = await fetchImmichNoRedirect(`${IMMICH_INTERNAL_URL}/api/assets`, ctx.row.api_key, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: [ctx.id], force: false }),
      timeoutMs: 15000,
    });
    if (r.status === 401 || r.status === 403) {
      return res.status(403).json({ statusCode: 403, error: "immich_delete_forbidden", message: "当前云相册密钥暂无删除权限，请点击「打开相册」在 Immich 中删除" });
    }
    if (r.status === 408 || r.status === 504) {
      await r.body?.cancel().catch(() => {});
      return respondUnknownSingleDelete();
    }
    if (!r.ok && r.status !== 204) {
      const body = await r.json().catch(() => ({}));
      return res.status(502).json({ statusCode: 502, error: "immich_delete_failed", message: body.message || `删除失败 (${r.status})` });
    }
    const tombstoneStatus = tombstones.commit([ctx.id]);
    invalidateUserPhotosReadCache(ctx.user.id, {
      allUsersAlbums: true,
      assetsRemoved: true,
      immichUserId: ctx.row.immich_user_id,
      assetIds: [ctx.id],
    });
    return res.json({ ok: true, id: ctx.id, trashed: true, tombstones: tombstoneStatus });
  } catch (err) {
    if (isImmichTimeoutOrAbortError(err)) return respondUnknownSingleDelete();
    return res.status(502).json({ statusCode: 502, error: "immich_unreachable", message: `删除失败：${err.message}` });
  }
}));

app.get("/api/family/photos/assets/*", (req, res) => {
  res.set("Cache-Control", "private, no-store");
  res.set("Vary", "Cookie");
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  }
  return res.status(400).json({ statusCode: 400, error: "invalid_asset_id", message: "无效的媒体 ID" });
});

function getUserImmichKeyRow(user) {
  return getUserImmichKey(user);
}

async function fetchImmichNoRedirect(url, apiKey, opts = {}) {
  const safeUrl = assertImmichOrigin(url);
  const headers = Object.assign({ Accept: "application/json" }, opts.headers || {}, { "x-api-key": apiKey });
  const timeoutSig = AbortSignal.timeout(opts.timeoutMs || 15000);
  const sig =
    opts.signal && typeof AbortSignal.any === "function"
      ? AbortSignal.any([opts.signal, timeoutSig])
      : opts.signal || timeoutSig;
  const r = await fetch(safeUrl, {
    method: opts.method || "GET",
    headers,
    body: opts.body,
    signal: sig,
    redirect: "manual",
  });
  if (r.status >= 300 && r.status < 400) {
    try { await r.body?.cancel(); } catch {}
    const err = new Error(`immich_redirect_${r.status}`);
    err.code = "IMMICH_REDIRECT";
    throw err;
  }
  return r;
}

app.get("/api/family/photos/albums", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  res.set("Vary", "Cookie");
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  }
  const unboundAlbums = { albums: [], ready: false };
  if (!getUserImmichKeyRow(user)) {
    return res.json(unboundAlbums);
  }
  const assetIdQ = getOptionalScalarQuery(req.query, "assetId");
  if (!assetIdQ.ok) {
    return res.status(400).json({ statusCode: 400, error: "invalid_asset_id", message: "无效的照片 ID" });
  }
  const filterAssetId = assetIdQ.present ? assetIdQ.value.trim() : "";
  if (filterAssetId && !UUID_RE.test(filterAssetId)) {
    return res.status(400).json({ statusCode: 400, error: "invalid_asset_id", message: "无效的照片 ID" });
  }
  const writableQ = getOptionalScalarQuery(req.query, "writable");
  if (!writableQ.ok) {
    return res.status(400).json({ statusCode: 400, error: "invalid_query", message: "无效的查询参数" });
  }
  const onlyWritable = writableQ.present && (writableQ.value.trim() === "1" || writableQ.value.trim().toLowerCase() === "true");
  const bypass = parseRefreshBypassQuery(req, res);
  if (bypass === null) return;

  const mapAlbumItem = (a, expectedOwner) => {
    const normId = strictNonEmptyId(a.id);
    const own = parseAlbumOwnership(a, expectedOwner);
    const canAddAssets = Boolean(own.isOwned || (own.isMember && own.role === "editor"));
    return {
      id: normId,
      albumName: a.albumName || "未命名相册",
      description: a.description || "",
      assetCount: Number(a.assetCount || 0),
      shared: own.shared,
      isOwned: own.isOwned,
      role: own.role,
      canAddAssets,
      ownerId: own.ownerId,
      ownerName: own.ownerName,
      memberCount: own.members.length,
      startDate: typeof a.startDate === "string" ? a.startDate : "",
      endDate: typeof a.endDate === "string" ? a.endDate : "",
      updatedAt: a.updatedAt || a.createdAt || "",
      thumbUrl: albumCoverThumbUrl(a),
    };
  };

  try {
    // R2-B04: Short-cache ONLY owned albums (fenced by live Immich binding);
    // non-owned shared albums are ALWAYS fetched live from Immich so upstream membership revocation takes effect immediately.
    // Re-check owned-albums invalidation generation & revision AFTER awaiting shared albums; if mutated during the await window, re-fetch fresh own-albums before merging!
    const fetchOwnedAlbums = (forceFresh) =>
      hubReadCache.execute({
        scope: "photos:albums",
        userId: user.id,
        resolveAttempt: () =>
          resolveLiveImmichBindingAttempt(user, `a=${filterAssetId}`, unboundAlbums, getAlbumsAuthRev),
        bypassCache: forceFresh,
        req,
        res,
        producer: async (signal, startRev, attemptState) => {
          const liveRow = attemptState && attemptState.row;
          if (!liveRow || !liveRow.api_key) {
            return { status: 200, cacheable: false, payload: unboundAlbums };
          }
          const expectedOwner = String(liveRow.immich_user_id || "").trim();
          const [ownRes, containsRes] = await Promise.all([
            fetchImmichNoRedirect(`${IMMICH_INTERNAL_URL}/api/albums`, liveRow.api_key, { method: "GET", timeoutMs: 15000, signal }),
            filterAssetId
              ? fetchImmichNoRedirect(`${IMMICH_INTERNAL_URL}/api/albums?assetId=${encodeURIComponent(filterAssetId)}`, liveRow.api_key, { method: "GET", timeoutMs: 15000, signal }).catch(() => null)
              : Promise.resolve(null),
          ]);
          if (!ownRes.ok) {
            return {
              status: 502,
              cacheable: false,
              payload: { statusCode: 502, error: "immich_error", message: `读取云相册列表失败 (${ownRes.status})` },
            };
          }
          let ownList;
          try {
            ownList = await ownRes.json();
          } catch {
            return {
              status: 502,
              cacheable: false,
              payload: { statusCode: 502, error: "immich_error", message: "读取云相册列表失败 (响应格式异常)" },
            };
          }
          if (!Array.isArray(ownList)) {
            return {
              status: 502,
              cacheable: false,
              payload: { statusCode: 502, error: "immich_error", message: "读取云相册列表失败 (响应格式异常)" },
            };
          }
          let containsFailed = Boolean(filterAssetId) && (!containsRes || !containsRes.ok);
          let containsList = [];
          if (filterAssetId && !containsFailed) {
            try {
              const parsed = await containsRes.json();
              if (Array.isArray(parsed)) containsList = parsed;
              else containsFailed = true;
            } catch {
              containsFailed = true;
            }
          }
          const containingAlbumIds = (Array.isArray(containsList) ? containsList : []).map((a) => strictNonEmptyId(a && a.id)).filter(Boolean);
          const ownHadInvalidEntry = ownList.some((a) => {
            if (!a || typeof a !== "object" || Array.isArray(a) || typeof a.id !== "string" || !a.id || a.id !== a.id.trim()) return true;
            const own = parseAlbumOwnership(a, expectedOwner);
            return !own.ownerId;
          });
          const ownedAlbums = ownList
            .filter((a) => a && typeof a === "object" && !Array.isArray(a) && strictNonEmptyId(a.id))
            .map((a) => mapAlbumItem(a, expectedOwner))
            .filter((a) => a.isOwned);
          const payload = containsFailed
            ? { albums: ownedAlbums, containingAlbumIds, ready: true, degraded: true, ownHadInvalidEntry, rev: startRev }
            : { albums: ownedAlbums, containingAlbumIds, ready: true, ownHadInvalidEntry, rev: startRev };
          return { status: 200, cacheable: !containsFailed && !ownHadInvalidEntry, payload };
        },
      });

    // 清理截止时间锚定在首次快照开始之前，绝不晚于参与合并的最早数据源快照。
    const listFetchStartedAt = Date.now();
    let ownedOut = await fetchOwnedAlbums(bypass);
    if (res.writableEnded) return;
    if (ownedOut.status !== 200 || !ownedOut.payload || ownedOut.payload.ready === false) {
      return res.status(ownedOut.status).json(ownedOut.payload);
    }

    let ownedEpoch = typeof ownedOut.epoch === "number" ? ownedOut.epoch : hubReadCache.getEpoch("photos:albums", user.id);
    let ownedRev = String((ownedOut.payload && ownedOut.payload.rev) || "");

    // Live-verify non-owned shared albums against the current live Immich binding (NEVER served from short cache!)
    const liveSharedStart = resolveLiveImmichBindingAttempt(user, `shared`, unboundAlbums, getAlbumsAuthRev);
    if (liveSharedStart.shortCircuit) {
      return res.status(200).json(unboundAlbums);
    }
    const sharedRow = liveSharedStart.state.row;
    const sharedOwner = liveSharedStart.state.expectedOwner;
    const sharedSnap = captureImmichBindingSnapshot(user, sharedRow);
    const sharedAc = new AbortController();
    const onSharedClose = () => {
      if (!res.writableEnded) sharedAc.abort(new Error("client_aborted"));
    };
    req.on("aborted", onSharedClose);
    res.on("close", onSharedClose);
    let sharedFailed = false;
    let sharedList = [];
    try {
      const sharedRes = await fetchImmichNoRedirect(`${IMMICH_INTERNAL_URL}/api/albums?shared=true`, sharedRow.api_key, {
        method: "GET",
        timeoutMs: 15000,
        signal: sharedAc.signal,
      }).catch(() => null);
      if (!sharedRes || !sharedRes.ok) {
        sharedFailed = true;
      } else {
        try {
          const parsed = await sharedRes.json();
          if (Array.isArray(parsed)) sharedList = parsed;
          else sharedFailed = true;
        } catch {
          sharedFailed = true;
        }
      }
    } finally {
      req.off("aborted", onSharedClose);
      res.off("close", onSharedClose);
    }
    if (res.writableEnded) return;

    // Fence live shared-albums result against concurrent unbind/rebind
    const liveSharedEnd = resolveLiveImmichBindingAttempt(user, `shared`, unboundAlbums, getAlbumsAuthRev);
    if (liveSharedEnd.shortCircuit) {
      return res.status(200).json(unboundAlbums);
    }
    const sharedBindCheck = verifyImmichBindingSnapshot(user, sharedSnap);
    if (!sharedBindCheck.ok || liveSharedEnd.state.row.api_key !== sharedRow.api_key || liveSharedEnd.state.expectedOwner !== sharedOwner) {
      return res.status(503).json({ statusCode: 503, error: "concurrent_update_retry", message: "云相册绑定已变更，请重试" });
    }

    // R2-B04: Re-check owned-albums cache epoch & revision after awaiting shared-albums.
    // If an owned-album mutation/deletion occurred during the await window, re-fetch fresh owned-albums from upstream before merging!
    const MAX_OWNED_RECHECK_RETRIES = 2;
    let ownedConsistent = false;
    let ownedRetried = false;
    for (let retry = 0; retry <= MAX_OWNED_RECHECK_RETRIES; retry++) {
      const postAwaitEpoch = hubReadCache.getEpoch("photos:albums", user.id);
      const postAwaitAttempt = resolveLiveImmichBindingAttempt(user, `a=${filterAssetId}`, unboundAlbums, getAlbumsAuthRev);
      if (postAwaitAttempt.shortCircuit) {
        return res.status(200).json(unboundAlbums);
      }
      if (postAwaitEpoch === ownedEpoch && postAwaitAttempt.rev === ownedRev) {
        ownedConsistent = true;
        break;
      }
      if (retry === MAX_OWNED_RECHECK_RETRIES) break;
      ownedRetried = true;
      ownedOut = await fetchOwnedAlbums(true);
      if (res.writableEnded) return;
      if (ownedOut.status !== 200 || !ownedOut.payload || ownedOut.payload.ready === false) {
        return res.status(ownedOut.status).json(ownedOut.payload);
      }
      const postRefetchBindCheck = verifyImmichBindingSnapshot(user, sharedSnap);
      if (!postRefetchBindCheck.ok) {
        const liveNow = getUserImmichKeyRow(user);
        if (!liveNow || !liveNow.api_key) return res.status(200).json(unboundAlbums);
        return res.status(503).json({ statusCode: 503, error: "concurrent_update_retry", message: "云相册绑定已变更，请重试" });
      }
      ownedEpoch = typeof ownedOut.epoch === "number" ? ownedOut.epoch : hubReadCache.getEpoch("photos:albums", user.id);
      ownedRev = String((ownedOut.payload && ownedOut.payload.rev) || "");
    }
    if (!ownedConsistent) {
      return res.status(503).json({ statusCode: 503, error: "concurrent_update_retry", message: "云相册列表正在更新，请重试" });
    }

    const byId = new Map();
    for (const a of Array.isArray(ownedOut.payload.albums) ? ownedOut.payload.albums : []) {
      if (a && a.id && !byId.has(a.id)) byId.set(a.id, a);
    }
    let sharedHadInvalidEntry = false;
    for (const rawShared of sharedList) {
      if (!rawShared || typeof rawShared !== "object" || Array.isArray(rawShared) || !strictNonEmptyId(rawShared.id)) {
        sharedHadInvalidEntry = true;
        continue;
      }
      const normSharedId = strictNonEmptyId(rawShared.id);
      if (rawShared.id !== normSharedId) {
        sharedHadInvalidEntry = true;
      }
      const sharedOwn = parseAlbumOwnership(rawShared, sharedOwner);
      const hasInvalidMemberRow =
        !Array.isArray(rawShared.albumUsers) ||
        rawShared.albumUsers.some(
          (u) => !u || typeof u !== "object" || !u.user || typeof u.user !== "object" || !strictNonEmptyId(u.user.id)
        );
      if (!sharedOwn.ownerId || hasInvalidMemberRow) {
        sharedHadInvalidEntry = true;
      }
      if (byId.has(normSharedId)) continue;
      if (!sharedOwn.isOwned && sharedOwn.isMember) {
        byId.set(normSharedId, mapAlbumItem(rawShared, sharedOwner));
      }
    }
    const allAlbums = Array.from(byId.values()).sort((x, y) => String(y.updatedAt || "").localeCompare(String(x.updatedAt || "")));
    const degraded = Boolean(ownedOut.payload.degraded || sharedFailed);
    // 只有实时直查（非短缓存命中、未发生重试）且自有/共享列表均完整有效时，才清理已不可见的过期记录；
    // 同时以首次查询开始时间 listFetchStartedAt 保护期间并发写入的新记录。
    const ownedWasFresh = ownedOut.cacheStatus === "BYPASS" || ownedOut.cacheStatus === "MISS";
    const listCompleteForPrune =
      !degraded &&
      !ownedRetried &&
      !ownedOut.payload.ownHadInvalidEntry &&
      !sharedHadInvalidEntry &&
      ownedWasFresh &&
      !filterAssetId &&
      !onlyWritable &&
      allAlbums.length > 0;
    if (listCompleteForPrune) {
      try {
        albumMetaStore.prune(user.id, allAlbums.map((a) => a.id), { beforeTs: listFetchStartedAt });
      } catch {}
    }
    const albums = decorateAlbumsWithMeta(
      user.id,
      sharedOwner,
      onlyWritable ? allAlbums.filter((a) => Boolean(a && a.canAddAssets)) : allAlbums
    );
    const mergedPayload = degraded
      ? {
          albums,
          containingAlbumIds: ownedOut.payload.containingAlbumIds || [],
          ready: true,
          degraded: true,
          rev: ownedOut.payload.rev || getAlbumsAuthRev(),
        }
      : {
          albums,
          containingAlbumIds: ownedOut.payload.containingAlbumIds || [],
          ready: true,
          rev: ownedOut.payload.rev || getAlbumsAuthRev(),
        };
    return res.status(200).json(mergedPayload);
  } catch (err) {
    if (res.headersSent || res.writableEnded) return;
    if (err && err.code === "IMMICH_REDIRECT") {
      return res.status(502).json({ statusCode: 502, error: "immich_redirect_blocked", message: "云相册响应异常" });
    }
    return res.status(502).json({ statusCode: 502, error: "immich_unreachable", message: `连接云相册失败：${err.message}` });
  }
}));

const PHOTO_ALBUM_ASSET_BATCH_SIZE = Math.max(
  1,
  Math.min(300, parseInt(process.env.PHOTO_ALBUM_ASSET_BATCH_SIZE || "300", 10) || 300)
);
const MAX_ALBUM_WRITE_ASSET_IDS = 3000;
const PHOTO_ALBUM_CREATE_IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;
const PHOTO_ALBUM_CREATE_IDEMPOTENCY_MAX_ENTRIES = 500;
const CLIENT_REQUEST_ID_RE = /^[A-Za-z0-9._:-]{8,128}$/;
const photoAlbumCreateIdempotency = new Map(); // `${userId}:${clientRequestId}` -> entry

function prunePhotoAlbumCreateIdempotency(now) {
  const ts = Number.isFinite(now) ? now : Date.now();
  for (const [k, ent] of photoAlbumCreateIdempotency.entries()) {
    if (!ent || (ent.status !== "in_progress" && ts >= ent.expiresAt)) {
      photoAlbumCreateIdempotency.delete(k);
    }
  }
  if (photoAlbumCreateIdempotency.size >= PHOTO_ALBUM_CREATE_IDEMPOTENCY_MAX_ENTRIES) {
    for (const [k, ent] of photoAlbumCreateIdempotency.entries()) {
      if (photoAlbumCreateIdempotency.size < PHOTO_ALBUM_CREATE_IDEMPOTENCY_MAX_ENTRIES) break;
      if (ent && ent.status !== "in_progress") {
        photoAlbumCreateIdempotency.delete(k);
      }
    }
  }
}

function parseStrictUuidIdList(rawList) {
  const seen = new Set();
  const ids = [];
  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i];
    if (typeof item !== "string") {
      return { ok: false, ids: [] };
    }
    const clean = item.trim();
    if (!UUID_RE.test(clean)) {
      return { ok: false, ids: [] };
    }
    if (!seen.has(clean)) {
      seen.add(clean);
      ids.push(clean);
    }
  }
  return { ok: true, ids };
}

async function addAssetsToImmichAlbumBatched(albumId, assetIds, apiKey, opts) {
  const ids = Array.isArray(assetIds) ? assetIds : [];
  const beforeBatch = opts && typeof opts.beforeBatch === "function" ? opts.beforeBatch : null;
  let added = 0;
  let duplicates = 0;
  const failedIds = [];
  let errorStatus = 0;
  let errorMessage = "";
  let stopped = false;

  for (let offset = 0, batchIndex = 0; offset < ids.length; offset += PHOTO_ALBUM_ASSET_BATCH_SIZE, batchIndex++) {
    const chunk = ids.slice(offset, offset + PHOTO_ALBUM_ASSET_BATCH_SIZE);
    if (beforeBatch) {
      const allow = await beforeBatch({ offset, batchIndex, chunk, total: ids.length });
      if (allow === false || (allow && typeof allow === "object" && allow.stop === true)) {
        stopped = true;
        for (let k = offset; k < ids.length; k++) failedIds.push(ids[k]);
        break;
      }
    }
    try {
      const r = await fetchImmichNoRedirect(`${IMMICH_INTERNAL_URL}/api/albums/${albumId}/assets`, apiKey, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: chunk }),
        timeoutMs: 25000,
      });
      let parsed = null;
      let parseOk = false;
      try {
        parsed = await r.json();
        parseOk = true;
      } catch {
        parseOk = false;
      }
      if (!r.ok) {
        errorStatus = r.status;
        errorMessage =
          (parseOk && parsed && typeof parsed.message === "string" && parsed.message) ||
          `加入相册失败 (${r.status})`;
        for (let k = offset; k < ids.length; k++) failedIds.push(ids[k]);
        break;
      }
      if (!parseOk || !Array.isArray(parsed)) {
        errorStatus = 502;
        errorMessage = "加入相册回执异常";
        for (let k = offset; k < ids.length; k++) failedIds.push(ids[k]);
        break;
      }
      const receiptById = new Map();
      for (const entry of parsed) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const eid = typeof entry.id === "string" ? entry.id.trim() : "";
        if (!eid) continue;
        receiptById.set(eid, entry);
      }
      for (const cid of chunk) {
        const entry = receiptById.get(cid);
        if (entry && entry.success === true) {
          added++;
        } else if (
          entry &&
          typeof entry.error === "string" &&
          entry.error.trim().toLowerCase() === "duplicate"
        ) {
          duplicates++;
        } else {
          failedIds.push(cid);
        }
      }
    } catch (err) {
      errorStatus = 502;
      errorMessage = `加入相册失败：${err.message}`;
      for (let k = offset; k < ids.length; k++) failedIds.push(ids[k]);
      break;
    }
  }

  return {
    added,
    duplicates,
    failedCount: failedIds.length,
    failedIds,
    total: ids.length,
    partial: failedIds.length > 0 && added + duplicates > 0,
    allFailed: !stopped && ids.length > 0 && failedIds.length === ids.length && added === 0 && duplicates === 0,
    stopped,
    errorStatus,
    errorMessage,
  };
}

app.post("/api/family/photos/albums", async (req, res) => {
  res.set("Cache-Control", "no-store");
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  }
  const row = getUserImmichKeyRow(user);
  if (!row) {
    return res.status(400).json({ statusCode: 400, error: "immich_not_linked", message: "当前账号尚未绑定云相册" });
  }
  const albumName = String((req.body && req.body.albumName) || "").trim().slice(0, 80);
  if (!albumName) {
    return res.status(400).json({ statusCode: 400, error: "invalid_album_name", message: "请输入相册名称" });
  }
  const description = req.body && typeof req.body.description === "string" ? req.body.description.trim().slice(0, 300) : "";
  let rawAssetIds = [];
  if (req.body && req.body.assetIds !== undefined && req.body.assetIds !== null) {
    if (!Array.isArray(req.body.assetIds)) {
      return res.status(400).json({ statusCode: 400, error: "invalid_asset_ids", message: "照片列表格式无效" });
    }
    if (req.body.assetIds.length > MAX_ALBUM_WRITE_ASSET_IDS) {
      return res.status(400).json({
        statusCode: 400,
        error: "too_many_asset_ids",
        max: MAX_ALBUM_WRITE_ASSET_IDS,
        message: `单次最多支持 ${MAX_ALBUM_WRITE_ASSET_IDS} 张照片`,
      });
    }
    rawAssetIds = req.body.assetIds;
  }
  const parsedIds = parseStrictUuidIdList(rawAssetIds);
  if (!parsedIds.ok) {
    return res.status(400).json({ statusCode: 400, error: "invalid_asset_ids", message: "照片列表包含无效 ID" });
  }
  const assetIds = parsedIds.ids;

  let idempotencyKey = "";
  if (req.body && req.body.clientRequestId !== undefined && req.body.clientRequestId !== null && req.body.clientRequestId !== "") {
    if (typeof req.body.clientRequestId !== "string" || !CLIENT_REQUEST_ID_RE.test(req.body.clientRequestId.trim())) {
      return res.status(400).json({ statusCode: 400, error: "invalid_client_request_id", message: "请求幂等标识无效" });
    }
    idempotencyKey = `${user.id}:${req.body.clientRequestId.trim()}`;
  }

  const nowTs = Date.now();
  prunePhotoAlbumCreateIdempotency(nowTs);
  if (idempotencyKey) {
    const existing = photoAlbumCreateIdempotency.get(idempotencyKey);
    if (existing) {
      if (existing.status === "in_progress" && existing.promise) {
        const outcome = await existing.promise;
        return res.status(outcome.status).json(outcome.body);
      }
      if (existing.status === "completed") {
        return res.status(existing.statusCode || 201).json(existing.body);
      }
      if (existing.status === "partial" && existing.albumId && Array.isArray(existing.failedIds) && existing.failedIds.length > 0) {
        const remainingIds = existing.failedIds.slice();
        existing.status = "in_progress";
        existing.promise = (async () => {
          try {
            const batchRes = await addAssetsToImmichAlbumBatched(existing.albumId, remainingIds, row.api_key);
            if (batchRes.added > 0 || batchRes.duplicates > 0) {
              invalidateUserPhotosReadCache(user.id, { allUsersAlbums: true });
            }
            const totalAdded = Number(existing.added || 0) + batchRes.added;
            const totalDupes = Number(existing.duplicates || 0) + batchRes.duplicates;
            const nextFailedIds = batchRes.failedIds.slice();
            existing.added = totalAdded;
            existing.duplicates = totalDupes;
            existing.failedIds = nextFailedIds;
            existing.expiresAt = Date.now() + PHOTO_ALBUM_CREATE_IDEMPOTENCY_TTL_MS;
            if (nextFailedIds.length > 0) {
              const partialBody = {
                id: existing.albumId,
                albumId: existing.albumId,
                albumName: existing.albumName,
                ok: false,
                partial: true,
                added: totalAdded,
                duplicates: totalDupes,
                failedCount: nextFailedIds.length,
                failedIds: nextFailedIds,
                total: existing.total,
                message:
                  totalAdded > 0
                    ? `相册已创建并加入 ${totalAdded} 张，另有 ${nextFailedIds.length} 张加入失败`
                    : `相册已创建，但 ${nextFailedIds.length} 张照片加入失败`,
              };
              existing.status = "partial";
              existing.statusCode = 207;
              existing.body = partialBody;
              return { status: 207, body: partialBody };
            }
            const okBody = {
              id: existing.albumId,
              albumId: existing.albumId,
              albumName: existing.albumName,
              ok: true,
              partial: false,
              added: totalAdded,
              duplicates: totalDupes,
              failedCount: 0,
              total: existing.total,
            };
            existing.status = "completed";
            existing.statusCode = 201;
            existing.body = okBody;
            return { status: 201, body: okBody };
          } catch (err) {
            existing.status = "partial";
            existing.failedIds = remainingIds;
            existing.expiresAt = Date.now() + PHOTO_ALBUM_CREATE_IDEMPOTENCY_TTL_MS;
            return {
              status: 207,
              body: {
                id: existing.albumId,
                albumId: existing.albumId,
                albumName: existing.albumName,
                ok: false,
                partial: true,
                added: existing.added,
                duplicates: existing.duplicates,
                failedCount: remainingIds.length,
                failedIds: remainingIds,
                total: existing.total,
                message: `补加照片失败：${err.message}`,
              },
            };
          }
        })();
        const outcome = await existing.promise;
        return res.status(outcome.status).json(outcome.body);
      }
    }
  }

  const executeAlbumCreate = async (idemEntry) => {
    const payload = { albumName };
    if (description) payload.description = description;
    try {
      const r = await fetchImmichNoRedirect(`${IMMICH_INTERNAL_URL}/api/albums`, row.api_key, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        timeoutMs: 25000,
      });
      let body = null;
      let parseOk = false;
      try {
        body = await r.json();
        parseOk = true;
      } catch {
        parseOk = false;
      }
      if (!r.ok) {
        if (idempotencyKey) photoAlbumCreateIdempotency.delete(idempotencyKey);
        return {
          status: r.status,
          body: {
            statusCode: r.status,
            error: "immich_album_create_failed",
            message: (parseOk && body && typeof body.message === "string" && body.message) || "创建相册失败",
          },
        };
      }
      const rawCreatedId =
        parseOk && body && typeof body === "object" && !Array.isArray(body) && typeof body.id === "string"
          ? body.id.trim()
          : "";
      if (!rawCreatedId || !UUID_RE.test(rawCreatedId)) {
        if (idempotencyKey) photoAlbumCreateIdempotency.delete(idempotencyKey);
        return {
          status: 502,
          body: {
            statusCode: 502,
            error: "immich_album_create_invalid_response",
            message: "创建相册失败：云相册未返回有效相册 ID",
          },
        };
      }
      invalidateUserPhotosReadCache(user.id, { allUsersAlbums: true });
      const createdId = rawCreatedId;
      const createdName = (typeof body.albumName === "string" && body.albumName.trim()) || albumName;
      if (idemEntry) {
        idemEntry.albumId = createdId;
        idemEntry.albumName = createdName;
      }
      if (assetIds.length === 0) {
        const okBody = {
          id: createdId,
          albumId: createdId,
          albumName: createdName,
          ok: true,
          partial: false,
          added: 0,
          duplicates: 0,
          failedCount: 0,
          total: 0,
        };
        if (idemEntry) {
          idemEntry.status = "completed";
          idemEntry.statusCode = 201;
          idemEntry.body = okBody;
          idemEntry.expiresAt = Date.now() + PHOTO_ALBUM_CREATE_IDEMPOTENCY_TTL_MS;
        }
        return { status: 201, body: okBody };
      }
      const batchRes = await addAssetsToImmichAlbumBatched(createdId, assetIds, row.api_key);
      invalidateUserPhotosReadCache(user.id, { allUsersAlbums: true });
      if (batchRes.failedCount > 0) {
        const partialBody = {
          id: createdId,
          albumId: createdId,
          albumName: createdName,
          ok: false,
          partial: true,
          added: batchRes.added,
          duplicates: batchRes.duplicates,
          failedCount: batchRes.failedCount,
          failedIds: batchRes.failedIds,
          total: assetIds.length,
          message:
            batchRes.added > 0
              ? `相册已创建并加入 ${batchRes.added} 张，另有 ${batchRes.failedCount} 张加入失败`
              : `相册已创建，但 ${batchRes.failedCount} 张照片加入失败`,
        };
        if (idemEntry) {
          idemEntry.status = "partial";
          idemEntry.statusCode = 207;
          idemEntry.added = batchRes.added;
          idemEntry.duplicates = batchRes.duplicates;
          idemEntry.failedIds = batchRes.failedIds.slice();
          idemEntry.body = partialBody;
          idemEntry.expiresAt = Date.now() + PHOTO_ALBUM_CREATE_IDEMPOTENCY_TTL_MS;
        }
        return { status: 207, body: partialBody };
      }
      const okBody = {
        id: createdId,
        albumId: createdId,
        albumName: createdName,
        ok: true,
        partial: false,
        added: batchRes.added,
        duplicates: batchRes.duplicates,
        failedCount: 0,
        total: assetIds.length,
      };
      if (idemEntry) {
        idemEntry.status = "completed";
        idemEntry.statusCode = 201;
        idemEntry.added = batchRes.added;
        idemEntry.duplicates = batchRes.duplicates;
        idemEntry.failedIds = [];
        idemEntry.body = okBody;
        idemEntry.expiresAt = Date.now() + PHOTO_ALBUM_CREATE_IDEMPOTENCY_TTL_MS;
      }
      return { status: 201, body: okBody };
    } catch (err) {
      if (idempotencyKey && (!idemEntry || !idemEntry.albumId)) {
        photoAlbumCreateIdempotency.delete(idempotencyKey);
      }
      if (err && err.code === "IMMICH_REDIRECT") {
        return { status: 502, body: { statusCode: 502, error: "immich_redirect_blocked", message: "云相册响应异常" } };
      }
      return { status: 502, body: { statusCode: 502, error: "immich_unreachable", message: `创建相册失败：${err.message}` } };
    }
  };

  if (idempotencyKey) {
    const entry = {
      status: "in_progress",
      albumId: null,
      albumName,
      total: assetIds.length,
      added: 0,
      duplicates: 0,
      failedIds: [],
      statusCode: 0,
      body: null,
      expiresAt: Date.now() + PHOTO_ALBUM_CREATE_IDEMPOTENCY_TTL_MS,
      promise: null,
    };
    entry.promise = executeAlbumCreate(entry);
    photoAlbumCreateIdempotency.set(idempotencyKey, entry);
    const outcome = await entry.promise;
    return res.status(outcome.status).json(outcome.body);
  }

  const outcome = await executeAlbumCreate(null);
  return res.status(outcome.status).json(outcome.body);
});

app.get("/api/family/photos/albums/:albumId", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  res.set("Vary", "Cookie");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const row = getUserImmichKeyRow(user);
  if (!row) return res.status(400).json({ statusCode: 400, error: "immich_not_linked", message: "当前账号尚未绑定云相册" });
  const albumId = String(req.params.albumId || "").trim();
  if (!UUID_RE.test(albumId)) return res.status(400).json({ statusCode: 400, error: "invalid_album_id", message: "无效的相册 ID" });
  try {
    const album = await fetchImmichJson(`${IMMICH_INTERNAL_URL}/api/albums/${albumId}`, row.api_key, undefined, 20000, 16 * 1024 * 1024);
    const expectedOwner = String(row.immich_user_id || "").trim();
    const own = parseAlbumOwnership(album, expectedOwner);
    let items = [];
    if (Array.isArray(album.assets) && album.assets.length > 0) {
      items = album.assets.map((a) => normalizeImmichAlbumAsset(a, albumId, expectedOwner)).filter(Boolean);
    } else if (Number(album.assetCount || 0) > 0) {
      // Immich v3 serves album assets via /api/timeline/buckets?albumId=... + /api/timeline/bucket
      const rawBuckets = await fetchImmichJson(
        `${IMMICH_INTERNAL_URL}/api/timeline/buckets?albumId=${encodeURIComponent(albumId)}&order=desc`,
        row.api_key,
        undefined,
        15000
      ).catch(() => []);
      const buckets = (Array.isArray(rawBuckets) ? rawBuckets : []).filter((b) => b && typeof b.timeBucket === "string" && BUCKET_RE.test(b.timeBucket));
      const seenIds = new Set();
      for (const b of buckets) {
        if (items.length >= 500) break;
        const bData = await fetchImmichJson(
          `${IMMICH_INTERNAL_URL}/api/timeline/bucket?albumId=${encodeURIComponent(albumId)}&timeBucket=${encodeURIComponent(b.timeBucket)}&order=desc`,
          row.api_key,
          undefined,
          15000
        ).catch(() => null);
        const normalized = normalizeAlbumTimelineBucketItems(b.timeBucket, bData, albumId, expectedOwner);
        for (const it of normalized) {
          if (!seenIds.has(it.id) && items.length < 500) {
            seenIds.add(it.id);
            items.push(it);
          }
        }
      }
    }
    return res.json({
      id: album.id,
      albumName: album.albumName || "未命名相册",
      description: album.description || "",
      assetCount: Number(album.assetCount || items.length),
      shared: own.shared,
      isOwned: own.isOwned,
      role: own.role,
      ownerName: own.ownerName,
      members: own.members,
      subjectType: own.isMember && album.id === albumId && own.ownerId && own.ownerId === extractStrictAlbumOwnerId(album)
        ? albumSubjectType(albumReview.kindsAmong(hubDb, own.ownerId, [albumId]).get(albumId)) : null,
      items,
    });
  } catch (err) {
    if (err && err.code === "IMMICH_NOT_FOUND") return res.status(404).json({ statusCode: 404, error: "album_not_found", message: "相册不存在" });
    return res.status(502).json({ statusCode: 502, error: "immich_album_failed", message: `读取相册失败：${err.message}` });
  }
}));

app.patch("/api/family/photos/albums/:albumId", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const row = getUserImmichKeyRow(user);
  if (!row) return res.status(400).json({ statusCode: 400, error: "immich_not_linked", message: "当前账号尚未绑定云相册" });
  const albumId = String(req.params.albumId || "").trim();
  if (!UUID_RE.test(albumId)) return res.status(400).json({ statusCode: 400, error: "invalid_album_id", message: "无效的相册 ID" });
  const payload = {};
  if (typeof (req.body && req.body.albumName) === "string") {
    const n = req.body.albumName.trim().slice(0, 80);
    if (!n) return res.status(400).json({ statusCode: 400, error: "invalid_album_name", message: "相册名称不能为空" });
    payload.albumName = n;
  }
  if (typeof (req.body && req.body.description) === "string") {
    const d = req.body.description.trim().slice(0, 300);
    payload.description = d || null;
  }
  try {
    const r = await fetchImmichNoRedirect(`${IMMICH_INTERNAL_URL}/api/albums/${albumId}`, row.api_key, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      timeoutMs: 15000,
    });
    const b = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(r.status).json({ statusCode: r.status, error: "immich_album_update_failed", message: b.message || "更新相册失败" });
    invalidateUserPhotosReadCache(user.id, { allUsersAlbums: true });
    return res.json({ ok: true, id: b.id || albumId, albumName: b.albumName || payload.albumName });
  } catch (err) {
    return res.status(502).json({ statusCode: 502, error: "immich_unreachable", message: `更新相册失败：${err.message}` });
  }
}));

app.delete("/api/family/photos/albums/:albumId", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const row = getUserImmichKeyRow(user);
  if (!row) return res.status(400).json({ statusCode: 400, error: "immich_not_linked", message: "当前账号尚未绑定云相册" });
  const albumId = String(req.params.albumId || "").trim();
  if (!UUID_RE.test(albumId)) return res.status(400).json({ statusCode: 400, error: "invalid_album_id", message: "无效的相册 ID" });
  try {
    const r = await fetchImmichNoRedirect(`${IMMICH_INTERNAL_URL}/api/albums/${albumId}`, row.api_key, {
      method: "DELETE",
      timeoutMs: 15000,
    });
    if (!r.ok && r.status !== 204) {
      const b = await r.json().catch(() => ({}));
      return res.status(r.status).json({ statusCode: r.status, error: "immich_album_delete_failed", message: b.message || "删除相册失败" });
    }
    invalidateUserPhotosReadCache(user.id, { allUsersAlbums: true });
    try {
      albumMetaStore.remove(user.id, albumId);
    } catch {}
    return res.json({ ok: true });
  } catch (err) {
    return res.status(502).json({ statusCode: 502, error: "immich_unreachable", message: `删除相册失败：${err.message}` });
  }
}));

// 封面和识别头像都走可撤销的相册缩略图路径；不回退到个人图库或另一册的照片。
function albumCoverThumbUrl(album) {
  const id = album.albumThumbnailAssetId;
  return typeof id === "string" && UUID_RE.test(id)
    ? `/api/family/photos/assets/${id}/thumbnail?albumId=${encodeURIComponent(album.id)}` : null;
}

function albumSubjectType(kind) {
  return kind === "pets" ? "pet" : kind === "people" ? "person" : null;
}

// 为相册列表补齐当前账号自己的置顶与标签，以及只读的自动分类标识（宠物/人物相册、智能规则）。
// 置顶与标签只按 userId 读取，绝不读取其他账号的记录。
function decorateAlbumsWithMeta(userId, viewerOwner, list) {
  let metas = new Map();
  let rules = new Map();
  const kinds = new Map();
  try {
    metas = albumMetaStore.forUser(userId);
  } catch {}
  try {
    rules = getAllAlbumSmartRules(userId, viewerOwner);
  } catch {}
  try {
    const owner = String(viewerOwner || "").trim();
    if (owner) {
      for (const pair of albumReview.pairs(hubDb, owner)) {
        for (const id of Array.isArray(pair.albums) ? pair.albums : []) kinds.set(id, pair.kind);
      }
    }
    const byOwner = new Map();
    for (const a of list) {
      if (!a || a.isOwned || !a.ownerId || kinds.has(a.id)) continue;
      if (!byOwner.has(a.ownerId)) byOwner.set(a.ownerId, []);
      byOwner.get(a.ownerId).push(a.id);
    }
    for (const [otherOwner, ids] of byOwner) {
      for (const [id, kind] of albumReview.kindsAmong(hubDb, otherOwner, ids)) {
        if (!kinds.has(id)) kinds.set(id, kind);
      }
    }
  } catch {}
  return list.map((a) => {
    const meta = metas.get(a.id);
    const kind = kinds.get(a.id);
    const rule = rules.get(a.id);
    return {
      ...a,
      pinned: Boolean(meta && meta.pinned),
      tags: meta ? meta.tags.slice() : [],
      subjectType: albumSubjectType(kind),
      hasSmartRule: Boolean(rule && rule.matchMode !== "off"),
    };
  });
}

// 整理相册（置顶 / 标签）前确认当前账号确实能看到这本相册：自有或已被共享为成员。
async function verifyAlbumVisibleForMeta(albumId, row) {
  const expectedOwner = String((row && row.immich_user_id) || "").trim();
  if (!expectedOwner) return { ok: false, status: 403, error: "album_forbidden", message: "无权整理该相册" };
  try {
    const r = await fetchImmichNoRedirect(
      `${IMMICH_INTERNAL_URL}/api/albums/${encodeURIComponent(albumId)}?withoutAssets=true`,
      row.api_key,
      { method: "GET", timeoutMs: 15000 }
    );
    if (r.status === 404 || r.status === 400) {
      try { await r.body?.cancel(); } catch {}
      return { ok: false, status: 404, error: "album_not_found", message: "相册不存在" };
    }
    if (r.status === 401 || r.status === 403) {
      try { await r.body?.cancel(); } catch {}
      return { ok: false, status: 403, error: "album_forbidden", message: "无权整理该相册" };
    }
    if (!r.ok) {
      try { await r.body?.cancel(); } catch {}
      return { ok: false, status: 502, error: "immich_album_failed", message: `校验相册失败 (${r.status})` };
    }
    const album = await r.json().catch(() => null);
    if (!album || typeof album !== "object" || Array.isArray(album) || String(album.id || "") !== albumId) {
      return { ok: false, status: 502, error: "immich_album_failed", message: "相册信息异常" };
    }
    const own = parseAlbumOwnership(album, expectedOwner);
    if (!own.isMember) return { ok: false, status: 403, error: "album_forbidden", message: "无权整理该相册" };
    return { ok: true, own };
  } catch (err) {
    if (err && err.code === "IMMICH_REDIRECT") {
      return { ok: false, status: 502, error: "immich_redirect_blocked", message: "云相册响应异常" };
    }
    return { ok: false, status: 502, error: "immich_unreachable", message: `校验相册失败：${err.message}` };
  }
}

app.patch("/api/family/photos/albums/:albumId/meta", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const row = getUserImmichKeyRow(user);
  if (!row) return res.status(400).json({ statusCode: 400, error: "immich_not_linked", message: "当前账号尚未绑定云相册" });
  const albumId = String(req.params.albumId || "").trim();
  if (!UUID_RE.test(albumId)) return res.status(400).json({ statusCode: 400, error: "invalid_album_id", message: "无效的相册 ID" });
  const parsed = albumMeta.parseMetaPatch(req.body);
  if (parsed.error) return res.status(400).json({ statusCode: 400, error: "invalid_album_meta", message: parsed.error });
  const check = await verifyAlbumVisibleForMeta(albumId, row);
  if (!check.ok) return res.status(check.status).json({ statusCode: check.status, error: check.error, message: check.message });
  const live = getUserImmichKeyRow(user);
  if (!live || live.api_key !== row.api_key || live.immich_user_id !== row.immich_user_id) {
    return res.status(503).json({ statusCode: 503, error: "concurrent_update_retry", message: "云相册绑定已变更，请重试" });
  }
  try {
    const saved = albumMetaStore.update(user.id, albumId, parsed.patch);
    return res.json({ ok: true, albumId, pinned: saved.pinned, tags: saved.tags });
  } catch (err) {
    if (err && err.code === "ALBUM_META_LIMIT") {
      return res.status(400).json({ statusCode: 400, error: "album_meta_limit", message: "整理过的相册数量已达上限" });
    }
    if (err && err.code === "ALBUM_TAG_LIMIT") {
      return res.status(400).json({ statusCode: 400, error: "invalid_album_meta", message: err.message });
    }
    return res.status(500).json({ statusCode: 500, error: "album_meta_write_failed", message: "保存失败，请稍后重试" });
  }
}));

// 在当前账号的全部相册里重命名或删除一个自定义标签（只影响自己的标签）。
app.patch("/api/family/photos/album-tags", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const body = req.body;
  const bad = (message) => res.status(400).json({ statusCode: 400, error: "invalid_album_tag", message });
  if (!body || typeof body !== "object" || Array.isArray(body)) return bad("请求格式无效");
  if (Object.keys(body).some((k) => k !== "from" && k !== "to") || !Object.prototype.hasOwnProperty.call(body, "to")) {
    return bad("请求格式无效");
  }
  const from = albumMeta.normalizeTag(body.from);
  if (from.error) return bad(from.error);
  let to = null;
  if (body.to !== null) {
    const r = albumMeta.normalizeTag(body.to);
    if (r.error) return bad(r.error);
    to = r.tag;
  }
  try {
    const out = albumMetaStore.renameTag(user.id, from.tag, to);
    return res.json({ ok: true, changed: out.changed, from: from.tag, to });
  } catch {
    return res.status(500).json({ statusCode: 500, error: "album_meta_write_failed", message: "保存失败，请稍后重试" });
  }
}));

async function verifyAlbumWritePermission(albumId, row) {
  const expectedOwner = String((row && row.immich_user_id) || "").trim();
  if (!expectedOwner) {
    return { ok: false, status: 403, error: "album_add_forbidden", message: "无权向该相册添加照片" };
  }
  try {
    const r = await fetchImmichNoRedirect(
      `${IMMICH_INTERNAL_URL}/api/albums/${encodeURIComponent(albumId)}?withoutAssets=true`,
      row.api_key,
      { method: "GET", timeoutMs: 15000 }
    );
    if (r.status === 404) {
      return { ok: false, status: 404, error: "album_not_found", message: "相册不存在" };
    }
    if (r.status === 401 || r.status === 403) {
      return { ok: false, status: 403, error: "album_add_forbidden", message: "无权向该相册添加照片" };
    }
    if (r.status === 400) {
      const b = await r.json().catch(() => ({}));
      const msg = String((b && b.message) || "").toLowerCase();
      if (msg.includes("not found") || msg.includes("no album") || msg.includes("access") || msg.includes("permission")) {
        return { ok: false, status: 403, error: "album_add_forbidden", message: "无权向该相册添加照片" };
      }
      return { ok: false, status: 400, error: "immich_album_add_failed", message: (b && b.message) || "相册校验失败" };
    }
    if (!r.ok) {
      return { ok: false, status: 502, error: "immich_album_failed", message: `校验相册权限失败 (${r.status})` };
    }
    const album = await r.json().catch(() => null);
    if (!album || typeof album !== "object" || Array.isArray(album)) {
      return { ok: false, status: 502, error: "immich_album_failed", message: "相册权限信息异常" };
    }
    const own = parseAlbumOwnership(album, expectedOwner);
    const canWrite = Boolean(own.isOwned || (own.isMember && own.role === "editor"));
    if (!canWrite) {
      return {
        ok: false,
        status: 403,
        error: "album_add_forbidden",
        message: own.isMember
          ? "没有向该共享相册添加照片的权限，请让相册所有者开启编辑权限"
          : "无权向该相册添加照片（仅支持自有相册或有添加权限的共享相册）",
      };
    }
    return { ok: true, album, own };
  } catch (err) {
    if (err && err.code === "IMMICH_REDIRECT") {
      return { ok: false, status: 502, error: "immich_redirect_blocked", message: "云相册响应异常" };
    }
    return { ok: false, status: 502, error: "immich_unreachable", message: `校验相册权限失败：${err.message}` };
  }
}

app.post("/api/family/photos/albums/:albumId/assets", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const row = getUserImmichKeyRow(user);
  if (!row) return res.status(400).json({ statusCode: 400, error: "immich_not_linked", message: "当前账号尚未绑定云相册" });
  const albumId = String(req.params.albumId || "").trim();
  if (!UUID_RE.test(albumId)) return res.status(400).json({ statusCode: 400, error: "invalid_album_id", message: "无效的相册 ID" });
  if (!req.body || !Array.isArray(req.body.ids)) {
    return res.status(400).json({ statusCode: 400, error: "invalid_ids", message: "请选择照片" });
  }
  const rawIds = req.body.ids;
  if (rawIds.length > MAX_ALBUM_WRITE_ASSET_IDS) {
    return res.status(400).json({
      statusCode: 400,
      error: "too_many_asset_ids",
      max: MAX_ALBUM_WRITE_ASSET_IDS,
      message: `单次最多支持 ${MAX_ALBUM_WRITE_ASSET_IDS} 张照片`,
    });
  }
  const parsedIds = parseStrictUuidIdList(rawIds);
  if (!parsedIds.ok) {
    return res.status(400).json({ statusCode: 400, error: "invalid_ids", message: "照片列表包含无效 ID" });
  }
  const ids = parsedIds.ids;
  if (ids.length === 0) return res.status(400).json({ statusCode: 400, error: "invalid_ids", message: "请选择照片" });
  const rawDismissClusterKey = req.body && req.body.dismissClusterKey !== undefined ? req.body.dismissClusterKey : "";
  const dismissClusterKey = typeof rawDismissClusterKey === "string" ? rawDismissClusterKey.trim() : "";
  if (
    req.body &&
    req.body.dismissClusterKey !== undefined &&
    req.body.dismissClusterKey !== null &&
    req.body.dismissClusterKey !== "" &&
    (typeof req.body.dismissClusterKey !== "string" || !/^\d{4}-\d{2}-\d{2}\.\.\d{4}-\d{2}-\d{2}$/.test(dismissClusterKey))
  ) {
    return res.status(400).json({ statusCode: 400, error: "invalid_cluster_key", message: "无效的日期分组标识" });
  }
  const perm = await verifyAlbumWritePermission(albumId, row);
  if (!perm.ok) {
    return res.status(perm.status).json({
      statusCode: perm.status,
      error: perm.error,
      message: perm.message,
    });
  }
  const batchRes = await addAssetsToImmichAlbumBatched(albumId, ids, row.api_key);
  if (batchRes.allFailed) {
    const status = batchRes.errorStatus || 502;
    // 共享相册的查看者（非编辑者）无权加入：给出明确提示，前端保留建议卡片而不是误报成功。
    if ((status === 400 || status === 403) && /access|permission|forbidden/i.test(batchRes.errorMessage || "")) {
      return res.status(403).json({
        statusCode: 403,
        error: "album_add_forbidden",
        failedCount: batchRes.failedCount,
        failedIds: batchRes.failedIds,
        total: ids.length,
        message: "没有向该共享相册添加照片的权限，请让相册所有者开启编辑权限",
      });
    }
    const errCode = status === 502 ? "immich_unreachable" : "immich_album_add_failed";
    return res.status(status).json({
      statusCode: status,
      error: errCode,
      failedCount: batchRes.failedCount,
      failedIds: batchRes.failedIds,
      total: ids.length,
      message: batchRes.errorMessage || "加入相册失败",
    });
  }
  if (!perm.own.isOwned) {
    const failedSet = new Set(Array.isArray(batchRes.failedIds) ? batchRes.failedIds : []);
    const succeededIds = ids.filter((id) => !failedSet.has(id));
    if (succeededIds.length > 0) {
      recordSharedOrganizedAssets(user.id, row.immich_user_id, succeededIds);
    }
  }
  if (dismissClusterKey && batchRes.failedCount === 0) {
    hubDb
      .prepare("INSERT OR REPLACE INTO photo_rec_dismissals (user_id, rec_type, rec_key, created_at) VALUES (?, ?, ?, ?)")
      .run(String(user.id), "new_cluster", dismissClusterKey, Date.now());
  }
  invalidateUserPhotosReadCache(user.id, { allUsersAlbums: true });
  if (batchRes.failedCount > 0) {
    return res.status(207).json({
      ok: false,
      partial: true,
      added: batchRes.added,
      duplicates: batchRes.duplicates,
      failedCount: batchRes.failedCount,
      failedIds: batchRes.failedIds,
      total: ids.length,
      message: `已加入 ${batchRes.added} 张，另有 ${batchRes.failedCount} 张加入失败`,
    });
  }
  return res.json({
    ok: true,
    partial: false,
    added: batchRes.added,
    duplicates: batchRes.duplicates,
    failedCount: 0,
    total: ids.length,
    ...(dismissClusterKey ? { dismissedClusterKey: dismissClusterKey } : {}),
  });
}));

app.delete("/api/family/photos/albums/:albumId/assets", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const row = getUserImmichKeyRow(user);
  if (!row) return res.status(400).json({ statusCode: 400, error: "immich_not_linked", message: "当前账号尚未绑定云相册" });
  const albumId = String(req.params.albumId || "").trim();
  if (!UUID_RE.test(albumId)) return res.status(400).json({ statusCode: 400, error: "invalid_album_id", message: "无效的相册 ID" });
  const rawIds = req.body && Array.isArray(req.body.ids) ? req.body.ids : [];
  const ids = [...new Set(rawIds.map((x) => String(x || "").trim()).filter((x) => UUID_RE.test(x)))].slice(0, 500);
  if (ids.length === 0) return res.status(400).json({ statusCode: 400, error: "invalid_ids", message: "请选择照片" });
  try {
    const r = await fetchImmichNoRedirect(`${IMMICH_INTERNAL_URL}/api/albums/${albumId}/assets`, row.api_key, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids }),
      timeoutMs: 20000,
    });
    const b = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(r.status).json({ statusCode: r.status, error: "immich_album_remove_failed", message: b.message || "移出相册失败" });
    recordExistingAssetDismissals(user.id, row.immich_user_id, albumId, ids);
    clearSharedOrganizedAssets(user.id, row.immich_user_id, ids);
    invalidateUserPhotosReadCache(user.id, { allUsersAlbums: true });
    return res.json({ ok: true, count: ids.length });
  } catch (err) {
    return res.status(502).json({ statusCode: 502, error: "immich_unreachable", message: `移出相册失败：${err.message}` });
  }
}));

app.get("/api/family/photos/users", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const row = getUserImmichKeyRow(user);
  if (!row) return res.json({ users: [] });
  try {
    const list = await fetchImmichJson(`${IMMICH_INTERNAL_URL}/api/users`, row.api_key, undefined, 15000);
    const meId = String(row.immich_user_id || "").trim();
    const users = (Array.isArray(list) ? list : []).map((u) => ({
      id: u.id,
      name: u.name || u.email || "家庭成员",
      email: u.email || "",
      isMe: String(u.id || "").trim() === meId,
    }));
    return res.json({ users });
  } catch (err) {
    return res.status(502).json({ statusCode: 502, error: "immich_users_failed", message: `读取成员失败：${err.message}` });
  }
}));

app.post("/api/family/photos/albums/:albumId/users", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const row = getUserImmichKeyRow(user);
  if (!row) return res.status(400).json({ statusCode: 400, error: "immich_not_linked", message: "当前账号尚未绑定云相册" });
  const albumId = String(req.params.albumId || "").trim();
  const userId = String((req.body && req.body.userId) || "").trim();
  const role = req.body && req.body.role === "editor" ? "editor" : "viewer";
  if (!UUID_RE.test(albumId) || !UUID_RE.test(userId)) {
    return res.status(400).json({ statusCode: 400, error: "invalid_params", message: "无效的相册或成员 ID" });
  }
  try {
    const r = await fetchImmichNoRedirect(`${IMMICH_INTERNAL_URL}/api/albums/${albumId}/users`, row.api_key, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ albumUsers: [{ userId, role }] }),
      timeoutMs: 15000,
    });
    const b = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(r.status).json({ statusCode: r.status, error: "immich_share_album_failed", message: b.message || "共享相册失败" });
    invalidateUserPhotosReadCache(user.id, { allUsersAlbums: true });
    return res.json({ ok: true });
  } catch (err) {
    return res.status(502).json({ statusCode: 502, error: "immich_unreachable", message: `共享相册失败：${err.message}` });
  }
}));

app.delete("/api/family/photos/albums/:albumId/users/:userId", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const row = getUserImmichKeyRow(user);
  if (!row) return res.status(400).json({ statusCode: 400, error: "immich_not_linked", message: "当前账号尚未绑定云相册" });
  const albumId = String(req.params.albumId || "").trim();
  const userId = String(req.params.userId || "").trim();
  if (!UUID_RE.test(albumId) || !UUID_RE.test(userId)) {
    return res.status(400).json({ statusCode: 400, error: "invalid_params", message: "无效的相册或成员 ID" });
  }
  try {
    const r = await fetchImmichNoRedirect(`${IMMICH_INTERNAL_URL}/api/albums/${albumId}/user/${userId}`, row.api_key, {
      method: "DELETE",
      timeoutMs: 15000,
    });
    if (!r.ok && r.status !== 204) {
      const b = await r.json().catch(() => ({}));
      return res.status(r.status).json({ statusCode: r.status, error: "immich_unshare_failed", message: b.message || "移除成员失败" });
    }
    invalidateUserPhotosReadCache(user.id, { allUsersAlbums: true });
    return res.json({ ok: true });
  } catch (err) {
    return res.status(502).json({ statusCode: 502, error: "immich_unreachable", message: `移除成员失败：${err.message}` });
  }
}));

app.get("/api/family/photos/shared-links", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const row = getUserImmichKeyRow(user);
  if (!row) return res.json({ links: [], ready: false });
  try {
    const list = await fetchImmichJson(`${IMMICH_INTERNAL_URL}/api/shared-links`, row.api_key, undefined, 15000);
    const links = (Array.isArray(list) ? list : []).map((l) => {
      const firstAsset = Array.isArray(l.assets) && l.assets[0] ? l.assets[0] : null;
      const thumbAssetId =
        (l.album && l.album.albumThumbnailAssetId && UUID_RE.test(String(l.album.albumThumbnailAssetId)) && String(l.album.albumThumbnailAssetId)) ||
        (firstAsset && firstAsset.id && UUID_RE.test(String(firstAsset.id)) && String(firstAsset.id)) ||
        "";
      const thumbQs = l.album && l.album.id && UUID_RE.test(String(l.album.id)) ? `?albumId=${encodeURIComponent(l.album.id)}` : "";
      return {
        id: l.id,
        key: l.key,
        type: l.type || "INDIVIDUAL",
        url: `${PHOTOS_PUBLIC_URL}/share/${encodeURIComponent(l.key)}`,
        description: l.description || "",
        expiresAt: l.expiresAt || null,
        hasPassword: Boolean(l.password),
        allowDownload: l.allowDownload !== false,
        allowUpload: Boolean(l.allowUpload),
        showMetadata: l.showMetadata !== false,
        albumId: (l.album && l.album.id) || null,
        albumName: (l.album && l.album.albumName) || "",
        assetCount: l.album ? Number(l.album.assetCount || 0) : (Array.isArray(l.assets) ? l.assets.length : 0),
        createdAt: l.createdAt || "",
        thumbUrl: thumbAssetId ? `/api/family/photos/assets/${thumbAssetId}/thumbnail${thumbQs}` : null,
      };
    });
    links.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
    return res.json({ links, ready: true });
  } catch (err) {
    return res.status(502).json({ statusCode: 502, error: "immich_links_failed", message: `读取公开链接失败：${err.message}` });
  }
}));

app.post("/api/family/photos/shared-links", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const row = getUserImmichKeyRow(user);
  if (!row) return res.status(400).json({ statusCode: 400, error: "immich_not_linked", message: "当前账号尚未绑定云相册" });
  const type = req.body && req.body.type === "ALBUM" ? "ALBUM" : "INDIVIDUAL";
  const payload = {
    type,
    allowDownload: req.body && req.body.allowDownload === false ? false : true,
    allowUpload: Boolean(req.body && req.body.allowUpload === true),
    showMetadata: req.body && req.body.showMetadata === false ? false : true,
  };
  if (type === "ALBUM") {
    const albumId = String((req.body && req.body.albumId) || "").trim();
    if (!UUID_RE.test(albumId)) return res.status(400).json({ statusCode: 400, error: "invalid_album_id", message: "无效的相册 ID" });
    payload.albumId = albumId;
  } else {
    const rawIds = req.body && Array.isArray(req.body.assetIds) ? req.body.assetIds : [];
    const assetIds = [...new Set(rawIds.map((x) => String(x || "").trim()).filter((x) => UUID_RE.test(x)))].slice(0, 500);
    if (assetIds.length === 0) return res.status(400).json({ statusCode: 400, error: "invalid_ids", message: "请选择至少一张照片" });
    payload.assetIds = assetIds;
  }
  const desc = req.body && typeof req.body.description === "string" ? req.body.description.trim().slice(0, 200) : "";
  if (desc) payload.description = desc;
  const pwd = req.body && typeof req.body.password === "string" ? req.body.password.trim().slice(0, 80) : "";
  if (pwd) payload.password = pwd;
  const expHours = Number(req.body && req.body.expireHours);
  if (Number.isFinite(expHours) && expHours > 0 && expHours <= 24 * 365) {
    payload.expiresAt = new Date(Date.now() + expHours * 3600 * 1000).toISOString();
  }
  try {
    const r = await fetchImmichNoRedirect(`${IMMICH_INTERNAL_URL}/api/shared-links`, row.api_key, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      timeoutMs: 15000,
    });
    const b = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(r.status).json({ statusCode: r.status, error: "immich_link_create_failed", message: b.message || "生成公开链接失败" });
    return res.status(201).json({
      id: b.id,
      key: b.key,
      url: `${PHOTOS_PUBLIC_URL}/share/${encodeURIComponent(b.key)}`,
      expiresAt: b.expiresAt || null,
      hasPassword: Boolean(b.password),
      allowDownload: b.allowDownload !== false,
    });
  } catch (err) {
    return res.status(502).json({ statusCode: 502, error: "immich_unreachable", message: `生成公开链接失败：${err.message}` });
  }
}));

app.delete("/api/family/photos/shared-links/:linkId", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const row = getUserImmichKeyRow(user);
  if (!row) return res.status(400).json({ statusCode: 400, error: "immich_not_linked", message: "当前账号尚未绑定云相册" });
  const linkId = String(req.params.linkId || "").trim();
  if (!UUID_RE.test(linkId)) return res.status(400).json({ statusCode: 400, error: "invalid_link_id", message: "无效的链接 ID" });
  try {
    const r = await fetchImmichNoRedirect(`${IMMICH_INTERNAL_URL}/api/shared-links/${linkId}`, row.api_key, {
      method: "DELETE",
      timeoutMs: 15000,
    });
    if (!r.ok && r.status !== 204) {
      const b = await r.json().catch(() => ({}));
      return res.status(r.status).json({ statusCode: r.status, error: "immich_link_delete_failed", message: b.message || "撤销公开链接失败" });
    }
    return res.json({ ok: true });
  } catch (err) {
    return res.status(502).json({ statusCode: 502, error: "immich_unreachable", message: `撤销公开链接失败：${err.message}` });
  }
}));

app.get("/api/family/photos/shared-links/:key/qr.svg", asyncHandler(async (req, res) => {
  const user = getAuthUser(req);
  if (!user) return res.status(401).end();
  const key = String(req.params.key || "").trim();
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(key)) return res.status(400).end();
  const url = `${PHOTOS_PUBLIC_URL}/share/${encodeURIComponent(key)}`;
  const svg = renderSolidQrSvg(url, { margin: 2, width: 280, dark: "#1c1917", light: "#ffffff" });
  res.set("Content-Type", "image/svg+xml; charset=utf-8");
  res.set("Cache-Control", "private, max-age=3600");
  return res.send(svg);
}));

app.get("/api/family/photos/shared-links/:key/qr.png", asyncHandler(async (req, res) => {
  const user = getAuthUser(req);
  if (!user) return res.status(401).end();
  const key = String(req.params.key || "").trim();
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(key)) return res.status(400).end();
  const url = `${PHOTOS_PUBLIC_URL}/share/${encodeURIComponent(key)}`;
  const buf = await QRCode.toBuffer(url, { type: "png", margin: 2, width: 512, color: { dark: "#1c1917", light: "#ffffff" } });
  res.set("Content-Type", "image/png");
  res.set("Cache-Control", "private, max-age=3600");
  return res.send(buf);
}));

// === Phase 2: AI Semantic Search, People/Faces, Places, Memories, Partner Sharing ===
app.post("/api/family/photos/search", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  res.set("Vary", "Cookie");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const row = getUserImmichKeyRow(user);
  if (!row) return res.json({ items: [], total: 0, ready: false });
  const query = req.body && typeof req.body.query === "string" ? req.body.query.trim().slice(0, 120) : "";
  const city = req.body && typeof req.body.city === "string" ? req.body.city.trim().slice(0, 80) : "";
  const country = req.body && typeof req.body.country === "string" ? req.body.country.trim().slice(0, 80) : "";
  const personId = req.body && typeof req.body.personId === "string" ? req.body.personId.trim() : "";
  const takenAfterRaw = req.body && typeof req.body.takenAfter === "string" ? req.body.takenAfter.trim() : "";
  const takenBeforeRaw = req.body && typeof req.body.takenBefore === "string" ? req.body.takenBefore.trim() : "";
  const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
  if (takenAfterRaw && !DATE_ONLY_RE.test(takenAfterRaw)) {
    return res.status(400).json({ statusCode: 400, error: "invalid_date", message: "无效的开始日期" });
  }
  if (takenBeforeRaw && !DATE_ONLY_RE.test(takenBeforeRaw)) {
    return res.status(400).json({ statusCode: 400, error: "invalid_date", message: "无效的结束日期" });
  }
  if (personId && !UUID_RE.test(personId)) {
    return res.status(400).json({ statusCode: 400, error: "invalid_person_id", message: "无效的人物 ID" });
  }
  const page = Math.max(1, Math.min(20, parseInt(String((req.body && req.body.page) || 1), 10) || 1));
  const size = Math.max(1, Math.min(1000, parseInt(String((req.body && req.body.size) || 200), 10) || 200));
  if (!query && !city && !country && !personId && !takenAfterRaw && !takenBeforeRaw) {
    return res.status(400).json({ statusCode: 400, error: "empty_search", message: "请输入搜索关键词、日期范围或选择人物/地点" });
  }
  const expectedOwner = String(row.immich_user_id || "").trim();
  try {
    let endpoint = `${IMMICH_INTERNAL_URL}/api/search/metadata`;
    let payload = { page, size, withExif: true, isTrashed: false, order: "desc" };
    if (query) {
      endpoint = `${IMMICH_INTERNAL_URL}/api/search/smart`;
      payload = { query, page, size, withExif: true, isTrashed: false };
    }
    if (personId) payload.personIds = [personId];
    if (city) payload.city = city;
    if (country) payload.country = country;
    if (takenAfterRaw) payload.takenAfter = `${takenAfterRaw}T00:00:00.000Z`;
    if (takenBeforeRaw) payload.takenBefore = `${takenBeforeRaw}T23:59:59.999Z`;

    const r = await fetchImmichNoRedirect(endpoint, row.api_key, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      timeoutMs: 25000,
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) {
      return res.status(502).json({ statusCode: 502, error: "immich_search_failed", message: body.message || `搜索失败 (${r.status})` });
    }
    const rawItems = (body && body.assets && Array.isArray(body.assets.items)) ? body.assets.items : [];
    const items = rawItems
      .filter((a) => a && a.isTrashed !== true && (!expectedOwner || String(a.ownerId || "").trim() === expectedOwner))
      .map((a) => normalizeImmichAlbumAsset(a, "", expectedOwner))
      .filter(Boolean);
    return res.json({
      items,
      total: Number((body && body.assets && body.assets.total) || items.length),
      hasMore: Boolean(body && body.assets && body.assets.nextPage),
      page,
      ready: true,
    });
  } catch (err) {
    if (err && err.code === "IMMICH_REDIRECT") {
      return res.status(502).json({ statusCode: 502, error: "immich_redirect_blocked", message: "云相册响应异常" });
    }
    return res.status(502).json({ statusCode: 502, error: "immich_unreachable", message: `搜索失败：${err.message}` });
  }
}));

app.get("/api/family/photos/people", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  res.set("Vary", "Cookie");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const unboundPeople = { people: [], total: 0, ready: false };
  if (!getUserImmichKeyRow(user)) return res.json(unboundPeople);
  const withHidden = req.query && String(req.query.withHidden || "") === "true";
  const closestPersonId = req.query && typeof req.query.closestPersonId === "string" ? req.query.closestPersonId.trim() : "";
  if (closestPersonId && !UUID_RE.test(closestPersonId)) {
    return res.status(400).json({ statusCode: 400, error: "invalid_person_id", message: "无效的人物 ID" });
  }
  const bypass = parseRefreshBypassQuery(req, res);
  if (bypass === null) return;
  const querySuffix = `h=${withHidden ? 1 : 0}&c=${closestPersonId}`;
  try {
    const out = await hubReadCache.execute({
      scope: "photos:people",
      userId: user.id,
      resolveAttempt: () => resolveLiveImmichBindingAttempt(user, querySuffix, unboundPeople),
      bypassCache: bypass,
      req,
      res,
      producer: async (signal, _startRev, attemptState) => {
        const liveRow = attemptState && attemptState.row;
        if (!liveRow || !liveRow.api_key) {
          return { status: 200, cacheable: false, payload: unboundPeople };
        }
        const qs = new URLSearchParams({ size: "150", withHidden: withHidden ? "true" : "false" });
        if (closestPersonId) qs.set("closestPersonId", closestPersonId);
        const data = await fetchImmichJson(`${IMMICH_INTERNAL_URL}/api/people?${qs.toString()}`, liveRow.api_key, signal, 15000);
        const list = Array.isArray(data && data.people) ? data.people : Array.isArray(data) ? data : [];
        const people = list
          .filter((p) => p && UUID_RE.test(String(p.id || "")) && (withHidden || !p.isHidden))
          .map((p) => ({
            id: String(p.id),
            name: String(p.name || "").trim(),
            isHidden: Boolean(p.isHidden),
            isFavorite: Boolean(p.isFavorite),
            birthDate: p.birthDate || null,
            thumbUrl: `/api/family/photos/people/${encodeURIComponent(p.id)}/thumbnail`,
          }));
        if (!closestPersonId) {
          people.sort((a, b) => {
            if (Boolean(a.name) !== Boolean(b.name)) return a.name ? -1 : 1;
            return 0;
          });
        }
        return { status: 200, payload: { people, total: Number((data && data.total) || people.length), ready: true } };
      },
    });
    if (res.writableEnded) return;
    return res.status(out.status).json(out.payload);
  } catch (err) {
    if (res.headersSent || res.writableEnded) return;
    return res.status(502).json({ statusCode: 502, error: "immich_people_failed", message: `读取人物失败：${err.message}` });
  }
}));

app.post("/api/family/photos/people/bulk-hide", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const row = getUserImmichKeyRow(user);
  if (!row) return res.status(400).json({ statusCode: 400, error: "immich_not_linked", message: "当前账号尚未绑定云相册" });
  const rawIds = req.body && Array.isArray(req.body.ids) ? req.body.ids : [];
  const ids = [...new Set(rawIds.map((x) => String(x || "").trim()).filter((x) => UUID_RE.test(x)))].slice(0, 100);
  if (ids.length === 0) return res.status(400).json({ statusCode: 400, error: "invalid_ids", message: "请选择至少一位人物" });
  const isHidden = req.body && req.body.isHidden === false ? false : true;
  try {
    const r = await fetchImmichNoRedirect(`${IMMICH_INTERNAL_URL}/api/people`, row.api_key, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ people: ids.map((id) => ({ id, isHidden })) }),
      timeoutMs: 20000,
    });
    if (!r.ok && r.status !== 204) {
      const b = await r.json().catch(() => ({}));
      return res.status(502).json({ statusCode: 502, error: "immich_people_hide_failed", message: b.message || `更新人物失败 (${r.status})` });
    }
    invalidateUserPhotosReadCache(user.id, { mediaChanged: true });
    return res.json({ ok: true, count: ids.length, isHidden, mediaRev: getUserMediaRev(user) });
  } catch (err) {
    return res.status(502).json({ statusCode: 502, error: "immich_unreachable", message: `更新人物失败：${err.message}` });
  }
}));

app.post("/api/family/photos/people/:personId/merge", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const row = getUserImmichKeyRow(user);
  if (!row) return res.status(400).json({ statusCode: 400, error: "immich_not_linked", message: "当前账号尚未绑定云相册" });
  const targetId = String(req.params.personId || "").trim();
  if (!UUID_RE.test(targetId)) return res.status(400).json({ statusCode: 400, error: "invalid_person_id", message: "无效的目标人物 ID" });
  const rawIds = req.body && Array.isArray(req.body.ids) ? req.body.ids : [];
  const ids = [...new Set(rawIds.map((x) => String(x || "").trim()).filter((x) => UUID_RE.test(x) && x !== targetId))].slice(0, 50);
  if (ids.length === 0) return res.status(400).json({ statusCode: 400, error: "invalid_ids", message: "请选择要合并的来源人物" });
  try {
    const r = await fetchImmichNoRedirect(`${IMMICH_INTERNAL_URL}/api/people/${targetId}/merge`, row.api_key, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids }),
      timeoutMs: 25000,
    });
    const b = await r.json().catch(() => ({}));
    if (!r.ok) {
      return res.status(502).json({ statusCode: 502, error: "immich_people_merge_failed", message: b.message || `合并人物失败 (${r.status})` });
    }
    invalidateUserPhotosReadCache(user.id, { mediaChanged: true });
    return res.json({ ok: true, targetId, merged: ids.length, mediaRev: getUserMediaRev(user) });
  } catch (err) {
    return res.status(502).json({ statusCode: 502, error: "immich_unreachable", message: `合并人物失败：${err.message}` });
  }
}));

app.get("/api/family/photos/people/:personId/thumbnail", asyncHandler(async (req, res) => {
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const row = getUserImmichKeyRow(user);
  if (!row) return res.status(412).json({ statusCode: 412, error: "immich_not_configured", message: "当前账号未配置云相册" });
  const bindingSnap = captureImmichBindingSnapshot(user, row);
  if (!bindingSnap) return res.status(412).json({ statusCode: 412, error: "immich_not_configured", message: "当前账号未配置云相册" });
  const personId = String(req.params.personId || "").trim();
  if (!UUID_RE.test(personId)) return res.status(400).json({ statusCode: 400, error: "invalid_person_id", message: "无效的人物 ID" });
  const mediaRev = bindingSnap.mediaRev;
  const reqMr = req.query && typeof req.query.mr === "string" ? req.query.mr.trim() : "";
  const isStaleRevision = Boolean(reqMr && mediaRev && reqMr !== mediaRev);
  await streamImmichResponse(
    req,
    res,
    `${IMMICH_INTERNAL_URL}/api/people/${personId}/thumbnail`,
    row.api_key,
    {
      forwardIfNoneMatch: true,
      fallbackContentEtag: true,
      headerTimeoutMs: 15000,
      cacheControl: isStaleRevision ? REVOCABLE_THUMB_CACHE_CONTROL : THUMB_CACHE_CONTROL,
      thumbOwnerUserId: user.id,
      thumbMediaRev: mediaRev,
      etagScope: `${user.id}:${row.immich_user_id}:${mediaRev}:person:${personId}`,
      verifyBeforeStream: () => verifyImmichBindingSnapshot(user, bindingSnap),
    }
  );
}));

app.patch("/api/family/photos/people/:personId", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const row = getUserImmichKeyRow(user);
  if (!row) return res.status(400).json({ statusCode: 400, error: "immich_not_linked", message: "当前账号尚未绑定云相册" });
  const personId = String(req.params.personId || "").trim();
  if (!UUID_RE.test(personId)) return res.status(400).json({ statusCode: 400, error: "invalid_person_id", message: "无效的人物 ID" });
  const payload = {};
  if (typeof (req.body && req.body.name) === "string") payload.name = req.body.name.trim().slice(0, 60);
  if (typeof (req.body && req.body.isHidden) === "boolean") payload.isHidden = req.body.isHidden;
  if (typeof (req.body && req.body.isFavorite) === "boolean") payload.isFavorite = req.body.isFavorite;
  try {
    const r = await fetchImmichNoRedirect(`${IMMICH_INTERNAL_URL}/api/people/${personId}`, row.api_key, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      timeoutMs: 15000,
    });
    const b = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(r.status).json({ statusCode: r.status, error: "immich_person_update_failed", message: b.message || "更新人物失败" });
    hubReadCache.invalidate({ scopes: ["photos:people", "photos:explore"], userId: user.id });
    return res.json({ ok: true, id: b.id || personId, name: b.name ?? payload.name ?? "" });
  } catch (err) {
    return res.status(502).json({ statusCode: 502, error: "immich_unreachable", message: `更新人物失败：${err.message}` });
  }
}));

app.get("/api/family/photos/explore", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  res.set("Vary", "Cookie");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const unboundExplore = { places: [], memories: [], ready: false };
  if (!getUserImmichKeyRow(user)) return res.json(unboundExplore);
  const bypass = parseRefreshBypassQuery(req, res);
  if (bypass === null) return;
  try {
    const out = await hubReadCache.execute({
      scope: "photos:explore",
      userId: user.id,
      resolveAttempt: () => resolveLiveImmichBindingAttempt(user, "explore", unboundExplore),
      bypassCache: bypass,
      req,
      res,
      producer: async (signal, _startRev, attemptState) => {
        const liveRow = attemptState && attemptState.row;
        if (!liveRow || !liveRow.api_key) {
          return { status: 200, cacheable: false, payload: unboundExplore };
        }
        const expectedOwner = String(liveRow.immich_user_id || "").trim();
        const [exploreOutcome, memoriesOutcome] = await Promise.all([
          fetchImmichJson(`${IMMICH_INTERNAL_URL}/api/search/explore`, liveRow.api_key, signal, 15000)
            .then((data) => ({ ok: true, data }))
            .catch(() => ({ ok: false, data: [] })),
          fetchImmichJson(`${IMMICH_INTERNAL_URL}/api/memories`, liveRow.api_key, signal, 15000)
            .then((data) => ({ ok: true, data }))
            .catch(() => ({ ok: false, data: [] })),
        ]);
        if (!exploreOutcome.ok && !memoriesOutcome.ok) {
          return {
            status: 502,
            cacheable: false,
            payload: { statusCode: 502, error: "immich_explore_failed", message: "读取探索内容失败" },
          };
        }
        const exploreRaw = exploreOutcome.data;
        const memoriesRaw = memoriesOutcome.data;
        const places = [];
        const cityGroup = (Array.isArray(exploreRaw) ? exploreRaw : []).find((g) => g && g.fieldName === "exifInfo.city");
        if (cityGroup && Array.isArray(cityGroup.items)) {
          for (const entry of cityGroup.items.slice(0, 40)) {
            const city = String((entry && entry.value) || "").trim();
            const aid = entry && entry.data && UUID_RE.test(String(entry.data.id || "")) ? String(entry.data.id) : "";
            if (!city) continue;
            if (aid && expectedOwner) setCachedOwnedAsset(expectedOwner, aid, { originalFileName: "" });
            places.push({
              city,
              assetId: aid,
              thumbUrl: aid ? `/api/family/photos/assets/${aid}/thumbnail` : null,
            });
          }
        }
        const memories = (Array.isArray(memoriesRaw) ? memoriesRaw : [])
          .filter((m) => m && Array.isArray(m.assets) && m.assets.length > 0)
          .map((m) => {
            const items = m.assets
              .filter((a) => a && (!expectedOwner || String(a.ownerId || "").trim() === expectedOwner))
              .map((a) => normalizeImmichAlbumAsset(a, "", expectedOwner))
              .filter(Boolean);
            const year = (m.data && m.data.year) || (m.memoryAt ? new Date(m.memoryAt).getFullYear() : "");
            const yearsAgo = year ? Math.max(1, new Date().getFullYear() - Number(year)) : null;
            const title = m.title || (yearsAgo ? `${yearsAgo} 年前的今天` : year ? `${year} 年回忆` : "往年今日");
            return {
              id: m.id,
              title,
              year: year || null,
              memoryAt: m.memoryAt || "",
              assetCount: items.length,
              coverUrl: items[0] ? items[0].thumbUrl : null,
              items,
            };
          })
          .filter((m) => m.items.length > 0);
        const degraded = !exploreOutcome.ok || !memoriesOutcome.ok;
        const payload = degraded
          ? { places, memories, ready: true, degraded: true, placesOk: exploreOutcome.ok, memoriesOk: memoriesOutcome.ok }
          : { places, memories, ready: true };
        return { status: 200, cacheable: !degraded, payload };
      },
    });
    if (res.writableEnded) return;
    return res.status(out.status).json(out.payload);
  } catch (err) {
    if (res.headersSent || res.writableEnded) return;
    return res.status(502).json({ statusCode: 502, error: "immich_explore_failed", message: `读取探索内容失败：${err.message}` });
  }
}));

app.get("/api/family/photos/partners", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  res.set("Vary", "Cookie");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const row = getUserImmichKeyRow(user);
  if (!row) return res.json({ sharedBy: [], sharedWith: [], ready: false });
  try {
    const [byMe, withMe] = await Promise.all([
      fetchImmichJson(`${IMMICH_INTERNAL_URL}/api/partners?direction=shared-by`, row.api_key, undefined, 15000).catch(() => []),
      fetchImmichJson(`${IMMICH_INTERNAL_URL}/api/partners?direction=shared-with`, row.api_key, undefined, 15000).catch(() => []),
    ]);
    const mapPartner = (p) => ({
      id: String(p.id || ""),
      name: String(p.name || p.email || "家庭成员"),
      email: String(p.email || ""),
      inTimeline: Boolean(p.inTimeline),
    });
    return res.json({
      sharedBy: (Array.isArray(byMe) ? byMe : []).filter((p) => p && p.id).map(mapPartner),
      sharedWith: (Array.isArray(withMe) ? withMe : []).filter((p) => p && p.id).map(mapPartner),
      ready: true,
    });
  } catch (err) {
    return res.status(502).json({ statusCode: 502, error: "immich_partners_failed", message: `读取伴侣共享失败：${err.message}` });
  }
}));

app.post("/api/family/photos/partners", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const row = getUserImmichKeyRow(user);
  if (!row) return res.status(400).json({ statusCode: 400, error: "immich_not_linked", message: "当前账号尚未绑定云相册" });
  const sharedWithId = String((req.body && req.body.sharedWithId) || "").trim();
  if (!UUID_RE.test(sharedWithId)) return res.status(400).json({ statusCode: 400, error: "invalid_user_id", message: "无效的成员 ID" });
  try {
    const r = await fetchImmichNoRedirect(`${IMMICH_INTERNAL_URL}/api/partners`, row.api_key, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sharedWithId }),
      timeoutMs: 15000,
    });
    const b = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(r.status).json({ statusCode: r.status, error: "immich_partner_add_failed", message: b.message || "开启伴侣共享失败" });
    invalidateUserPhotosReadCache(user.id, { allUsersAlbums: true, allUsersTimeline: true });
    return res.status(201).json({ ok: true, id: b.id || sharedWithId });
  } catch (err) {
    return res.status(502).json({ statusCode: 502, error: "immich_unreachable", message: `开启伴侣共享失败：${err.message}` });
  }
}));

app.put("/api/family/photos/partners/:partnerId", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const row = getUserImmichKeyRow(user);
  if (!row) return res.status(400).json({ statusCode: 400, error: "immich_not_linked", message: "当前账号尚未绑定云相册" });
  const partnerId = String(req.params.partnerId || "").trim();
  if (!UUID_RE.test(partnerId)) return res.status(400).json({ statusCode: 400, error: "invalid_partner_id", message: "无效的成员 ID" });
  const inTimeline = Boolean(req.body && req.body.inTimeline);
  try {
    const r = await fetchImmichNoRedirect(`${IMMICH_INTERNAL_URL}/api/partners/${partnerId}`, row.api_key, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ inTimeline }),
      timeoutMs: 15000,
    });
    const b = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(r.status).json({ statusCode: r.status, error: "immich_partner_update_failed", message: b.message || "更新伴侣共享失败" });
    invalidateUserPhotosReadCache(user.id, { allUsersAlbums: true, allUsersTimeline: true });
    return res.json({ ok: true, inTimeline });
  } catch (err) {
    return res.status(502).json({ statusCode: 502, error: "immich_unreachable", message: `更新伴侣共享失败：${err.message}` });
  }
}));

app.delete("/api/family/photos/partners/:partnerId", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const row = getUserImmichKeyRow(user);
  if (!row) return res.status(400).json({ statusCode: 400, error: "immich_not_linked", message: "当前账号尚未绑定云相册" });
  const partnerId = String(req.params.partnerId || "").trim();
  if (!UUID_RE.test(partnerId)) return res.status(400).json({ statusCode: 400, error: "invalid_partner_id", message: "无效的成员 ID" });
  try {
    const r = await fetchImmichNoRedirect(`${IMMICH_INTERNAL_URL}/api/partners/${partnerId}`, row.api_key, {
      method: "DELETE",
      timeoutMs: 15000,
    });
    if (!r.ok && r.status !== 204) {
      const b = await r.json().catch(() => ({}));
      return res.status(r.status).json({ statusCode: r.status, error: "immich_partner_delete_failed", message: b.message || "停止伴侣共享失败" });
    }
    invalidateUserPhotosReadCache(user.id, { allUsersAlbums: true, allUsersTimeline: true });
    return res.json({ ok: true });
  } catch (err) {
    return res.status(502).json({ statusCode: 502, error: "immich_unreachable", message: `停止伴侣共享失败：${err.message}` });
  }
}));

// === Smart Album Recommendations & Per-Album Auto-Add Rules ===
const PHOTO_REC_CACHE_TTL_MS = Math.max(
  50,
  parseInt(process.env.PHOTO_REC_CACHE_TTL_MS || String(5 * 60 * 1000), 10) || 5 * 60 * 1000
);
const PHOTO_REC_MAX_ACTIVE_ALBUMS = 15;
const PHOTO_REC_ALBUM_FETCH_CONCURRENCY = 5;
const PHOTO_REC_ALBUM_BUCKET_CONCURRENCY = 3;
const PHOTO_REC_ALBUM_FETCH_RETRIES = 2;
const PHOTO_REC_MAX_ALBUM_BUCKETS = 1200;
const PHOTO_REC_SMART_SEARCH_PAGE_SIZE = 1000;
const PHOTO_REC_SMART_SEARCH_MAX_PAGES = 5;
const PHOTO_REC_BUCKET_BATCH_CONCURRENCY = 5;
const PHOTO_REC_MAX_HISTORY_BUCKETS = 240;
const PHOTO_REC_MAX_BUCKET_ITEMS = Math.max(
  1,
  parseInt(process.env.PHOTO_REC_MAX_BUCKET_ITEMS || "10000", 10) || 10000
);
const PHOTO_REC_MAX_UNALBUMED_SCANNED = Math.max(
  1,
  parseInt(process.env.PHOTO_REC_MAX_UNALBUMED_SCANNED || "25000", 10) || 25000
);
const PHOTO_REC_CLUSTER_TARGET = 8;
const PHOTO_REC_MAX_CREATE_NEW = 5;
const photoRecCache = new Map(); // userId -> { expiresAt, computedAt, version, data }
const photoRecCacheVersion = new Map(); // userId -> monotonically increasing integer
const photoRecInFlight = new Map(); // `${userId}:${mode}` -> { version, startedAt, onlyAutoAdd, promise }
const photoRecAutoAddLocks = new Map(); // userId -> tail Promise

function withUserAutoAddLock(userId, fn) {
  const uid = String(userId);
  const prev = photoRecAutoAddLocks.get(uid) || Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.then(
    () => {},
    () => {}
  );
  photoRecAutoAddLocks.set(uid, tail);
  tail.finally(() => {
    if (photoRecAutoAddLocks.get(uid) === tail) {
      photoRecAutoAddLocks.delete(uid);
    }
  });
  return next;
}

function getPhotoRecCacheVersion(userId) {
  return photoRecCacheVersion.get(String(userId)) || 0;
}

function invalidatePhotoRecCache(userId) {
  if (userId) {
    const uid = String(userId);
    photoRecCacheVersion.set(uid, (photoRecCacheVersion.get(uid) || 0) + 1);
    photoRecCache.delete(uid);
    hubReadCache.invalidate({ scopes: ["photos:explore", "photos:stats"], userId: uid });
  }
}

const SMART_RULE_MODES = ["auto", "date_range", "visual", "pets", "people", "off"];
const SMART_RULE_COLUMNS = "album_id, match_mode, keywords, auto_add, max_visual_items, updated_at, pet_ids, person_ids, multi_match, require_confirm, owner";

function parseRuleIds(raw) {
  try {
    const v = JSON.parse(raw || "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string" && x).slice(0, 12) : [];
  } catch {
    return [];
  }
}

function smartRuleFromRow(row) {
  const matchMode = SMART_RULE_MODES.includes(row.match_mode) ? row.match_mode : "auto";
  const subject = matchMode === "pets" || matchMode === "people";
  const requireConfirm = subject ? row.require_confirm !== 0 : false;
  const petIds = matchMode === "pets" ? parseRuleIds(row.pet_ids) : [];
  const personIds = matchMode === "people" ? parseRuleIds(row.person_ids) : [];
  return {
    matchMode,
    keywords: subject ? "" : String(row.keywords || ""),
    autoAdd: matchMode === "off" ? false : subject ? !requireConfirm : Boolean(row.auto_add),
    maxVisualItems: Math.max(4, Math.min(120, Number(row.max_visual_items) || 48)),
    petIds,
    personIds,
    multiMatch: (petIds.length > 1 || personIds.length > 1) && row.multi_match === "all" ? "all" : "any",
    requireConfirm,
    updatedAt: row.updated_at || null,
  };
}

// 宠物与人物规则按图库（Immich 所有者）生效：同一图库的另一个登录别名保存的规则也能读到。
function getAlbumSmartRule(userId, albumId, owner) {
  let row = hubDb
    .prepare(`SELECT ${SMART_RULE_COLUMNS} FROM photo_album_smart_rules WHERE user_id = ? AND album_id = ?`)
    .get(String(userId), String(albumId));
  // 换绑到另一个图库后，上一个图库留下的规则不生效。
  if (row && owner && row.owner && row.owner !== String(owner)) row = null;
  const subjectRow = owner
    ? hubDb
        .prepare(`SELECT ${SMART_RULE_COLUMNS} FROM photo_album_smart_rules WHERE owner = ? AND album_id = ? AND match_mode IN ('pets','people') ORDER BY updated_at DESC LIMIT 1`)
        .get(String(owner), String(albumId))
    : null;
  const picked = subjectRow && (!row || Number(subjectRow.updated_at) >= Number(row.updated_at)) ? subjectRow : row;
  if (!picked) {
    return { matchMode: "auto", keywords: "", autoAdd: true, maxVisualItems: 48, petIds: [], personIds: [], multiMatch: "any", requireConfirm: false, updatedAt: null };
  }
  return smartRuleFromRow(picked);
}

// 批量读取只返回当前绑定图库下的规则：换绑后上一个图库的规则（含宠物、人物与关键词）一律不出现。
function getAllAlbumSmartRules(userId, owner) {
  const uid = String(userId);
  const current = String(owner || "").trim();
  if (!current) return new Map();
  // 早于图库归属字段的旧规则没有 owner：在已绑定时首次读取即归入当前图库，之后严格按图库隔离。
  hubDb.prepare("UPDATE photo_album_smart_rules SET owner = ? WHERE user_id = ? AND owner = ''").run(current, uid);
  const rows = hubDb
    .prepare(`SELECT ${SMART_RULE_COLUMNS} FROM photo_album_smart_rules WHERE user_id = ? AND owner = ?`)
    .all(uid, current);
  const map = new Map();
  for (const r of rows) map.set(r.album_id, smartRuleFromRow(r));
  return map;
}

function getUserDismissalSets(userId, immichUserId) {
  const uid = String(userId);
  const imKey = immichUserId && String(immichUserId).trim() ? `immich:${String(immichUserId).trim()}` : "";
  const rows = imKey
    ? hubDb
        .prepare("SELECT rec_type, rec_key FROM photo_rec_dismissals WHERE user_id IN (?, ?)")
        .all(uid, imKey)
    : hubDb
        .prepare("SELECT rec_type, rec_key FROM photo_rec_dismissals WHERE user_id = ?")
        .all(uid);
  const existingAsset = new Set();
  const newCluster = new Set();
  const sharedOrganized = new Set();
  for (const r of rows) {
    if (r.rec_type === "existing_asset") existingAsset.add(r.rec_key);
    else if (r.rec_type === "new_cluster") newCluster.add(r.rec_key);
    else if (r.rec_type === "shared_organized") sharedOrganized.add(r.rec_key);
  }
  return { existingAsset, newCluster, sharedOrganized };
}

function recordSharedOrganizedAssets(userId, immichUserId, assetIds) {
  if (!Array.isArray(assetIds) || assetIds.length === 0) return 0;
  const now = Date.now();
  const uid = String(userId);
  const imKey = immichUserId && String(immichUserId).trim() ? `immich:${String(immichUserId).trim()}` : "";
  const stmt = hubDb.prepare(
    "INSERT OR REPLACE INTO photo_rec_dismissals (user_id, rec_type, rec_key, created_at) VALUES (?, ?, ?, ?)"
  );
  let count = 0;
  for (const aid of assetIds) {
    const clean = String(aid || "").trim();
    if (!UUID_RE.test(clean)) continue;
    stmt.run(uid, "shared_organized", clean, now);
    if (imKey) stmt.run(imKey, "shared_organized", clean, now);
    count++;
  }
  return count;
}

function clearSharedOrganizedAssets(userId, immichUserId, assetIds) {
  if (!Array.isArray(assetIds) || assetIds.length === 0) return 0;
  const uid = String(userId);
  const imKey = immichUserId && String(immichUserId).trim() ? `immich:${String(immichUserId).trim()}` : "";
  const stmt = imKey
    ? hubDb.prepare("DELETE FROM photo_rec_dismissals WHERE user_id IN (?, ?) AND rec_type = 'shared_organized' AND rec_key = ?")
    : hubDb.prepare("DELETE FROM photo_rec_dismissals WHERE user_id = ? AND rec_type = 'shared_organized' AND rec_key = ?");
  let count = 0;
  for (const aid of assetIds) {
    const clean = String(aid || "").trim();
    if (!UUID_RE.test(clean)) continue;
    if (imKey) stmt.run(uid, imKey, clean);
    else stmt.run(uid, clean);
    count++;
  }
  return count;
}

function recordExistingAssetDismissals(userId, immichUserId, albumId, assetIds) {
  if (!UUID_RE.test(String(albumId || "")) || !Array.isArray(assetIds) || assetIds.length === 0) return 0;
  const now = Date.now();
  const uid = String(userId);
  const imKey = immichUserId && String(immichUserId).trim() ? `immich:${String(immichUserId).trim()}` : "";
  const stmt = hubDb.prepare(
    "INSERT OR REPLACE INTO photo_rec_dismissals (user_id, rec_type, rec_key, created_at) VALUES (?, ?, ?, ?)"
  );
  let count = 0;
  for (const aid of assetIds) {
    const clean = String(aid || "").trim();
    if (!UUID_RE.test(clean)) continue;
    const key = `${albumId}:${clean}`;
    stmt.run(uid, "existing_asset", key, now);
    if (imKey) stmt.run(imKey, "existing_asset", key, now);
    count++;
  }
  invalidatePhotoRecCache(userId);
  if (immichUserId && String(immichUserId).trim()) {
    try {
      const linked = hubDb
        .prepare("SELECT pingvin_user_id FROM immich_backup_keys WHERE immich_user_id = ?")
        .all(String(immichUserId).trim());
      for (const l of linked) {
        if (l && l.pingvin_user_id) invalidatePhotoRecCache(l.pingvin_user_id);
      }
    } catch {}
  }
  return count;
}

async function mapWithConcurrency(items, concurrency, worker) {
  const list = Array.isArray(items) ? items : [];
  const limit = Math.max(1, Math.min(Number(concurrency) || 1, list.length || 1));
  const results = new Array(list.length);
  let nextIdx = 0;
  async function runWorker() {
    while (nextIdx < list.length) {
      const idx = nextIdx++;
      results[idx] = await worker(list[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

async function fetchImmichJsonWithRetry(url, apiKey, opts) {
  const timeoutMs = (opts && opts.timeoutMs) || 12000;
  const maxRetries = Math.max(0, Number(opts && opts.retries != null ? opts.retries : PHOTO_REC_ALBUM_FETCH_RETRIES));
  const validate = opts && typeof opts.validate === "function" ? opts.validate : null;
  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const data = await fetchImmichJson(url, apiKey, undefined, timeoutMs);
      if (validate && !validate(data)) {
        const err = new Error("immich_invalid_schema");
        err.code = "IMMICH_INVALID_SCHEMA";
        throw err;
      }
      return { ok: true, data };
    } catch (err) {
      lastErr = err;
      if (attempt < maxRetries) {
        await new Promise((resolve) => setTimeout(resolve, 35 * (attempt + 1)));
      }
    }
  }
  return { ok: false, data: null, error: lastErr };
}

function extractStrictAlbumOwnerId(album) {
  if (!album || typeof album !== "object" || Array.isArray(album)) return "";
  if (album.ownerId !== undefined && album.ownerId !== null) {
    if (typeof album.ownerId !== "string" || !album.ownerId.trim()) return "";
    return album.ownerId.trim();
  }
  if (album.owner && typeof album.owner === "object" && !Array.isArray(album.owner)) {
    if (typeof album.owner.id === "string" && album.owner.id.trim()) {
      return album.owner.id.trim();
    }
  }
  if (Array.isArray(album.albumUsers)) {
    const ownerEntry = album.albumUsers.find(
      (u) =>
        u &&
        typeof u === "object" &&
        !Array.isArray(u) &&
        typeof u.role === "string" &&
        u.role.toLowerCase() === "owner"
    );
    if (
      ownerEntry &&
      ownerEntry.user &&
      typeof ownerEntry.user === "object" &&
      !Array.isArray(ownerEntry.user) &&
      typeof ownerEntry.user.id === "string" &&
      ownerEntry.user.id.trim()
    ) {
      return ownerEntry.user.id.trim();
    }
  }
  return "";
}

function isValidImmichAlbumList(raw) {
  if (!Array.isArray(raw)) return false;
  for (const a of raw) {
    if (!a || typeof a !== "object" || Array.isArray(a)) return false;
    if (typeof a.id !== "string" || !UUID_RE.test(a.id.trim())) return false;
    if (!extractStrictAlbumOwnerId(a)) return false;
    if (typeof a.assetCount !== "number" || !Number.isInteger(a.assetCount) || a.assetCount < 0) return false;
  }
  return true;
}

function isValidIsoDateStr(val) {
  if (typeof val !== "string") return false;
  const s = val.trim();
  if (s.length < 10) return false;
  const day = s.slice(0, 10);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const utc = new Date(Date.UTC(y, mo - 1, d));
  if (utc.getUTCFullYear() !== y || utc.getUTCMonth() !== mo - 1 || utc.getUTCDate() !== d) return false;
  return Number.isFinite(Date.parse(s));
}

function isValidImmichBucketList(raw) {
  if (!Array.isArray(raw)) return false;
  for (const b of raw) {
    if (!b || typeof b !== "object" || Array.isArray(b)) return false;
    if (typeof b.timeBucket !== "string" || !b.timeBucket.trim() || !BUCKET_RE.test(b.timeBucket.trim())) return false;
  }
  return true;
}

function isValidAlbumBucketDetail(raw) {
  if (Array.isArray(raw)) {
    for (const obj of raw) {
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
      if (typeof obj.id !== "string" || !UUID_RE.test(obj.id.trim())) return false;
    }
    return true;
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw) && Array.isArray(raw.id)) {
    for (const aid of raw.id) {
      if (typeof aid !== "string" || !UUID_RE.test(aid.trim())) return false;
    }
    return true;
  }
  return false;
}

function createSmartSearchState(apiKey, expectedOwner, basePayload, opts) {
  const pageSize = Math.max(
    1,
    Math.min(PHOTO_REC_SMART_SEARCH_PAGE_SIZE, Number(opts && opts.pageSize) || PHOTO_REC_SMART_SEARCH_PAGE_SIZE)
  );
  const maxPages = Math.max(
    1,
    Math.min(PHOTO_REC_SMART_SEARCH_MAX_PAGES, Number(opts && opts.maxPages) || PHOTO_REC_SMART_SEARCH_MAX_PAGES)
  );
  return {
    apiKey,
    expectedOwner,
    basePayload,
    pageSize,
    maxPages,
    isEligible: opts.isEligible,
    seenRawIds: new Set(),
    seenEligibleIds: new Set(),
    items: [], // Array<{ item, rawRank }>
    rawCount: 0,
    nextPage: 1,
    pagesFetched: 0,
    exhausted: false,
    failed: false,
  };
}

async function advanceSmartSearchState(st, opts) {
  const targetCount = opts && opts.targetCount != null ? Number(opts.targetCount) : 48;
  const effectiveMaxPages = Math.max(
    1,
    Math.min(
      st.maxPages,
      opts && opts.maxPage != null ? Number(opts.maxPage) : st.maxPages
    )
  );
  const minPages = Math.max(1, Math.min(effectiveMaxPages, Number(opts && opts.minPages) || 1));

  while (!st.exhausted && !st.failed && st.pagesFetched < effectiveMaxPages) {
    if (st.pagesFetched >= minPages && st.items.length >= targetCount) break;
    const page = st.nextPage;
    if (!Number.isInteger(page) || page < 1) {
      st.failed = true;
      break;
    }
    if (page > effectiveMaxPages) {
      break;
    }
    st.pagesFetched++;
    const r = await fetchImmichNoRedirect(`${IMMICH_INTERNAL_URL}/api/search/smart`, st.apiKey, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(Object.assign({}, st.basePayload, { page, size: st.pageSize })),
      timeoutMs: 20000,
    }).catch(() => null);
    if (!r || !r.ok) {
      st.failed = true;
      break;
    }
    let b = null;
    try {
      b = await r.json();
    } catch {
      st.failed = true;
      break;
    }
    if (!b || typeof b !== "object" || Array.isArray(b) || !b.assets || typeof b.assets !== "object" || !Array.isArray(b.assets.items)) {
      st.failed = true;
      break;
    }
    const rawItems = b.assets.items;
    for (const a of rawItems) {
      if (!a || typeof a !== "object" || Array.isArray(a) || typeof a.id !== "string" || !UUID_RE.test(a.id.trim())) {
        st.failed = true;
        break;
      }
    }
    if (st.failed) break;
    if (rawItems.length === 0) {
      st.exhausted = true;
      break;
    }

    let newRawCount = 0;
    for (const a of rawItems) {
      st.rawCount++;
      const curRawRank = st.rawCount;
      const rawId = a.id.trim();
      if (rawId && !st.seenRawIds.has(rawId)) {
        st.seenRawIds.add(rawId);
        newRawCount++;
      }
      if (a.isTrashed === true || (st.expectedOwner && String(a.ownerId || "").trim() !== st.expectedOwner)) continue;
      const norm = normalizeImmichAlbumAsset(a, "", st.expectedOwner);
      if (!norm || st.seenEligibleIds.has(norm.id)) continue;
      st.seenEligibleIds.add(norm.id);
      if (!st.isEligible(norm)) continue;
      st.items.push({ item: norm, rawRank: curRawRank });
    }

    if (newRawCount === 0) {
      st.exhausted = true;
      break;
    }

    const rawNextPage = b.assets.nextPage;
    if (rawNextPage !== undefined) {
      if (rawNextPage === null || rawNextPage === false || rawNextPage === "") {
        st.exhausted = true;
        break;
      }
      let parsedNext = NaN;
      if (typeof rawNextPage === "number") {
        if (Number.isInteger(rawNextPage) && rawNextPage > 0) parsedNext = rawNextPage;
      } else if (typeof rawNextPage === "string") {
        const cleanNext = rawNextPage.trim();
        if (/^[1-9]\d*$/.test(cleanNext)) parsedNext = Number(cleanNext);
      }
      if (!Number.isInteger(parsedNext) || parsedNext !== page + 1) {
        st.failed = true;
        break;
      }
      st.nextPage = parsedNext;
    } else {
      if (rawItems.length < st.pageSize) {
        st.exhausted = true;
        break;
      }
      st.nextPage = page + 1;
    }

    if (st.pagesFetched >= effectiveMaxPages || st.nextPage > effectiveMaxPages) break;
    if (st.pagesFetched >= minPages && st.items.length >= targetCount) break;
  }

  return st;
}

async function fetchSmartSearchEligibleItems(apiKey, expectedOwner, basePayload, opts) {
  const st = createSmartSearchState(apiKey, expectedOwner, basePayload, opts);
  await advanceSmartSearchState(st, { targetCount: Math.max(1, Number(opts.targetCount) || 48), minPages: 1 });
  return st.items.map((x) => x.item);
}

function buildTripClustersFromByDay(byDay, dismissedNewClusters) {
  const activeDays = Array.from(byDay.values())
    .filter((d) => d.unalbumed.length >= 4)
    .sort((a, b) => a.day.localeCompare(b.day));

  const clusters = [];
  for (const d of activeDays) {
    const prev = clusters[clusters.length - 1];
    if (prev) {
      const gapDays = (Date.parse(`${d.day}T00:00:00Z`) - Date.parse(`${prev.endDate}T00:00:00Z`)) / (24 * 3600 * 1000);
      const newSpan = (Date.parse(`${d.day}T00:00:00Z`) - Date.parse(`${prev.startDate}T00:00:00Z`)) / (24 * 3600 * 1000);
      if (gapDays <= 2 && newSpan <= 14) {
        prev.endDate = d.day;
        prev.total += d.total;
        prev.items.push(...d.unalbumed);
        continue;
      }
    }
    clusters.push({ startDate: d.day, endDate: d.day, total: d.total, items: d.unalbumed.slice() });
  }

  const valid = [];
  for (const c of clusters) {
    const ratio = c.total > 0 ? c.items.length / c.total : 0;
    const clusterKey = `${c.startDate}..${c.endDate}`;
    if (c.items.length < 15 || ratio < 0.65 || dismissedNewClusters.has(clusterKey)) continue;
    valid.push({ clusterKey, startDate: c.startDate, endDate: c.endDate, total: c.total, items: c.items });
  }
  return { activeDays, clusters, valid };
}

// Find the oldest confirmed >2-day gap breakpoint between adjacent already-scanned active days
// that lies safely past any possible +/-1-day timezone skew from unscanned earlier monthly buckets.
// Because greedy 14-day splitting runs chronologically ascending and ALWAYS splits on >2-day gaps,
// every cluster with startDate >= returned day is mathematically invariant to all unscanned older buckets.
function findConfirmedStableBoundaryDay(activeDays, oldestScannedBucket) {
  if (!Array.isArray(activeDays) || activeDays.length < 2 || !oldestScannedBucket) return null;
  const oldestBucketStartMs = Date.parse(`${oldestScannedBucket}T00:00:00Z`);
  if (!Number.isFinite(oldestBucketStartMs)) return null;
  const DAY_MS = 24 * 3600 * 1000;
  for (let i = 1; i < activeDays.length; i++) {
    const prevMs = Date.parse(`${activeDays[i - 1].day}T00:00:00Z`);
    const curMs = Date.parse(`${activeDays[i].day}T00:00:00Z`);
    if (!Number.isFinite(prevMs) || !Number.isFinite(curMs)) continue;
    const gapDays = (curMs - prevMs) / DAY_MS;
    const daysFromOldestBucket = (curMs - oldestBucketStartMs) / DAY_MS;
    if (gapDays > 2 && daysFromOldestBucket >= 4) {
      return activeDays[i].day;
    }
  }
  return null;
}

async function fetchAlbumAssetIdSet(albumId, apiKey, opts) {
  const ids = new Set();
  // 可选：同时收集每张照片的日期/地点/所有者，供共享相册匹配与家庭宠物识别使用（不额外请求）。
  const rows = opts && opts.rows ? new Map() : null;
  const profile = opts && opts.profile ? familyShare.emptyProfile() : null;
  const bucketsRes = await fetchImmichJsonWithRetry(
    `${IMMICH_INTERNAL_URL}/api/timeline/buckets?albumId=${encodeURIComponent(albumId)}&order=desc`,
    apiKey,
    { timeoutMs: 12000, retries: PHOTO_REC_ALBUM_FETCH_RETRIES, validate: isValidImmichBucketList }
  );
  if (!bucketsRes.ok) {
    return { ids, complete: false, failedCount: 1, truncated: false };
  }
  const seenBuckets = new Set();
  const buckets = [];
  for (const b of bucketsRes.data) {
    const tb = b.timeBucket.trim();
    if (seenBuckets.has(tb)) continue;
    seenBuckets.add(tb);
    buckets.push({ timeBucket: tb });
  }
  const truncated = buckets.length > PHOTO_REC_MAX_ALBUM_BUCKETS;
  const targetBuckets = truncated ? buckets.slice(0, PHOTO_REC_MAX_ALBUM_BUCKETS) : buckets;

  let failedCount = 0;
  const bucketResults = await mapWithConcurrency(
    targetBuckets,
    PHOTO_REC_ALBUM_BUCKET_CONCURRENCY,
    async (b) =>
      fetchImmichJsonWithRetry(
        `${IMMICH_INTERNAL_URL}/api/timeline/bucket?albumId=${encodeURIComponent(albumId)}&timeBucket=${encodeURIComponent(b.timeBucket)}&order=desc`,
        apiKey,
        { timeoutMs: 12000, retries: PHOTO_REC_ALBUM_FETCH_RETRIES, validate: isValidAlbumBucketDetail }
      )
  );

  for (const bRes of bucketResults) {
    if (!bRes.ok) {
      failedCount++;
      continue;
    }
    const bData = bRes.data;
    if (Array.isArray(bData)) {
      for (const obj of bData) ids.add(obj.id.trim());
    } else if (Array.isArray(bData.id)) {
      for (const aid of bData.id) ids.add(aid.trim());
    }
    if (rows || profile) {
      for (const row of familyShare.bucketRows(bData)) {
        if (rows) rows.set(row.id, row);
        if (profile) familyShare.addToProfile(profile, row);
      }
    }
  }

  return {
    ids,
    complete: failedCount === 0 && !truncated,
    failedCount,
    truncated,
    ...(rows ? { rows } : {}),
    ...(profile ? { profile } : {}),
  };
}

function shiftDateDays(isoDateStr, deltaDays) {
  const d = new Date(isoDateStr);
  if (isNaN(d.getTime())) return null;
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString();
}

function formatShortDateRange(startIso, endIso) {
  const s = String(startIso || "").slice(0, 10);
  const e = String(endIso || "").slice(0, 10);
  if (!s) return "";
  if (!e || s === e) return s;
  if (s.slice(0, 4) === e.slice(0, 4)) return `${s} ~ ${e.slice(5)}`;
  return `${s} ~ ${e}`;
}

// Forward search always has a nearest remaining match, even after all good matches
// have been filed or dismissed. Check the candidate's own neighborhood *before*
// excluding album members and past rejections. Unknown neighbors are not votes.
const PHOTO_REC_NEIGHBORS = 32;
const PHOTO_REC_VERIFY_PER_ALBUM = 12;
const PHOTO_REC_VERIFY_BUDGET_MS = 6000;

function hasAlbumSupport(neighbors, candidateId, expectedOwner, entry, allVisualExistingIds) {
  if (!expectedOwner || !Array.isArray(neighbors)) return false;
  const seen = new Set([candidateId]);
  let positive = 0;
  let negative = 0;
  let closePositive = 0;
  for (const asset of neighbors.slice(0, PHOTO_REC_NEIGHBORS + 1)) {
    if (!asset || typeof asset.id !== "string" || !UUID_RE.test(asset.id)) return false;
    if (seen.has(asset.id) || asset.isTrashed || asset.ownerId !== expectedOwner) continue;
    seen.add(asset.id);
    if (entry.existingIds.has(asset.id)) {
      positive++;
      if (seen.size - 1 <= 8) closePositive++;
    } else if (entry.rejectedIds.has(asset.id) || allVisualExistingIds.has(asset.id)) {
      negative++;
    }
    if (seen.size - 1 === PHOTO_REC_NEIGHBORS) break;
  }
  // Require both local and broader support. Automatic writes get a stricter bar.
  if (entry.rule.autoAdd) return closePositive >= 6 && positive >= 24 && positive >= 8 * negative;
  return closePositive >= 4 && positive >= 16 && positive >= 4 * negative;
}

async function verifyAlbumCandidates(candidates, apiKey, expectedOwner, entry, allVisualExistingIds, budget) {
  const shortlist = candidates.slice(0, PHOTO_REC_VERIFY_PER_ALBUM);
  const start = Date.now();
  const accepted = await mapWithConcurrency(shortlist, 3, async (item) => {
    const remaining = budget.ms - (Date.now() - start);
    if (remaining <= 0) {
      budget.incomplete = true;
      return false;
    }
    try {
      const res = await fetchImmichNoRedirect(`${IMMICH_INTERNAL_URL}/api/search/smart`, apiKey, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ queryAssetId: item.id, isTrashed: false, page: 1, size: PHOTO_REC_NEIGHBORS + 1 }),
        timeoutMs: Math.min(2500, remaining),
      });
      if (!res.ok) {
        await res.body?.cancel();
        budget.incomplete = true;
        return false;
      }
      const data = await res.json();
      if (!Array.isArray(data?.assets?.items)) {
        budget.incomplete = true;
        return false;
      }
      return hasAlbumSupport(data.assets.items, item.id, expectedOwner, entry, allVisualExistingIds);
    } catch {
      budget.incomplete = true;
      return false;
    }
  });
  budget.ms -= Date.now() - start;
  return shortlist.filter((_, i) => accepted[i]);
}

async function computePhotoRecommendationsForUser(userId, immichRow, opts) {
  const onlyAutoAdd = Boolean(opts && opts.onlyAutoAdd);
  const startVersion =
    opts && Number.isInteger(opts.startVersion) ? opts.startVersion : getPhotoRecCacheVersion(userId);
  const apiKey = immichRow.api_key;
  const expectedOwner = String(immichRow.immich_user_id || "").trim();
  const rulesMap = getAllAlbumSmartRules(userId, expectedOwner);
  const dismissals = getUserDismissalSets(userId, expectedOwner);

  const ownListRes = await fetchImmichJsonWithRetry(`${IMMICH_INTERNAL_URL}/api/albums`, apiKey, {
    timeoutMs: 15000,
    retries: PHOTO_REC_ALBUM_FETCH_RETRIES,
    validate: isValidImmichAlbumList,
  });
  if (!ownListRes.ok) {
    return {
      addToExisting: [],
      createNew: [],
      autoAdded: [],
      rules: {},
      complete: false,
      incompleteReason: "album_list_invalid",
      failedAlbumIndexCount: 1,
      generatedAt: Date.now(),
    };
  }
  const ownedAlbums = ownListRes.data
    .filter((a) => parseAlbumOwnership(a, expectedOwner).isOwned)
    .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));

  // 家庭共享：别人共享给我的相册同样是候选。只用我自己的密钥读取，Immich 只返回我是成员的相册，
  // 他人未共享的私有相册不会出现在这里。读取失败时按不完整处理，绝不在去重不全时给出建议。
  const sharedListRes = await fetchImmichJsonWithRetry(`${IMMICH_INTERNAL_URL}/api/albums?shared=true`, apiKey, {
    timeoutMs: 15000,
    retries: PHOTO_REC_ALBUM_FETCH_RETRIES,
    validate: isValidImmichAlbumList,
  });
  if (!sharedListRes.ok) {
    return {
      addToExisting: [],
      createNew: [],
      autoAdded: [],
      rules: {},
      complete: false,
      incompleteReason: "album_list_invalid",
      failedAlbumIndexCount: 1,
      generatedAt: Date.now(),
    };
  }
  const ownedIdSet = new Set(ownedAlbums.map((a) => String(a.id)));
  // 本次结果所基于的共享范围；读取缓存时与当前范围比对，撤销共享后立即作废。
  const sharedFingerprint = familyShare.sharedScopeFingerprint(sharedListRes.data, expectedOwner, extractStrictAlbumOwnerId);
  const sharedAlbums = [];
  const albumAccess = new Map();
  for (const a of ownedAlbums) albumAccess.set(String(a.id), { owned: true, canAdd: true, ownerName: "" });
  for (const a of sharedListRes.data) {
    const albId = String(a.id);
    if (ownedIdSet.has(albId) || albumAccess.has(albId)) continue;
    const own = parseAlbumOwnership(a, expectedOwner);
    if (own.isOwned || !own.isMember) continue;
    sharedAlbums.push(a);
    albumAccess.set(albId, { owned: false, canAdd: own.role === "editor", ownerName: own.ownerName || "家庭成员" });
  }
  const candidateAlbums = ownedAlbums
    .concat(sharedAlbums.filter((a) => albumAccess.get(String(a.id)).canAdd))
    .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));

  const allAlbumedIds = new Set();
  const allVisualExistingIds = new Set();
  const addToExisting = [];
  const autoAdded = [];
  const rulesOut = {};

  // Pass 1: Gather rules and fetch asset IDs across ALL owned albums with bounded concurrency so
  // allAlbumedIds never misses older albums beyond the top 15; only the most recent 15 active albums
  // enter Priority #1 (addToExisting) and sibling visual contrast.
  let hasAnyAutoAddActive = false;
  let hasVisualAutoAddActive = false;
  const activeModes = new Map();
  const managedAlbums = new Set(albumReview.pairs(hubDb, expectedOwner).flatMap(p => p.albums));
  // 共享相册若被其所有者设为身份整理相册，同样交给身份整理（家庭宠物识别），不走普通推荐。
  // 只按本人可见的共享相册 ID 投影查询，不加载他人完整设置，未共享相册的 ID 不会进入此集合。
  const sharedByOwner = new Map();
  for (const a of sharedAlbums) {
    const owner = extractStrictAlbumOwnerId(a);
    if (!owner) continue;
    if (!sharedByOwner.has(owner)) sharedByOwner.set(owner, []);
    sharedByOwner.get(owner).push(String(a.id));
  }
  for (const [owner, ids] of sharedByOwner) {
    for (const id of albumReview.managedAmong(hubDb, owner, ids)) managedAlbums.add(id);
  }
  for (let i = 0; i < candidateAlbums.length; i++) {
    const alb = candidateAlbums[i];
    const albId = String(alb.id);
    // Unconfigured albums (no saved row in photo_album_smart_rules) stay in manual-recommendation mode
    // so existing albums are never silently batch-mutated before the user saves a smart rule.
    const owned = albumAccess.get(albId).owned;
    const unconfigured = { matchMode: "auto", keywords: "", autoAdd: false, maxVisualItems: 48, updatedAt: null };
    // 自动加入只作用于自己的相册；共享相册的每次加入都需要成员确认。成员不能给共享相册设规则，
    // 所以共享相册只给出安全的默认摘要，绝不带出任何已存规则的宠物、人物或关键词。
    const rule = owned ? rulesMap.get(albId) || unconfigured : unconfigured;
    rulesOut[albId] = rule;
    // 宠物与人物规则只由身份整理处理，不进入以图搜图或行程推荐。
    if (managedAlbums.has(albId) || rule.matchMode === "pets" || rule.matchMode === "people") continue;
    if (i < PHOTO_REC_MAX_ACTIVE_ALBUMS && rule.matchMode !== "off" && Number(alb.assetCount || 0) > 0) {
      let spanDays = Infinity;
      if (alb.startDate && alb.endDate) {
        const t1 = Date.parse(alb.startDate);
        const t2 = Date.parse(alb.endDate);
        if (Number.isFinite(t1) && Number.isFinite(t2)) {
          spanDays = Math.abs(t2 - t1) / (24 * 3600 * 1000);
        }
      }
      const effMode =
        rule.matchMode === "date_range"
          ? "date_range"
          : rule.matchMode === "visual"
          ? "visual"
          : spanDays <= 21 && alb.startDate && alb.endDate
          ? owned ? "date_range" : "trip"
          : "visual";
      // 共享的短期相册只由下方结合地点的行程匹配处理，避免仅凭日期把家中照片推进他人的旅行相册。
      if (effMode === "trip") continue;
      activeModes.set(albId, effMode);
      if (rule.autoAdd) {
        hasAnyAutoAddActive = true;
        if (effMode === "visual") hasVisualAutoAddActive = true;
      }
    }
  }

  if (onlyAutoAdd && !hasAnyAutoAddActive) {
    return { addToExisting: [], createNew: [], autoAdded: [], rules: rulesOut, complete: true, generatedAt: Date.now() };
  }

  const indexAlbums = ownedAlbums.concat(sharedAlbums);
  const albumIndexResults = await mapWithConcurrency(
    indexAlbums,
    PHOTO_REC_ALBUM_FETCH_CONCURRENCY,
    async (alb) => {
      if (Number(alb.assetCount || 0) === 0) {
        return { ids: new Set(), complete: true, failedCount: 0, truncated: false, profile: familyShare.emptyProfile() };
      }
      return fetchAlbumAssetIdSet(String(alb.id), apiKey, { profile: !onlyAutoAdd });
    }
  );
  const albumIndexById = new Map(indexAlbums.map((alb, i) => [String(alb.id), albumIndexResults[i]]));

  let allAlbumedComplete = true;
  let failedAlbumIndexCount = 0;
  for (const res of albumIndexResults) {
    if (!res || !res.complete) {
      allAlbumedComplete = false;
      failedAlbumIndexCount += Math.max(1, Number(res && res.failedCount) || 1);
    }
    if (res && res.ids) {
      for (const id of res.ids) allAlbumedIds.add(id);
    }
  }
  for (const id of dismissals.sharedOrganized) {
    allAlbumedIds.add(id);
  }

  // Fail-Closed: Never publish/cache dedup-dependent recommendations or execute autoAdd when allAlbumedIds is incomplete
  if (!allAlbumedComplete) {
    return {
      addToExisting: [],
      createNew: [],
      autoAdded: [],
      rules: rulesOut,
      complete: false,
      incompleteReason: "album_index_incomplete",
      failedAlbumIndexCount,
      generatedAt: Date.now(),
    };
  }

  const rejectedByAlbum = new Map();
  for (const key of dismissals.existingAsset) {
    const [albumId, assetId] = key.split(":");
    if (!assetId || !activeModes.has(albumId)) continue;
    if (!rejectedByAlbum.has(albumId)) rejectedByAlbum.set(albumId, new Set());
    rejectedByAlbum.get(albumId).add(assetId);
  }
  const verificationBudget = { ms: PHOTO_REC_VERIFY_BUDGET_MS, incomplete: false };
  const albumEntries = [];
  for (let i = 0; i < candidateAlbums.length; i++) {
    const alb = candidateAlbums[i];
    const albId = String(alb.id);
    const rule = rulesOut[albId];
    const indexRes = albumIndexById.get(albId);
    const existingIds = (indexRes && indexRes.ids) || new Set();

    if (i >= PHOTO_REC_MAX_ACTIVE_ALBUMS) continue;
    const effectiveMode = activeModes.get(albId);
    if (!effectiveMode) continue;
    // In onlyAutoAdd sweeps, still include sibling visual albums if any visual autoAdd album is active
    // so contrastive filtering stays symmetric and never weakens during background sweeps.
    if (onlyAutoAdd && !rule.autoAdd && !(hasVisualAutoAddActive && effectiveMode === "visual")) continue;

    if (effectiveMode === "visual") {
      for (const id of existingIds) allVisualExistingIds.add(id);
    }

    albumEntries.push({
      alb,
      albId,
      rule,
      existingIds,
      rejectedIds: rejectedByAlbum.get(albId) || new Set(),
      effectiveMode,
      seeds: [],
      seedStates: [],
      maxPagesFetched: 0,
      hasSearchFailure: false,
      scoreMap: new Map(),
      kwList: [],
      candidates: [],
      reason: "",
    });
  }

  // Pass 2A: Query visual albums (up to 6 diverse seeds each, excluding all albumed & dismissed assets)
  // with bounded pagination past Immich's 1,000-item single-page cap, followed by symmetric sibling
  // depth backfill so no sibling album stops on an earlier page and looks like score 0 on deeper pages.
  const visualEntries = albumEntries.filter((e) => e.effectiveMode === "visual");
  const hasSiblingVisual = visualEntries.length >= 2;
  const maxVisualSeedTarget = visualEntries.reduce((mx, e) => {
    const lim = e.rule.autoAdd ? Math.min(12, e.rule.maxVisualItems) : e.rule.maxVisualItems;
    const st = hasSiblingVisual ? Math.min(200, Math.max(lim * 2, lim + 24)) : lim;
    return Math.max(mx, st);
  }, 48);
  const sharedVisualQuerySize = Math.min(
    PHOTO_REC_SMART_SEARCH_PAGE_SIZE,
    allAlbumedIds.size + dismissals.existingAsset.size + maxVisualSeedTarget + 120
  );

  for (const entry of visualEntries) {
    const { alb, albId, rule, existingIds } = entry;
    const existingArr = Array.from(existingIds);
    const seeds = [];
    if (alb.albumThumbnailAssetId && UUID_RE.test(String(alb.albumThumbnailAssetId))) {
      seeds.push(String(alb.albumThumbnailAssetId));
    }
    if (existingArr.length > 0) {
      const sampleFracs = existingArr.length >= 12 ? [0.1, 0.28, 0.46, 0.64, 0.82] : [0, 0.35, 0.7, 0.95];
      for (const frac of sampleFracs) {
        if (seeds.length >= 6) break;
        const sid = existingArr[Math.min(existingArr.length - 1, Math.floor(existingArr.length * frac))];
        if (sid && UUID_RE.test(sid) && !seeds.includes(sid)) seeds.push(sid);
      }
      if (seeds.length === 0 && UUID_RE.test(existingArr[0])) seeds.push(existingArr[0]);
    }
    entry.seeds = seeds;

    const limit = rule.autoAdd ? Math.min(12, rule.maxVisualItems) : rule.maxVisualItems;
    const seedTarget = hasSiblingVisual ? Math.min(200, Math.max(limit * 2, limit + 24)) : limit;
    const isEligibleVisual = (it) =>
      Boolean(it && !allAlbumedIds.has(it.id) && !allVisualExistingIds.has(it.id) && !dismissals.existingAsset.has(`${albId}:${it.id}`));

    const querySize = hasSiblingVisual
      ? sharedVisualQuerySize
      : Math.min(PHOTO_REC_SMART_SEARCH_PAGE_SIZE, allAlbumedIds.size + dismissals.existingAsset.size + seedTarget + 120);
    if (seeds.length > 0) {
      entry.seedStates = await Promise.all(
        seeds.map(async (sid) => {
          const st = createSmartSearchState(
            apiKey,
            expectedOwner,
            { queryAssetId: sid, isTrashed: false, withExif: true },
            {
              pageSize: querySize,
              maxPages: PHOTO_REC_SMART_SEARCH_MAX_PAGES,
              isEligible: isEligibleVisual,
            }
          );
          await advanceSmartSearchState(st, { targetCount: seedTarget, minPages: 1 });
          return st;
        })
      );
      entry.maxPagesFetched = entry.seedStates.reduce((mx, st) => Math.max(mx, st.pagesFetched), 0);
    }

    if ((!onlyAutoAdd || rule.autoAdd) && rule.keywords && rule.keywords.trim()) {
      const kwQuerySize = Math.min(
        PHOTO_REC_SMART_SEARCH_PAGE_SIZE,
        allAlbumedIds.size + dismissals.existingAsset.size + limit + 60
      );
      const kwItems = await fetchSmartSearchEligibleItems(
        apiKey,
        expectedOwner,
        { query: rule.keywords.trim(), isTrashed: false, withExif: true },
        {
          pageSize: kwQuerySize,
          maxPages: PHOTO_REC_SMART_SEARCH_MAX_PAGES,
          targetCount: limit,
          isEligible: isEligibleVisual,
        }
      );
      entry.kwList.push(...kwItems);
    }
  }

  // Symmetric sibling depth backfill: if any visual album paginated past page 1, bring sibling
  // visual album seeds strictly up to the shared maxSiblingDepth (never overshooting maxPage).
  if (hasSiblingVisual) {
    const maxSiblingDepth = visualEntries.reduce((mx, e) => Math.max(mx, e.maxPagesFetched || 1), 1);
    if (maxSiblingDepth > 1) {
      for (const entry of visualEntries) {
        const pendingStates = entry.seedStates.filter(
          (st) => !st.exhausted && !st.failed && st.pagesFetched < maxSiblingDepth
        );
        if (pendingStates.length > 0) {
          await Promise.all(
            pendingStates.map((st) =>
              advanceSmartSearchState(st, {
                targetCount: Infinity,
                minPages: maxSiblingDepth,
                maxPage: maxSiblingDepth,
              })
            )
          );
          entry.maxPagesFetched = entry.seedStates.reduce((mx, st) => Math.max(mx, st.pagesFetched), 0);
        }
      }
    }
  }

  // Build final visual score maps & record search failure state after symmetric sibling pagination
  for (const entry of visualEntries) {
    entry.hasSearchFailure = entry.seedStates.some((st) => st.failed);
    for (const st of entry.seedStates) {
      let rank = 0;
      for (const recItem of st.items) {
        rank++;
        const norm = recItem.item;
        const rawRank = recItem.rawRank || rank;
        const rec = entry.scoreMap.get(norm.id) || { item: norm, hits: 0, score: 0, rawScore: 0, bestRank: rank };
        rec.hits += 1;
        rec.score += 1 / (25 + rank);
        rec.rawScore += 1 / (25 + rawRank);
        rec.bestRank = Math.min(rec.bestRank, rank);
        entry.scoreMap.set(norm.id, rec);
      }
    }
  }

  // Pass 2B: Contrastive routing across sibling visual albums + date_range queries + finalize
  for (const entry of albumEntries) {
    const { alb, albId, rule, existingIds, effectiveMode } = entry;
    if (onlyAutoAdd && !rule.autoAdd) continue;
    let candidates = [];
    let reason = "";

    if (effectiveMode === "date_range" && alb.startDate && alb.endDate) {
      const takenAfter = shiftDateDays(alb.startDate, -1);
      const takenBefore = shiftDateDays(alb.endDate, 1);
      if (takenAfter && takenBefore) {
        const r = await fetchImmichNoRedirect(`${IMMICH_INTERNAL_URL}/api/search/metadata`, apiKey, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ takenAfter, takenBefore, size: 500, isTrashed: false, withExif: true, order: "desc" }),
          timeoutMs: 20000,
        }).catch(() => null);
        if (r && r.ok) {
          const b = await r.json().catch(() => ({}));
          const rawItems = (b && b.assets && Array.isArray(b.assets.items)) ? b.assets.items : [];
          candidates = rawItems
            .filter((a) => a && a.isTrashed !== true && (!expectedOwner || String(a.ownerId || "").trim() === expectedOwner))
            .map((a) => normalizeImmichAlbumAsset(a, "", expectedOwner))
            .filter(Boolean);
          reason = `同行程匹配（${formatShortDateRange(alb.startDate, alb.endDate)}）`;
        }
      }
    } else if (effectiveMode === "visual") {
      // Unified fail-closed guard BEFORE combining visual & keyword candidates:
      // when any sibling visual search/backfill failed, never fall back to keywords or bypass cross-pet contrast.
      const anySiblingVisualFailed =
        hasSiblingVisual && visualEntries.some((v) => v.hasSearchFailure);
      // Restrict extra lookups to established visual albums with real negative feedback.
      const verifyFeedback = existingIds.size >= PHOTO_REC_NEIGHBORS && entry.rejectedIds.size >= 8;
      if (anySiblingVisualFailed || (verifyFeedback && entry.hasSearchFailure)) {
        candidates = [];
        reason = "";
      } else {
        const limit = rule.autoAdd ? Math.min(12, rule.maxVisualItems) : rule.maxVisualItems;
        const scored = [];
        for (const [aid, rec] of entry.scoreMap.entries()) {
          let maxOtherScore = 0;
          let maxOtherRawScore = 0;
          if (hasSiblingVisual) {
            for (const other of visualEntries) {
              if (other.albId === albId) continue;
              const oRec = other.scoreMap.get(aid);
              if (oRec) {
                if (oRec.score > maxOtherScore) maxOtherScore = oRec.score;
                if (oRec.rawScore > maxOtherRawScore) maxOtherRawScore = oRec.rawScore;
              }
            }
            // Require clear contrastive margin over sibling visual albums on both eligible-rank
            // and raw-rank scores so deeper-page candidates cannot bypass cross-pet contrast.
            if (
              (maxOtherScore > 0 && rec.score < maxOtherScore * 1.5) ||
              (maxOtherRawScore > 0 && rec.rawScore < maxOtherRawScore * 1.5)
            ) {
              continue;
            }
          }
          scored.push({
            item: rec.item,
            hits: rec.hits,
            score: rec.score,
            bestRank: rec.bestRank,
            contrastScore: (rec.score - maxOtherScore) * (1 + 0.08 * rec.hits),
          });
        }
        scored.sort(
          (a, b) => b.contrastScore - a.contrastScore || b.score - a.score || b.hits - a.hits || a.bestRank - b.bestRank
        );

        // A small result set is not a reason to relax the evidence threshold.
        const minHits = verifyFeedback || entry.seeds.length >= 3 ? 2 : 1;
        const visualList = scored.filter((x) => x.hits >= minHits).map((x) => x.item);

        const kwList = entry.kwList;
        if (visualList.length > 0 && kwList.length > 0) {
          const kwIds = new Set(kwList.map((x) => x.id));
          const inter = visualList.filter((x) => kwIds.has(x.id));
          if (rule.autoAdd) {
            candidates = inter.slice(0, limit);
          } else {
            const seen = new Set(inter.map((x) => x.id));
            candidates = inter.concat(visualList.filter((x) => !seen.has(x.id))).slice(0, limit);
          }
          reason = `视觉相似 + 关键词「${rule.keywords.trim()}」`;
        } else if (visualList.length > 0) {
          candidates = visualList.slice(0, limit);
          reason = hasSiblingVisual
            ? `以图搜图 · ${entry.seeds.length} 张代表图对比筛选`
            : entry.seeds.length > 1
            ? `以图搜图 · ${entry.seeds.length} 张代表图视觉匹配`
            : "以图搜图 · 视觉相似匹配";
        } else if (!verifyFeedback && kwList.length > 0) {
          candidates = kwList.slice(0, limit);
          reason = `语义匹配「${rule.keywords.trim()}」`;
        }
        if (verifyFeedback && candidates.length) {
          candidates = await verifyAlbumCandidates(candidates, apiKey, expectedOwner, entry, allVisualExistingIds, verificationBudget);
          reason = "多张参考图匹配 · 已结合相册和排除记录复核";
        }
      }
    }

    const filtered = candidates.filter(
      (it) => it && !existingIds.has(it.id) && !dismissals.existingAsset.has(`${albId}:${it.id}`)
    );
    if (filtered.length === 0) continue;

    if (rule.autoAdd) {
      const idsToAdd = filtered.map((x) => x.id).slice(0, MAX_ALBUM_WRITE_ASSET_IDS);
      const canContinueAutoAdd = () => {
        if (getPhotoRecCacheVersion(userId) !== startVersion) return false;
        const latestRule = getAlbumSmartRule(userId, albId);
        if (!latestRule || latestRule.updatedAt == null || !latestRule.autoAdd || ["off", "pets", "people"].includes(latestRule.matchMode) || albumReview.managed(hubDb, expectedOwner, albId)) return false;
        if (
          latestRule.matchMode !== rule.matchMode ||
          latestRule.keywords !== rule.keywords ||
          latestRule.updatedAt !== rule.updatedAt
        ) {
          return false;
        }
        return true;
      };
      const commitResult = await withUserAutoAddLock(userId, async () => {
        if (!canContinueAutoAdd()) {
          return { aborted: true };
        }
        const addRes = await addAssetsToImmichAlbumBatched(albId, idsToAdd, apiKey, {
          beforeBatch: () => canContinueAutoAdd(),
        });
        return { aborted: Boolean(addRes.stopped && addRes.added === 0 && addRes.duplicates === 0), addRes };
      });
      if (commitResult.aborted) {
        continue;
      }
      const addRes = commitResult.addRes;
      const failedSet = new Set(addRes.failedIds || []);
      for (const aid of idsToAdd) {
        if (!failedSet.has(aid)) allAlbumedIds.add(aid);
      }
      if (addRes.added > 0) {
        invalidateUserPhotosReadCache(userId, { allUsersAlbums: true, skipPhotoRecInvalidation: true });
        autoAdded.push({ albumId: albId, albumName: alb.albumName || "未命名相册", addedCount: addRes.added, reason });
      }
      continue;
    }

    const totalCount = filtered.length;
    const capped = totalCount > MAX_ALBUM_WRITE_ASSET_IDS;
    const cappedItems = capped ? filtered.slice(0, MAX_ALBUM_WRITE_ASSET_IDS) : filtered;
    const filteredAssetIds = cappedItems.map((x) => x.id);
    const access = albumAccess.get(albId);
    addToExisting.push({
      albumId: albId,
      albumName: alb.albumName || "未命名相册",
      reason,
      effectiveMode,
      isOwned: access.owned,
      ...(access.owned ? {} : { shared: true, ownerName: access.ownerName }),
      rule,
      count: filteredAssetIds.length,
      ...(capped ? { capped: true, totalCount } : {}),
      assetIds: filteredAssetIds,
      previews: cappedItems.slice(0, 4),
      items: cappedItems.slice(0, 200),
    });
  }

  if (onlyAutoAdd) {
    return { addToExisting: [], createNew: [], autoAdded, rules: rulesOut, complete: true, generatedAt: Date.now() };
  }

  // Priority #2: Detect un-albumed dense event/trip clusters for "Recommend New Album"
  // Rolling scan from newest monthly bucket into history in bounded concurrent batches;
  // already-albumed photos never count toward early-stop quotas, and early-stop ONLY triggers
  // after a mathematically confirmed >2-day active-day gap breakpoint on complete (non-degraded) buckets.
  const createNew = [];
  let bucketItemCapHit = false;
  let unalbumedCapHit = false;
  let historyBucketsTruncated = false;
  let timelineBucketsFailed = false;
  let timelineFailedBuckets = 0;
  let timelineInvalidDates = false;
  let unalbumedScanned = 0;
  let bucketsScanned = 0;
  const isTimelineIncompleteNow = () =>
    Boolean(
      timelineBucketsFailed ||
        timelineFailedBuckets > 0 ||
        timelineInvalidDates ||
        bucketItemCapHit ||
        unalbumedCapHit ||
        historyBucketsTruncated
    );
  try {
    const qs = "visibility=timeline&isTrashed=false&withStacked=true&withPartners=false&order=desc";
    const timelineBucketsRes = await fetchImmichJsonWithRetry(
      `${IMMICH_INTERNAL_URL}/api/timeline/buckets?${qs}`,
      apiKey,
      { timeoutMs: 12000, retries: 1, validate: isValidImmichBucketList }
    );
    if (!timelineBucketsRes.ok) {
      timelineBucketsFailed = true;
    } else {
      const seenBucketKeys = new Set();
      const dedupBuckets = [];
      for (const b of timelineBucketsRes.data) {
        const tb = b.timeBucket.trim();
        if (seenBucketKeys.has(tb)) continue;
        seenBucketKeys.add(tb);
        const cnt = typeof b.count === "number" && Number.isFinite(b.count) ? b.count : null;
        dedupBuckets.push({ timeBucket: tb, count: cnt });
      }
      dedupBuckets.sort((a, b) => b.timeBucket.localeCompare(a.timeBucket));

      if (dedupBuckets.length > PHOTO_REC_MAX_HISTORY_BUCKETS) {
        historyBucketsTruncated = true;
      }
      const buckets = dedupBuckets.slice(0, PHOTO_REC_MAX_HISTORY_BUCKETS);

      const byDay = new Map(); // YYYY-MM-DD -> { day, total, unalbumed: [] }
      const seenTimelineIds = new Set();

      const ingestBucketData = (timeBucket, bData, expectedCount) => {
        if (bData == null) {
          timelineFailedBuckets++;
          return;
        }
        const payloadCheck = validateTimelineBucketPayload(bData);
        if (!payloadCheck.ok) {
          timelineFailedBuckets++;
          return;
        }
        // Conservative check ONLY when bucket list claims count > 0 yet detail returns 0 rows at all;
        // deliberately do NOT assert bucket.count === payloadCheck.count because real Immich instances
        // legitimately differ by trashed/archived/syncing assets.
        if (expectedCount != null && expectedCount > 0 && payloadCheck.count === 0) {
          timelineFailedBuckets++;
          return;
        }

        // Validate raw date fields on owned non-trashed entries before normalizeTimelineBucket
        // can fall back to `${bucketKey}T00:00:00.000Z` or silently drop invalid dates.
        const invalidDateIds = new Set();
        if (Array.isArray(bData)) {
          for (const entry of bData) {
            if (entry.isTrashed === true) continue;
            if (expectedOwner && String(entry.ownerId || "").trim() !== expectedOwner) continue;
            const rawDate =
              entry.fileCreatedAt !== undefined && entry.fileCreatedAt !== null
                ? entry.fileCreatedAt
                : entry.createdAt;
            if (!isValidIsoDateStr(rawDate)) {
              timelineInvalidDates = true;
              invalidDateIds.add(entry.id.trim());
            }
          }
        } else {
          const len = bData.id.length;
          const hasFileCreatedAt = Array.isArray(bData.fileCreatedAt);
          const hasCreatedAt = Array.isArray(bData.createdAt);
          for (let i = 0; i < len; i++) {
            if (Array.isArray(bData.isTrashed) && bData.isTrashed[i] === true) continue;
            if (expectedOwner && String(bData.ownerId[i] || "").trim() !== expectedOwner) continue;
            const rawDate =
              hasFileCreatedAt && bData.fileCreatedAt[i] !== undefined && bData.fileCreatedAt[i] !== null
                ? bData.fileCreatedAt[i]
                : hasCreatedAt
                ? bData.createdAt[i]
                : undefined;
            if (!isValidIsoDateStr(rawDate)) {
              timelineInvalidDates = true;
              invalidDateIds.add(bData.id[i].trim());
            }
          }
        }

        const norm = normalizeTimelineBucket(timeBucket, bData, 0, PHOTO_REC_MAX_BUCKET_ITEMS, expectedOwner);
        if (norm.hasMoreInBucket) {
          bucketItemCapHit = true;
        }
        for (const it of norm.items) {
          if (seenTimelineIds.has(it.id)) continue;
          seenTimelineIds.add(it.id);
          if (invalidDateIds.has(it.id) || !isValidIsoDateStr(it.fileCreatedAt)) {
            timelineInvalidDates = true;
            continue;
          }
          const day = String(it.fileCreatedAt).trim().slice(0, 10);
          const isUnalbumed = !allAlbumedIds.has(it.id);
          if (isUnalbumed && unalbumedScanned >= PHOTO_REC_MAX_UNALBUMED_SCANNED) {
            unalbumedCapHit = true;
            break;
          }
          let rec = byDay.get(day);
          if (!rec) {
            rec = { day, total: 0, unalbumed: [] };
            byDay.set(day, rec);
          }
          rec.total++;
          if (isUnalbumed) {
            rec.unalbumed.push(it);
            unalbumedScanned++;
          }
        }
      };

      const fetchOneBucket = (b) =>
        fetchImmichJson(
          `${IMMICH_INTERNAL_URL}/api/timeline/bucket?timeBucket=${encodeURIComponent(b.timeBucket)}&${qs}`,
          apiKey,
          undefined,
          12000
        )
          .catch(() => null)
          .then((bData) => ({ timeBucket: b.timeBucket, expectedCount: b.count, bData }));

      let cursor = 0;
      let oldestScannedBucket = null;
      let earlyStoppedStableBoundary = null;
      while (cursor < buckets.length) {
        const batch = buckets.slice(cursor, cursor + PHOTO_REC_BUCKET_BATCH_CONCURRENCY);
        const batchResults = await Promise.all(batch.map(fetchOneBucket));
        for (const res of batchResults) {
          bucketsScanned++;
          oldestScannedBucket = res.timeBucket;
          ingestBucketData(res.timeBucket, res.bData, res.expectedCount);
          if (unalbumedCapHit) break;
        }
        cursor += batch.length;

        if (unalbumedCapHit) break;
        if (cursor >= buckets.length) break;

        // Never confirm a >2-day gap early-stop when any scanned timeline bucket failed or truncated
        if (!isTimelineIncompleteNow()) {
          const { activeDays, valid } = buildTripClustersFromByDay(byDay, dismissals.newCluster);
          const stableBoundaryDay = findConfirmedStableBoundaryDay(activeDays, oldestScannedBucket);
          const settledValidCount = stableBoundaryDay
            ? valid.filter((c) => c.startDate >= stableBoundaryDay).length
            : 0;

          if (settledValidCount >= PHOTO_REC_CLUSTER_TARGET) {
            earlyStoppedStableBoundary = stableBoundaryDay;
            break;
          }
        }
      }

      const { valid: rawFinalClusters } = buildTripClustersFromByDay(byDay, dismissals.newCluster);
      const finalClusters = earlyStoppedStableBoundary
        ? rawFinalClusters.filter((c) => c.startDate >= earlyStoppedStableBoundary)
        : rawFinalClusters;

      // 行程聚类 → 已有相册：候选为自己的相册与共享给我的相册（不含身份整理相册），
      // 只读取我能看到的相册画像；他人未共享的相册从未被读取，不可能成为匹配目标。
      const tripAlbums = [];
      for (const alb of indexAlbums) {
        const albId = String(alb.id);
        const idx = albumIndexById.get(albId);
        const access = albumAccess.get(albId);
        if (managedAlbums.has(albId) || !idx || !idx.profile || !access) continue;
        if (["off", "pets", "people"].includes((rulesMap.get(albId) || {}).matchMode)) continue;
        tripAlbums.push({
          id: albId, name: alb.albumName || "未命名相册", startDate: alb.startDate || "", endDate: alb.endDate || "",
          isOwned: access.owned, canAdd: access.canAdd, ownerName: access.ownerName, profile: idx.profile,
        });
      }
      const matchedClusters = new Set();
      for (const c of finalClusters) {
        const match = familyShare.matchTripCluster(c, tripAlbums);
        if (!match) continue;
        const target = match.album;
        if (!target.canAdd) {
          c.existingAlbum = { id: target.id, name: target.name, ownerName: target.ownerName, canAdd: false };
          continue;
        }
        matchedClusters.add(c);
        const fresh = c.items.filter((it) => !dismissals.existingAsset.has(`${target.id}:${it.id}`));
        // 成员已忽略过这批照片对该相册的建议：不再改推「新建相册」。
        if (fresh.length === 0) continue;
        fresh.sort((a, b) => String(b.fileCreatedAt || "").localeCompare(String(a.fileCreatedAt || "")));
        const rangeLabel = formatShortDateRange(c.startDate, c.endDate);
        const reason = match.dateOnly
          ? `日期与相册重合（${rangeLabel}）`
          : `同一行程（${rangeLabel}${match.place ? ` · ${match.place}` : ""}）`;
        const prev = addToExisting.find((x) => x.albumId === target.id);
        if (prev) {
          const seen = new Set(prev.assetIds);
          const extra = fresh.filter((it) => !seen.has(it.id));
          prev.assetIds = prev.assetIds.concat(extra.map((x) => x.id)).slice(0, MAX_ALBUM_WRITE_ASSET_IDS);
          prev.count = prev.assetIds.length;
          prev.items = (prev.items || []).concat(extra).slice(0, 200);
          continue;
        }
        const capped = fresh.length > MAX_ALBUM_WRITE_ASSET_IDS;
        const cappedItems = capped ? fresh.slice(0, MAX_ALBUM_WRITE_ASSET_IDS) : fresh;
        addToExisting.push({
          albumId: target.id,
          albumName: target.name,
          reason,
          effectiveMode: "trip",
          source: "trip",
          clusterKey: c.clusterKey,
          isOwned: target.isOwned,
          ...(target.isOwned ? {} : { shared: true, ownerName: target.ownerName }),
          rule: rulesOut[target.id] || { matchMode: "auto", keywords: "", autoAdd: false, maxVisualItems: 48, updatedAt: null },
          count: cappedItems.length,
          ...(capped ? { capped: true, totalCount: fresh.length } : {}),
          assetIds: cappedItems.map((x) => x.id),
          previews: cappedItems.slice(0, 4),
          items: cappedItems.slice(0, 200),
        });
      }

      for (const c of finalClusters) {
        if (matchedClusters.has(c)) continue;
        // Sort items newest first for display and enforce unified 3,000-photo group cap
        c.items.sort((a, b) => String(b.fileCreatedAt || "").localeCompare(String(a.fileCreatedAt || "")));
        const totalCount = c.items.length;
        const capped = totalCount > MAX_ALBUM_WRITE_ASSET_IDS;
        const cappedItems = capped ? c.items.slice(0, MAX_ALBUM_WRITE_ASSET_IDS) : c.items;
        const assetIds = cappedItems.map((x) => x.id);
        const cities = [...new Set(cappedItems.map((x) => x.city).filter(Boolean))];
        const rangeLabel = formatShortDateRange(c.startDate, c.endDate);
        const title = cities.length > 0 ? `${cities[0]} · ${rangeLabel}` : `${rangeLabel} 旅拍`;
        createNew.push({
          clusterKey: c.clusterKey,
          title,
          startDate: c.startDate,
          endDate: c.endDate,
          count: assetIds.length,
          ...(capped ? { capped: true, totalCount } : {}),
          assetIds,
          previews: cappedItems.slice(0, 4),
          items: cappedItems.slice(0, 300),
          ...(c.existingAlbum ? { existingAlbum: c.existingAlbum } : {}),
        });
      }
      createNew.sort((a, b) => b.endDate.localeCompare(a.endDate));
    }
  } catch {
    timelineBucketsFailed = true;
  }

  const truncated = Boolean(bucketItemCapHit || unalbumedCapHit || historyBucketsTruncated);
  const timelineIncomplete = isTimelineIncompleteNow();
  return {
    addToExisting,
    createNew: createNew.slice(0, PHOTO_REC_MAX_CREATE_NEW),
    autoAdded,
    rules: rulesOut,
    complete: true,
    meta: {
      truncated,
      visualVerificationIncomplete: verificationBudget.incomplete,
      timelineIncomplete,
      timelineBucketsFailed,
      timelineInvalidDates,
      bucketItemCapHit,
      unalbumedCapHit,
      historyBucketsTruncated,
      unalbumedScanned,
      bucketsScanned,
      timelineFailedBuckets,
    },
    sharedFingerprint,
    generatedAt: Date.now(),
  };
}

// 当前共享范围指纹（本人密钥读取）；读取失败返回 null，调用方按「范围未知」处理而不复用缓存。
async function currentSharedFingerprint(row, onShared) {
  const res = await fetchImmichJsonWithRetry(`${IMMICH_INTERNAL_URL}/api/albums?shared=true`, row.api_key, {
    timeoutMs: 15000,
    retries: 1,
    validate: isValidImmichAlbumList,
  });
  if (res.ok && onShared) await onShared(res.data);
  return res.ok ? familyShare.sharedScopeFingerprint(res.data, String(row.immich_user_id || "").trim(), extractStrictAlbumOwnerId) : null;
}

const PHOTO_REC_MAX_RETRY_AGE_MS = 5 * 60 * 1000;

async function getOrComputePhotoRecommendations(userId, immichRow, opts) {
  const uid = String(userId);
  const onlyAutoAdd = Boolean(opts && opts.onlyAutoAdd);
  const forceRefresh = Boolean(opts && opts.forceRefresh);
  const hasRetryAgeMs =
    opts &&
    opts.retryAgeMs !== undefined &&
    opts.retryAgeMs !== null &&
    Number.isFinite(Number(opts.retryAgeMs)) &&
    Number(opts.retryAgeMs) >= 0;
  const retryAgeMs = hasRetryAgeMs ? Math.min(Number(opts.retryAgeMs), PHOTO_REC_MAX_RETRY_AGE_MS) : null;
  const rawRetrySince = opts && opts.retrySince != null ? Number(opts.retrySince) : NaN;
  const legacyRetrySince = Number.isFinite(rawRetrySince) && rawRetrySince > 0 ? rawRetrySince : 0;
  const fullKey = `${uid}:full`;
  const autoKey = `${uid}:auto`;
  const modeKey = onlyAutoAdd ? autoKey : fullKey;

  // Per-user scan coordination: if a same-version full scan is already in flight, reuse it;
  // if a same-version background autoAdd sweep is in flight, wait for it before starting a full scan.
  if (!onlyAutoAdd) {
    const verBeforeWait = getPhotoRecCacheVersion(uid);
    const existingFull = photoRecInFlight.get(fullKey);
    if (existingFull && existingFull.version === verBeforeWait) {
      return existingFull.promise;
    }
    const existingAuto = photoRecInFlight.get(autoKey);
    if (existingAuto && existingAuto.version === verBeforeWait) {
      await existingAuto.promise.catch(() => null);
    }
  }

  const currentVersion = getPhotoRecCacheVersion(uid);

  if (!onlyAutoAdd) {
    const cached = photoRecCache.get(uid);
    const nowTs = Date.now();
    if (cached && cached.version === currentVersion && nowTs < cached.expiresAt) {
      const effectiveRetrySince = retryAgeMs !== null ? nowTs - retryAgeMs : legacyRetrySince;
      if (!forceRefresh || (effectiveRetrySince > 0 && cached.computedAt >= effectiveRetrySince)) {
        return cached.data;
      }
    }
  }

  // If background onlyAutoAdd arrives while a same-version full scan is in flight, coalesce onto it
  // because the full scan already evaluates and commits all autoAdd rules for this version.
  if (onlyAutoAdd) {
    const existingFull = photoRecInFlight.get(fullKey);
    if (existingFull && existingFull.version === currentVersion) {
      const fullData = await existingFull.promise;
      return {
        addToExisting: [],
        createNew: [],
        autoAdded: (fullData && Array.isArray(fullData.autoAdded)) ? fullData.autoAdded : [],
        rules: (fullData && fullData.rules) || {},
        complete: Boolean(fullData && fullData.complete !== false),
        generatedAt: Date.now(),
      };
    }
  }

  // Single-flight coalescing: both ordinary requests and refresh=1 coalesce onto an existing
  // in-flight computation of the exact same latest cache version (never stacking duplicate scans).
  // Stale-version in-flight scans are never reused by newer-version requests.
  const existing = photoRecInFlight.get(modeKey);
  if (existing && existing.version === currentVersion) {
    return existing.promise;
  }

  const startVersion = currentVersion;
  const entry = {
    version: startVersion,
    startedAt: Date.now(),
    onlyAutoAdd,
    promise: null,
  };
  entry.promise = computePhotoRecommendationsForUser(uid, immichRow, { onlyAutoAdd, startVersion })
    .then((data) => {
      if (onlyAutoAdd && data && Array.isArray(data.autoAdded) && data.autoAdded.length > 0) {
        invalidatePhotoRecCache(uid);
      }
      const isCacheable = Boolean(
        !onlyAutoAdd &&
          data &&
          data.complete !== false &&
          !(data.meta && (data.meta.timelineIncomplete || data.meta.visualVerificationIncomplete))
      );
      if (isCacheable && getPhotoRecCacheVersion(uid) === startVersion) {
        const nowTs = Date.now();
        photoRecCache.set(uid, {
          expiresAt: nowTs + PHOTO_REC_CACHE_TTL_MS,
          computedAt: nowTs,
          version: startVersion,
          data,
        });
      }
      return data;
    })
    .finally(() => {
      if (photoRecInFlight.get(modeKey) === entry) {
        photoRecInFlight.delete(modeKey);
      }
    });
  photoRecInFlight.set(modeKey, entry);
  return entry.promise;
}

app.get("/api/family/photos/recommendations", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  res.set("Vary", "Cookie");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const row = getUserImmichKeyRow(user);
  if (!row) return res.json({ addToExisting: [], createNew: [], autoAdded: [], rules: {}, ready: false });
  const forceRefresh = req.query.refresh === "1" || req.query.force === "1";
  const hasRetryAgeMs =
    req.query && req.query.retryAgeMs !== undefined && String(req.query.retryAgeMs).trim() !== "";
  const rawRetryAgeMs = hasRetryAgeMs ? Number(req.query.retryAgeMs) : NaN;
  const retryAgeMs = Number.isFinite(rawRetryAgeMs) && rawRetryAgeMs >= 0 ? rawRetryAgeMs : null;
  const rawRetrySince = req.query && req.query.retrySince != null ? Number(req.query.retrySince) : NaN;
  const retrySince = Number.isFinite(rawRetrySince) && rawRetrySince > 0 ? rawRetrySince : 0;
  try {
    // 共享相册被撤销或权限变化后，旧缓存可能仍含已撤销的相册：范围不一致（或无法确认）时不复用缓存。
    const fpBefore = await currentSharedFingerprint(row, async list => {
      // Web 并行请求独立的身份推荐流，避免被普通建议的长计算阻塞或重复强刷。
      if (req.get('X-Subject-Feed') === 'separate') return;
      try { await scheduleSubjectReviews(user, row, list, forceRefresh); }
      catch { console.warn('身份相册自动扫描暂不可用'); }
    });
    const cachedRec = photoRecCache.get(String(user.id));
    if (cachedRec && (!fpBefore || (cachedRec.data && cachedRec.data.sharedFingerprint !== fpBefore))) {
      invalidatePhotoRecCache(user.id);
    }
    let data = await getOrComputePhotoRecommendations(user.id, row, {
      onlyAutoAdd: false,
      forceRefresh,
      retryAgeMs,
      retrySince,
    });
    // 返回前无条件按实时共享范围核验：计算期间撤销共享时，不能返回含已撤销相册的结果。
    if (data && data.complete !== false) {
      const fpLive = await currentSharedFingerprint(row);
      if (!fpLive || data.sharedFingerprint !== fpLive) {
        invalidatePhotoRecCache(user.id);
        data = await getOrComputePhotoRecommendations(user.id, row, { onlyAutoAdd: false, forceRefresh: true });
        const fpAfter = await currentSharedFingerprint(row);
        if (data && data.complete !== false && (!fpAfter || data.sharedFingerprint !== fpAfter)) {
          invalidatePhotoRecCache(user.id);
          return res.status(503).json({ statusCode: 503, error: "shared_scope_changed", message: "共享范围正在变化，请稍后重试" });
        }
      }
    }
    if (data && data.complete === false) {
      return res.status(502).json({
        statusCode: 502,
        error: "immich_album_index_incomplete",
        incomplete: true,
        failedAlbumIndexCount: data.failedAlbumIndexCount || 0,
        message: "相册索引不完整，暂无法生成整理建议，请稍后重试",
      });
    }
    const managedAlbums = albumReview.pairs(hubDb, row.immich_user_id).flatMap(p => p.albums);
    const { sharedFingerprint: _scope, ...payload } = data;
    return res.json({ ready: true, ...payload, managedAlbums,
      addToExisting: data.addToExisting.filter(x => !managedAlbums.includes(x.albumId)) });
  } catch (err) {
    return res.status(502).json({ statusCode: 502, error: "immich_rec_failed", message: `生成整理建议失败：${err.message}` });
  }
}));

const scheduleSubjectReviews = albumReview.install(app, {
  auth: getAuthUser, binding: getUserImmichKeyRow, snapshot: captureImmichBindingSnapshot,
  verify: verifyImmichBindingSnapshot, db: () => hubDb, uuid: UUID_RE,
  get: (route, key) => fetchImmichJson(IMMICH_INTERNAL_URL + route, key, null, 15000),
  request: (route, key, opts) => fetchImmichNoRedirect(IMMICH_INTERNAL_URL + route, key, opts),
  albumIds: fetchAlbumAssetIdSet, ownerOf: extractStrictAlbumOwnerId, add: addAssetsToImmichAlbumBatched,
  cacheDir: path.join(path.dirname(HUB_DB_PATH), 'pet-features'),
  invalidate: (uid, owner) => {
    invalidateUserPhotosReadCache(uid, { allUsersAlbums: true });
    const aliases = hubDb.prepare('SELECT pingvin_user_id FROM immich_backup_keys WHERE immich_user_id=?').all(owner);
    for (const a of aliases) if (a.pingvin_user_id && a.pingvin_user_id !== uid) invalidatePhotoRecCache(a.pingvin_user_id);
    // 共享出去的相册可能因此进入或退出家庭成员的身份整理，成员的整理建议一并刷新。
    for (const other of [...photoRecCache.keys()]) if (other !== String(uid)) invalidatePhotoRecCache(other);
  },
});

// 共享人物：只读其他成员的人物名称，并只保留出现在共享给当前成员的照片中的那部分。
familyShare.installSharedPeople(app, {
  auth: getAuthUser, binding: getUserImmichKeyRow, snapshot: captureImmichBindingSnapshot,
  verify: verifyImmichBindingSnapshot, uuid: UUID_RE, ownerOf: extractStrictAlbumOwnerId,
  albumIds: fetchAlbumAssetIdSet,
  get: (route, key) => fetchImmichJson(IMMICH_INTERNAL_URL + route, key, null, 15000),
  request: (route, key, opts) => fetchImmichNoRedirect(IMMICH_INTERNAL_URL + route, key, opts),
  // 仅限已绑定家庭账号的 Immich 用户；遗留、未认领的密钥不参与。
  keyFor: (immichUserId) => {
    const found = hubDb
      .prepare("SELECT api_key FROM immich_backup_keys WHERE immich_user_id = ? AND pingvin_user_id IS NOT NULL ORDER BY updated_at DESC LIMIT 1")
      .get(String(immichUserId || ""));
    return found && found.api_key ? found.api_key : null;
  },
});

// 只在本人的实时列表里查找当前这一本。共享相册需同时命中 shared=true 和显式成员身份。
async function smartRuleAlbum(row, viewer, albumId, shared) {
  const list = await fetchImmichJson(`${IMMICH_INTERNAL_URL}/api/albums${shared ? "?shared=true" : ""}`, row.api_key, null, 15000);
  if (!Array.isArray(list)) throw new Error("invalid_album_list");
  return list.find(a => {
    if (a?.id !== albumId) return false;
    const own = parseAlbumOwnership(a, viewer);
    if (!own.ownerId || own.ownerId !== extractStrictAlbumOwnerId(a)) return false;
    return shared ? !own.isOwned && own.isMember : own.isOwned;
  });
}

const DEFAULT_SMART_RULE = Object.freeze({ matchMode: "auto", keywords: "", autoAdd: true, maxVisualItems: 48, petIds: [], personIds: [], multiMatch: "any", requireConfirm: false, updatedAt: null });

app.get("/api/family/photos/albums/:albumId/smart-rule", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  res.set("Vary", "Cookie");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const albumId = String(req.params.albumId || "").trim();
  if (!UUID_RE.test(albumId)) return res.status(400).json({ statusCode: 400, error: "invalid_album_id", message: "无效的相册 ID" });
  const row = getUserImmichKeyRow(user);
  const snap = row && captureImmichBindingSnapshot(user, row);
  const viewer = snap?.immichUserId;
  // 未绑定时不读取任何已存规则，只给出默认值。
  if (!viewer) return res.json({ albumId, rule: { ...DEFAULT_SMART_RULE }, managed: false, bound: false, petReady: albumReview.petReady() });
  let album;
  try {
    album = await smartRuleAlbum(row, viewer, albumId, false) || await smartRuleAlbum(row, viewer, albumId, true);
  } catch {
    return res.status(502).json({ message: "读取智能规则失败，请稍后重试" });
  }
  const check = verifyImmichBindingSnapshot(user, snap);
  if (!check.ok) return res.status(check.status).json({ message: check.message });
  if (!album) return res.status(403).json({ message: "无法查看此相册" });
  const owner = extractStrictAlbumOwnerId(album);
  const type = albumSubjectType(albumReview.kindsAmong(hubDb, owner, [albumId]).get(albumId));
  if (owner !== viewer && type !== "pet") return res.status(403).json({ message: "无法查看此规则" });
  if (owner !== viewer) {
    // 家人看到的是所有者设定的宠物相册：只展示识别对象，不暴露规则细节。
    const subject = { type, name: album.albumName || "", thumbUrl: albumCoverThumbUrl(album) };
    return res.json({ albumId, managed: true, subject, rule: { autoAdd: false } });
  }
  const subject = type === "pet" ? { type, name: album.albumName || "", thumbUrl: albumCoverThumbUrl(album) } : undefined;
  return res.json({ albumId, rule: getAlbumSmartRule(user.id, albumId, viewer), managed: !!type, ...(subject ? { subject } : {}), petReady: albumReview.petReady() });
}));

// 统一智能规则：智能自动 / 同行程日期 / 以图搜图 / 按宠物（多选）/ 按人物（多选）/ 关闭。
// Fail-Closed：必须已绑定、必须是本人相册（实时正向核验），匹配方式必须显式给出。
app.put("/api/family/photos/albums/:albumId/smart-rule", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const albumId = String(req.params.albumId || "").trim();
  if (!UUID_RE.test(albumId)) return res.status(400).json({ statusCode: 400, error: "invalid_album_id", message: "无效的相册 ID" });
  const row = getUserImmichKeyRow(user);
  const snap = row && captureImmichBindingSnapshot(user, row);
  const owner = snap?.immichUserId || "";
  if (!owner) return res.status(412).json({ statusCode: 412, error: "immich_not_linked", message: "请先绑定云相册" });
  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  let ownAlbum;
  let shared;
  try {
    ownAlbum = await smartRuleAlbum(row, owner, albumId, false);
    if (!ownAlbum) shared = await smartRuleAlbum(row, owner, albumId, true);
  } catch {
    return res.status(502).json({ message: "无法核实相册权限，请重试" });
  }
  let check = verifyImmichBindingSnapshot(user, snap);
  if (!check.ok) return res.status(check.status).json({ message: check.message });
  if (shared) return res.status(403).json({ message: "只有相册主人可以修改规则" });
  if (!ownAlbum) return res.status(403).json({ message: "只能修改自己相册的规则" });
  if (typeof body.matchMode !== "string" || !SMART_RULE_MODES.includes(body.matchMode.trim())) {
    return res.status(400).json({ statusCode: 400, error: "invalid_match_mode", message: "请选择匹配方式" });
  }
  const matchMode = body.matchMode.trim();
  const subject = matchMode === "pets" || matchMode === "people";
  let ids = [];
  if (subject) {
    const raw = matchMode === "pets" ? body.petIds : body.personIds;
    ids = Array.isArray(raw) ? [...new Set(raw.filter((x) => typeof x === "string" && x))] : [];
    if (!ids.length || ids.length > 12 || (matchMode === "people" && !ids.every((x) => UUID_RE.test(x)))) {
      return res.status(400).json({ message: matchMode === "pets" ? "请选择 1–12 只宠物" : "请选择 1–12 位人物" });
    }
    if (body.multiMatch !== undefined && !["any", "all"].includes(body.multiMatch)) {
      return res.status(400).json({ message: "无效的组合方式" });
    }
    const lane = albumReview.pairs(hubDb, owner).find((p) => p.kind === matchMode);
    if (lane && !lane.albums.includes(albumId) && lane.albums.length >= albumReview.MAX_TARGETS) {
      return res.status(409).json({ message: `最多 ${albumReview.MAX_TARGETS} 本相册按${matchMode === "pets" ? "宠物" : "人物"}整理` });
    }
  }
  if (matchMode === "pets") {
    if (!albumReview.petReady()) return res.status(503).json({ message: "宠物模型未就绪，请先配置本机识别服务" });
    const known = new Set(albumReview.petProfiles(hubDb, owner).map((p) => p.id));
    if (!ids.every((id) => known.has(id))) return res.status(400).json({ message: "宠物已删除或不存在，请刷新后重选" });
  }
  if (matchMode === "people") {
    let people;
    try {
      const raw = await fetchImmichJson(`${IMMICH_INTERNAL_URL}/api/people?size=150&withHidden=false`, row.api_key, null, 15000);
      people = Array.isArray(raw) ? raw : raw && raw.people;
    } catch {
      return res.status(502).json({ message: "无法核实人物，请重试" });
    }
    check = verifyImmichBindingSnapshot(user, snap);
    if (!check.ok) return res.status(check.status).json({ message: check.message });
    if (!Array.isArray(people) || !ids.every((id) => people.some((p) => p && p.id === id && !p.isHidden && String(p.name || "").trim()))) {
      return res.status(400).json({ message: "请选择已命名且可见的人物" });
    }
  }
  const keywords = typeof body.keywords === "string" ? body.keywords.trim().slice(0, 120) : "";
  const hasAutoAddField = Object.prototype.hasOwnProperty.call(body, "autoAdd") && body.autoAdd !== undefined;
  const requestedAutoAdd = hasAutoAddField ? body.autoAdd === true : !subject;
  // 宠物与人物默认进入待确认建议；勾选「识别后自动加入」才直接入册。
  const requireConfirm = subject
    ? (typeof body.requireConfirm === "boolean" ? body.requireConfirm : !requestedAutoAdd)
    : false;
  const autoAdd = matchMode !== "off" && (subject ? !requireConfirm : requestedAutoAdd);
  const maxVisualItems = Math.max(4, Math.min(120, parseInt(String(body.maxVisualItems || 48), 10) || 48));
  const multiMatch = subject && ids.length > 1 && body.multiMatch === "all" ? "all" : "any";
  const updatedAt = albumReview.saveRule(hubDb, {
    userId: user.id, owner, albumId, mode: matchMode, keywords, autoAdd, maxVisualItems,
    petIds: matchMode === "pets" ? ids : [], personIds: matchMode === "people" ? ids : [], multi: multiMatch, confirm: requireConfirm,
  });
  invalidatePhotoRecCache(user.id);
  invalidateUserPhotosReadCache(user.id, { allUsersAlbums: true });
  return res.json({
    ok: true,
    albumId,
    rule: getAlbumSmartRule(user.id, albumId, owner),
    ...(subject ? { scanRequired: true } : {}),
    updatedAt,
  });
}));

app.post("/api/family/photos/recommendations/dismiss", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const type = String((req.body && req.body.type) || "").trim();
  const now = Date.now();
  const stmt = hubDb.prepare(
    "INSERT OR REPLACE INTO photo_rec_dismissals (user_id, rec_type, rec_key, created_at) VALUES (?, ?, ?, ?)"
  );
  if (type === "existing_asset") {
    const albumId = String((req.body && req.body.albumId) || "").trim();
    const rawIds = req.body && Array.isArray(req.body.assetIds) ? req.body.assetIds : [];
    const ids = [...new Set(rawIds.map((x) => String(x || "").trim()).filter((x) => UUID_RE.test(x)))].slice(0, 500);
    if (!UUID_RE.test(albumId) || ids.length === 0) {
      return res.status(400).json({ statusCode: 400, error: "invalid_dismiss", message: "无效的忽略参数" });
    }
    const row = getUserImmichKeyRow(user);
    const dismissed = recordExistingAssetDismissals(user.id, row && row.immich_user_id, albumId, ids);
    return res.json({ ok: true, dismissed });
  }
  if (type === "new_cluster") {
    const clusterKey = String((req.body && req.body.clusterKey) || "").trim();
    if (!/^\d{4}-\d{2}-\d{2}\.\.\d{4}-\d{2}-\d{2}$/.test(clusterKey)) {
      return res.status(400).json({ statusCode: 400, error: "invalid_cluster_key", message: "无效的日期分组标识" });
    }
    stmt.run(String(user.id), "new_cluster", clusterKey, now);
    invalidatePhotoRecCache(user.id);
    return res.json({ ok: true, dismissed: 1 });
  }
  return res.status(400).json({ statusCode: 400, error: "invalid_type", message: "无效的忽略类型" });
}));

// === Zero-Config Pre-Bound Desktop Photo Uploader ZIP ===
const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32Buf(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function buildStoreZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const ent of entries) {
    const nameBuf = Buffer.from(ent.name, "utf8");
    const dataBuf = Buffer.isBuffer(ent.data) ? ent.data : Buffer.from(String(ent.data), "utf8");
    const crc = crc32Buf(dataBuf);
    const lhdr = Buffer.alloc(30);
    lhdr.writeUInt32LE(0x04034b50, 0);
    lhdr.writeUInt16LE(20, 4);
    lhdr.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    lhdr.writeUInt16LE(0, 8);      // method 0 (STORE)
    lhdr.writeUInt16LE(0, 10);
    lhdr.writeUInt16LE(0x5821, 12);
    lhdr.writeUInt32LE(crc, 14);
    lhdr.writeUInt32LE(dataBuf.length, 18);
    lhdr.writeUInt32LE(dataBuf.length, 22);
    lhdr.writeUInt16LE(nameBuf.length, 26);
    lhdr.writeUInt16LE(0, 28);
    localParts.push(lhdr, nameBuf, dataBuf);

    const chdr = Buffer.alloc(46);
    chdr.writeUInt32LE(0x02014b50, 0);
    chdr.writeUInt16LE(20, 4);
    chdr.writeUInt16LE(20, 6);
    chdr.writeUInt16LE(0x0800, 8);
    chdr.writeUInt16LE(0, 10);
    chdr.writeUInt16LE(0, 12);
    chdr.writeUInt16LE(0x5821, 14);
    chdr.writeUInt32LE(crc, 16);
    chdr.writeUInt32LE(dataBuf.length, 20);
    chdr.writeUInt32LE(dataBuf.length, 24);
    chdr.writeUInt16LE(nameBuf.length, 28);
    chdr.writeUInt16LE(0, 30);
    chdr.writeUInt16LE(0, 32);
    chdr.writeUInt16LE(0, 34);
    chdr.writeUInt16LE(0, 36);
    chdr.writeUInt32LE(0, 38);
    chdr.writeUInt32LE(offset, 42);
    centralParts.push(chdr, nameBuf);

    offset += lhdr.length + nameBuf.length + dataBuf.length;
  }
  const centralSize = centralParts.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

app.get("/api/family/photos/desktop-uploader.zip", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  res.set("Vary", "Cookie");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const row = getUserImmichKeyRow(user);
  if (!row || !row.api_key) {
    return res.status(412).json({ statusCode: 412, error: "immich_not_configured", message: "当前账号尚未绑定云相册" });
  }
  const pyPath = path.join(__dirname, "desktop-uploader", "upload_here.py");
  if (!fs.existsSync(pyPath)) {
    return res.status(500).json({ statusCode: 500, error: "uploader_missing", message: "上传脚本模板缺失" });
  }
  const pyBytes = fs.readFileSync(pyPath);
  const configJson = JSON.stringify(
    {
      immichUrl: PHOTOS_PUBLIC_URL,
      apiKey: row.api_key,
      account: row.immich_email || user.email,
      note: `This file contains your personal ${CANONICAL_APP_NAME} upload key. Do not share it publicly.`,
    },
    null,
    2
  ) + "\n";

  const batContent = [
    "@echo off",
    "chcp 65001 >nul",
    "setlocal EnableExtensions",
    `title ${CANONICAL_APP_NAME} 云相册 · 文件夹递归批量上传工具`,
    "",
    "set \"SCRIPT_DIR=%~dp0\"",
    "set \"PY_SCRIPT=%SCRIPT_DIR%upload_here.py\"",
    "",
    "if not exist \"%PY_SCRIPT%\" (",
    "  echo [错误] 找不到 upload_here.py。",
    "  echo 请先将 ZIP 完整解压，确保 Start_Upload_Here.bat、upload_here.py、uploader_config.json",
    "  echo 三个文件在同一个文件夹内（不要直接在压缩包预览窗口里双击运行）！",
    "  goto :done",
    ")",
    "",
    "set \"PY_CMD=\"",
    "",
    "py -3 -c \"import sys; raise SystemExit(0 if sys.version_info[0]>=3 else 1)\" >nul 2>nul",
    "if not errorlevel 1 (",
    "  set \"PY_CMD=py -3\"",
    "  goto :run",
    ")",
    "",
    "python -c \"import sys; raise SystemExit(0 if sys.version_info[0]>=3 else 1)\" >nul 2>nul",
    "if not errorlevel 1 (",
    "  set \"PY_CMD=python\"",
    "  goto :run",
    ")",
    "",
    "python3 -c \"import sys; raise SystemExit(0 if sys.version_info[0]>=3 else 1)\" >nul 2>nul",
    "if not errorlevel 1 (",
    "  set \"PY_CMD=python3\"",
    "  goto :run",
    ")",
    "",
    "for /d %%D in (\"%LOCALAPPDATA%\\Programs\\Python\\Python3*\" \"C:\\Python3*\") do (",
    "  if not defined PY_CMD call :try_py \"%%~fD\\python.exe\"",
    ")",
    "if defined PY_CMD goto :run",
    "",
    "echo.",
    "echo [提示] 这台电脑尚未安装 Python 3（Windows 自带的微软商店 python 占位符无法运行脚本）。",
    "where winget >nul 2>nul",
    "if not errorlevel 1 (",
    "  echo 正在尝试通过 winget 自动安装 Python 3.12...",
    "  winget install -e --id Python.Python.3.12 --accept-package-agreements --accept-source-agreements",
    "  echo.",
    "  echo 安装完成后，请关闭此窗口并重新双击 Start_Upload_Here.bat 即可开始上传！",
    ") else (",
    "  echo 请先到 https://www.python.org/downloads/ 下载安装 Python 3（安装时务必勾选 Add python.exe to PATH）",
    "  echo 安装完成后，重新双击 Start_Upload_Here.bat 即可开始上传！",
    ")",
    "goto :done",
    "",
    ":try_py",
    "if not exist \"%~1\" goto :eof",
    "\"%~1\" -c \"import sys; raise SystemExit(0 if sys.version_info[0]>=3 else 1)\" >nul 2>nul",
    "if not errorlevel 1 set \"PY_CMD=\"%~1\"\"",
    "goto :eof",
    "",
    ":run",
    "set \"TARGET_DIR=%SCRIPT_DIR%\"",
    "set \"EXTRA_ARGS=%*\"",
    "set \"FIRST_ARG=%~1\"",
    "if not \"%FIRST_ARG%\"==\"\" if not \"%FIRST_ARG:~0,1%\"==\"-\" (",
    "  set \"TARGET_DIR=%~1\"",
    "  set \"EXTRA_ARGS=%2 %3 %4 %5 %6 %7 %8 %9\"",
    ")",
    "if \"%TARGET_DIR:~-1%\"==\"\\\" set \"TARGET_DIR=%TARGET_DIR:~0,-1%\"",
    "if \"%TARGET_DIR:~1,1%\"==\":\" if \"%TARGET_DIR:~2,1%\"==\"\" set \"TARGET_DIR=%TARGET_DIR%/\"",
    "",
    "%PY_CMD% -B \"%PY_SCRIPT%\" \"%TARGET_DIR%\" %EXTRA_ARGS%",
    "if errorlevel 1 (",
    "  echo.",
    "  echo [提示] 运行已结束（退出码 %errorlevel%），请查看上方输出信息。",
    ")",
    "",
    ":done",
    "echo.",
    "pause",
    "",
  ].join("\r\n");

  const readmeTxt = [
    `${CANONICAL_APP_NAME} 云相册 · 电脑文件夹递归上传工具（已预填你的账号密钥，开箱即用）`,
    "",
    "使用方法（只要 2 步）：",
    "1. 把解压后的 3 个文件（Start_Upload_Here.bat、upload_here.py、uploader_config.json）",
    "   一起复制到你要上传的照片根文件夹里（例如 D:\\照片\\ ）。",
    "2. 双击 Start_Upload_Here.bat，按回车即可递归上传该文件夹及所有子文件夹里的全部照片/RAW/视频！",
    "",
    "特性说明：",
    "- 不会修改或删除你的本地原图。",
    "- 智能跳过重复 RAW：同目录/同拍摄时间已有同名 JPG 时，自动跳过巨大的 CR2/CR3/DNG 等 RAW 文件（无 JPG 的纯 RAW 仍会保留上传；如需强制全传可加 --include-raw）。",
    "- 自动 SHA-1 去重 + 断点续传：中途电脑关机或断网，重新双击即可跳过已传部分继续传。",
    "- 请勿把 uploader_config.json 转发给他人（内含你的个人云相册上传密钥）。",
    "",
  ].join("\r\n");

  const zipBuf = buildStoreZip([
    { name: "Start_Upload_Here.bat", data: batContent },
    { name: "upload_here.py", data: pyBytes },
    { name: "uploader_config.json", data: configJson },
    { name: "使用说明.txt", data: readmeTxt },
  ]);

  res.set("Content-Type", "application/zip");
  res.set("Content-Disposition", 'attachment; filename="MikanHub-PhotoUploader.zip"');
  res.set("Content-Length", String(zipBuf.length));
  return res.send(zipBuf);
}));

// === Duplicate Photo Detection & Safe Trash Cleanup ===
const lookupDuplicateStatus = (id, key) => fetchImmichJson(`${IMMICH_INTERNAL_URL}/api/assets/${id}`, key, undefined, 5000);
async function legacyDuplicateList(key, snap, target, final = false) {
  return duplicateReview.checkedList({
    owner: snap.immichUserId, target, final, binding: hashApiKeyForCache(JSON.stringify(snap)),
    list: () => fetchImmichJson(`${IMMICH_INTERNAL_URL}/api/duplicates`, key, undefined, 20000, 16 * 1024 * 1024),
    lookup: id => lookupDuplicateStatus(id, key),
    legacyRequest: (route, options) => fetchImmichNoRedirect(IMMICH_INTERNAL_URL + route, key, options),
  });
}

const vision = require('./vision-picker');
let photoPicker;
vision.install(app, { auth: getAuthUser, picker: () => photoPicker, wrap: asyncHandler });
const reviewBackground = duplicateReview.install(app, {
  picker: () => photoPicker,
  users: () => hubDb.prepare('SELECT pingvin_user_id AS id FROM immich_backup_keys WHERE pingvin_user_id IS NOT NULL').all(),
  exists: id => withPingvinDb(db => Boolean(db.prepare('SELECT 1 FROM User WHERE id=?').get(id))),
  lookup: lookupDuplicateStatus,
  wrap: asyncHandler, auth: getAuthUser, binding: getUserImmichKeyRow,
  snapshot: captureImmichBindingSnapshot, verify: verifyImmichBindingSnapshot, rev: getUserReviewRev, mediaRev: getUserMediaRev,
  cacheDir: path.join(path.dirname(HUB_DB_PATH), "duplicate-features"),
  list: key => fetchImmichJson(`${IMMICH_INTERNAL_URL}/api/duplicates`, key, undefined, 20000, 32 * 1024 * 1024),
  request: (route, key, options) => fetchImmichNoRedirect(IMMICH_INTERNAL_URL + route, key, options),
  tombstones: prepareDeleteTombstones,
  invalidate: (uid, owner, ids, confirmed) => invalidateUserPhotosReadCache(uid, {
    allUsersAlbums: true, mediaChanged: !confirmed, assetsRemoved: true, immichUserId: owner, assetIds: ids,
  }),
});

// 旧页不一定回传版本。有效展示凭据与歧义记录分开：列表刷新、组暂时消失或
// 快照淘汰都不能把同一登录中见过多个版本的组重新变成可无版本提交的组。
const legacyDuplicateViews = new Map();
const historyDir = path.join(path.dirname(HUB_DB_PATH), "duplicate-views");
let historyQueue = Promise.resolve(), nextHistorySweep = 0;
function legacyDuplicateSession(req, snap) {
  return hashApiKeyForCache(JSON.stringify([req.cookies.access_token, snap.userId]));
}
function legacyDuplicateStamp(session, snap, id, assets) {
  const members = duplicateReview.legacyMembers(assets, snap.immichUserId);
  if (!members) return null;
  return hashApiKeyForCache(JSON.stringify([session, snap.immichUserId, snap.keyHash, snap.updatedAt, snap.bindingGen, id, members]));
}
async function rememberLegacyDuplicates(key, expires, stamps) {
  const now = Date.now();
  if (!Number.isSafeInteger(expires) || expires <= now) throw Error("duplicate_session_expired");
  await fs.promises.mkdir(historyDir, { recursive: true, mode: 0o700 });
  if (now >= nextHistorySweep) {
    nextHistorySweep = now + 3600000;
    for (const name of await fs.promises.readdir(historyDir)) {
      const match = /^(\d+)-[a-f0-9]{64}\.json$/.exec(name);
      if (match && Number(match[1]) <= now) await fs.promises.unlink(path.join(historyDir, name)).catch(() => {});
    }
  }
  // 仅写会话、组和版本的摘要；损坏时拒绝展示，不能当成首次访问。
  const file = path.join(historyDir, `${expires}-${key}.json`);
  const checksum = entries => hashApiKeyForCache(JSON.stringify([key, expires, entries]));
  let first = new Map();
  try {
    const record = JSON.parse(await fs.promises.readFile(file, "utf8"));
    if (!Array.isArray(record.entries) || checksum(record.entries) !== record.checksum) throw Error("duplicate_history_invalid");
    first = new Map(record.entries);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  let dirty = false;
  for (const [id, stamp] of stamps) {
    const group = hashApiKeyForCache(id);
    if (!first.has(group)) {
      if (first.size >= 16384) throw Error("duplicate_history_full");
      first.set(group, stamp);
      dirty = true;
    } else if (first.get(group) !== null && first.get(group) !== stamp) {
      first.set(group, null);
      dirty = true;
    }
  }
  if (dirty) {
    const entries = [...first];
    await writeDuplicateHistory(file, JSON.stringify({ entries, checksum: checksum(entries) }));
  }
  legacyDuplicateViews.delete(key);
  if (legacyDuplicateViews.size >= 32) legacyDuplicateViews.delete(legacyDuplicateViews.keys().next().value);
  legacyDuplicateViews.set(key, { stamps, first, expires: Math.min(expires, now + 30 * 60 * 1000) });
}

app.get("/api/family/photos/duplicates", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  res.set("Vary", "Cookie");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const row = getUserImmichKeyRow(user);
  if (!row) return res.json({ groups: [], totalGroups: 0, totalSavingsBytes: 0, ready: false });
  const snap = captureImmichBindingSnapshot(user, row);
  const expectedOwner = snap?.immichUserId;
  if (!expectedOwner) return res.status(403).json({ error: "asset_not_owned", message: "无法确认云相册身份" });
  try {
    const raw = await legacyDuplicateList(row.api_key, snap);
    if (!verifyImmichBindingSnapshot(user, snap).ok) return res.status(409).json({ error: "immich_binding_changed", message: "请刷新后重试" });
    const list = Array.isArray(raw) ? raw : [];
    if (duplicateReview.hasCrossGroupAmbiguity(list, expectedOwner)) throw Error("ambiguous_membership");
    const groups = [];
    const session = legacyDuplicateSession(req, snap);
    const stamps = new Map();
    let totalSavingsBytes = 0, failedGroups = 0;

    for (const g of list) {
      if (!g || !UUID_RE.test(String(g.duplicateId || "")) || !Array.isArray(g.assets)) continue;
      if (g.assets.some(a => duplicateReview.unknown(a, expectedOwner))) { failedGroups++; continue; }
      const assets = g.assets
        .filter((a) => a && duplicateReview.active(a) && a.ownerId === expectedOwner)
        .map((a) => {
          const norm = normalizeImmichAlbumAsset(a, "", expectedOwner);
          if (!norm) return null;
          const exif = (a.exifInfo && typeof a.exifInfo === "object") ? a.exifInfo : {};
          const fileSize = Math.max(0, Number(exif.fileSizeInByte || 0));
          const width = Math.max(0, Number(exif.exifImageWidth || norm.width || 0));
          const height = Math.max(0, Number(exif.exifImageHeight || norm.height || 0));
          return Object.assign(norm, {
            fileSize,
            width,
            height,
            pixels: width * height,
          });
        })
        .filter(Boolean);
      if (assets.length < 2) continue;

      // Recommend keeping highest resolution, tie-break by largest file size, then favorite
      const sorted = assets.slice().sort((a, b) => {
        if (b.pixels !== a.pixels) return b.pixels - a.pixels;
        if (b.fileSize !== a.fileSize) return b.fileSize - a.fileSize;
        if (b.isFavorite !== a.isFavorite) return b.isFavorite ? 1 : -1;
        return 0;
      });
      const recommendedKeepId = sorted[0].id;
      const groupSavings = sorted.slice(1).reduce((sum, x) => sum + (x.fileSize || 0), 0);
      if (stamps.has(g.duplicateId)) throw Error("ambiguous_duplicate_group");
      const version = legacyDuplicateStamp(session, snap, g.duplicateId, g.assets);
      if (!version) { failedGroups++; continue; }
      totalSavingsBytes += groupSavings;
      stamps.set(g.duplicateId, version);

      groups.push({
        duplicateId: String(g.duplicateId),
        version,
        recommendedKeepId,
        potentialSavingsBytes: groupSavings,
        assets: sorted,
      });
    }

    const expires = jwt.decode(req.cookies.access_token)?.exp * 1000;
    // 同一进程内串行合并，先持久化再交给页面，避免并行刷新丢失歧义。
    const saved = historyQueue.then(() => rememberLegacyDuplicates(session, expires, stamps));
    historyQueue = saved.catch(() => {});
    await saved;
    if (!verifyImmichBindingSnapshot(user, snap).ok) return res.status(409).json({ error: "immich_binding_changed", message: "请刷新后重试" });
    return res.json({
      ...(failedGroups ? { partial: true, failedGroups, message: "部分照片状态无法核验，已暂缓处理" } : {}),
      groups,
      totalGroups: groups.length,
      totalSavingsBytes,
      ready: true,
    });
  } catch (err) {
    return res.status(502).json({ statusCode: 502, error: "immich_duplicates_failed", message: "读取重复照片失败，请稍后重试" });
  }
}));

app.post("/api/family/photos/duplicates/:duplicateId/resolve", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  res.set("Vary", "Cookie");
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  const row = getUserImmichKeyRow(user);
  if (!row || !row.api_key) return res.status(400).json({ statusCode: 400, error: "immich_not_linked", message: "当前账号尚未绑定云相册" });
  const duplicateId = String(req.params.duplicateId || "").trim();
  if (!UUID_RE.test(duplicateId)) return res.status(400).json({ statusCode: 400, error: "invalid_duplicate_id", message: "无效的重复组 ID" });

  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  const action = String(body.action || "").trim();
  if (action !== "keep_all" && action !== "keep_selected" && action !== "trash_all") {
    return res.status(400).json({ statusCode: 400, error: "invalid_action", message: "无效的处理方式" });
  }

  let trashedCount = 0;
  let trashedIds = [];
  let tombstoneStatus;
  let releaseWrite;
  try {
    let alreadyTrashedCount = 0;
    let shouldClearGroupMarker = true;
    const snap = captureImmichBindingSnapshot(user, row);
    const expectedOwner = snap?.immichUserId;
    if (!expectedOwner) return res.status(403).json({ error: "asset_not_owned", message: "无法确认云相册身份" });
    releaseWrite = duplicateReview.acquireWrite(expectedOwner);
    if (!releaseWrite) return res.status(409).json({ error: "review_changed", message: "正在处理，请刷新后重试" });
    const bindingChanged = () => !verifyImmichBindingSnapshot(user, snap).ok;
    const session = legacyDuplicateSession(req, snap);
    const shown = legacyDuplicateViews.get(session)?.stamps.get(duplicateId);
    const stamp = assets => legacyDuplicateStamp(session, snap, duplicateId, assets);
    const validView = () => {
      const view = legacyDuplicateViews.get(session);
      const submitted = body.version === undefined ? view?.first.get(hashApiKeyForCache(duplicateId)) : body.version;
      return shown && submitted === shown && view?.expires > Date.now() && view.stamps.get(duplicateId) === shown;
    };
    const matchesView = groups => {
      const matches = groups.filter(g => g?.duplicateId === duplicateId);
      return validView() && !duplicateReview.hasCrossGroupAmbiguity(groups, expectedOwner) &&
        matches.length === 1 && Array.isArray(matches[0].assets) && stamp(matches[0].assets) === shown;
    };
    const changed = () => res.status(409).json({ statusCode: 409, error: "review_changed",
      ...(trashedCount ? { partial: true, trashedCount, trashedIds, message: "已移入回收站，但分组已变化，请刷新核对" }
        : { message: "分组已变化，请刷新后重试" }) });
    const listCurrent = final => legacyDuplicateList(row.api_key, snap, duplicateId, final);
    const listForMarker = final => listCurrent(final)
      .catch(err => { if (err.code === "IMMICH_NOT_FOUND") return []; throw err; });
    let beforeTrash;
    if (action === "keep_all") {
      const groups = await listForMarker();
      const current = groups.find(g => g?.duplicateId === duplicateId);
      if (!current) shouldClearGroupMarker = false;
      else if (!current.assets?.length || current.assets.some(a => a?.ownerId !== expectedOwner)) {
        return res.status(403).json({ error: "asset_not_owned", message: "仅可处理本人照片" });
      } else if (!matchesView(groups)) return changed();
    } else {

      const keepSet = new Set();
      if (action === "keep_selected" && body.keepIds !== undefined) {
        if (!Array.isArray(body.keepIds)) {
          return res.status(400).json({ statusCode: 400, error: "invalid_asset_id", message: "无效的保留照片列表" });
        }
        for (const rawId of body.keepIds) {
          const id = String(rawId || "").trim();
          if (!UUID_RE.test(id)) {
            return res.status(400).json({ statusCode: 400, error: "invalid_asset_id", message: "包含无效的照片 ID" });
          }
          keepSet.add(id);
        }
      }

      const hasExplicitTrashIds = body.trashIds !== undefined && body.trashIds !== null;
      let candidateTrashIds = [];
      if (hasExplicitTrashIds) {
        if (!Array.isArray(body.trashIds)) {
          return res.status(400).json({ statusCode: 400, error: "invalid_asset_id", message: "无效的待删照片列表" });
        }
        const seenTrash = new Set();
        for (const rawId of body.trashIds) {
          const id = String(rawId || "").trim();
          if (!UUID_RE.test(id)) {
            return res.status(400).json({ statusCode: 400, error: "invalid_asset_id", message: "包含无效的照片 ID" });
          }
          if (!keepSet.has(id) && !seenTrash.has(id)) {
            seenTrash.add(id);
            candidateTrashIds.push(id);
          }
        }
        if (candidateTrashIds.length === 0 && (!keepSet.size || body.trashIds.length)) {
          return res.status(400).json({ statusCode: 400, error: "empty_trash_ids", message: "待处理列表无效" });
        }
        if (candidateTrashIds.length > 100) {
          return res.status(400).json({ statusCode: 400, error: "too_many_ids", message: "单组最多一次移入回收站 100 张照片" });
        }
      } else if (body.trashIds === null || (action === "keep_selected" && !Array.isArray(body.keepIds))) {
        return res.status(400).json({ statusCode: 400, error: "empty_trash_ids", message: "请提供保留列表或待处理列表" });
      }

      // Verify duplicate group & strict asset ownership against upstream Immich before trashing
      const rawGroups = await listCurrent();
      const groupList = Array.isArray(rawGroups) ? rawGroups : [];
      if (duplicateReview.hasCrossGroupAmbiguity(groupList, expectedOwner)) return changed();
      const group = groupList.find(g => g?.duplicateId === duplicateId) || null;
      if (shown && !matchesView(groupList)) return changed();

      const toTrashIds = [];
      const inspectOutsideGroupAsset = async (assetId) => {
        try {
          const meta = await fetchImmichJson(`${IMMICH_INTERNAL_URL}/api/assets/${assetId}`, row.api_key, undefined, 10000);
          if (!meta || typeof meta !== "object") return { status: "upstream_error" };
          const actualOwner = typeof meta.ownerId === "string" ? meta.ownerId.trim() : "";
          if (!actualOwner || actualOwner !== expectedOwner) return { status: "forbidden" };
          if (meta.isTrashed === true || meta.deletedAt != null) return { status: "already_trashed" };
          return { status: "active_owned" };
        } catch (assetErr) {
          if (assetErr && assetErr.code === "IMMICH_NOT_FOUND") return { status: "already_deleted" };
          if (assetErr && assetErr.code === "IMMICH_AUTH") return { status: "forbidden" };
          throw assetErr;
        }
      };

      if (group && Array.isArray(group.assets)) {
        const ownedActiveIds = new Set();
        const ownedTrashedIds = new Set();
        const foreignIds = new Set();
        for (const a of group.assets) {
          if (!a || !a.id) continue;
          const aid = String(a.id).trim();
          if (!UUID_RE.test(aid)) continue;
          if (a.ownerId !== expectedOwner) {
            foreignIds.add(aid);
          } else if (a.isTrashed === true || a.deletedAt != null) {
            ownedTrashedIds.add(aid);
          } else if (duplicateReview.active(a)) {
            ownedActiveIds.add(aid);
          } else {
            shouldClearGroupMarker = false;
          }
        }
        if (ownedActiveIds.size === 0 && ownedTrashedIds.size === 0 && foreignIds.size > 0) {
          return res.status(403).json({ statusCode: 403, error: "asset_not_owned", message: "仅可清理本人云相册中的重复照片" });
        }

        if (foreignIds.size) shouldClearGroupMarker = false;
        if (!hasExplicitTrashIds && !shown) return changed();
        if ([...keepSet].some(id => !ownedActiveIds.has(id))) {
          return res.status(400).json({ error: "asset_not_in_group", message: "保留照片不属于当前组" });
        }
        if (!hasExplicitTrashIds) {
          if (ownedActiveIds.size - keepSet.size > 100) {
            return res.status(400).json({
              statusCode: 400,
              error: "too_many_ids",
              max: 100,
              message: `单组最多一次移入回收站 100 张照片（当前 ${ownedActiveIds.size} 张）`,
            });
          }
          candidateTrashIds = [...ownedActiveIds].filter(id => !keepSet.has(id));
          if (candidateTrashIds.length === 0) {
            alreadyTrashedCount = ownedTrashedIds.size;
          }
        }

        if (action === "keep_selected" && !candidateTrashIds.length) {
          if (!keepSet.size || keepSet.size !== ownedActiveIds.size) {
            return res.status(400).json({ error: "empty_trash_ids", message: "待处理列表无效" });
          }
          shouldClearGroupMarker = false;
        }
        for (const id of candidateTrashIds) {
          if (ownedActiveIds.has(id)) {
            toTrashIds.push(id);
          } else if (ownedTrashedIds.has(id)) {
            alreadyTrashedCount++;
          } else if (foreignIds.has(id)) {
            return res.status(403).json({ statusCode: 403, error: "asset_not_owned", message: "包含无权删除的他人照片" });
          } else {
            const inspected = await inspectOutsideGroupAsset(id);
            if (inspected.status === "forbidden") {
              return res.status(403).json({ statusCode: 403, error: "asset_not_owned", message: "包含无权删除的他人照片" });
            }
            if (inspected.status === "already_trashed" || inspected.status === "already_deleted") {
              alreadyTrashedCount++;
            } else if (inspected.status === "active_owned") {
              return res.status(400).json({ statusCode: 400, error: "asset_not_in_group", message: "照片不属于当前重复组，请刷新后重试" });
            } else {
              return res.status(502).json({ statusCode: 502, error: "immich_upstream_error", message: "校验照片归属失败" });
            }
          }
        }

        const toTrashSet = new Set(toTrashIds);
        const remainingActiveIds = [...ownedActiveIds].filter((id) => !toTrashSet.has(id));
        if (action === "trash_all") {
          // Only clear the duplicate group marker once zero active owned photos remain in the group
          if (remainingActiveIds.length > 0) {
            shouldClearGroupMarker = false;
          }
        } else if (remainingActiveIds.length >= 2) {
          // For keep_selected, only clear marker if all remaining active photos were explicitly kept
          const allRemainingKept = remainingActiveIds.every((id) => keepSet.has(id));
          if (!allRemainingKept) {
            shouldClearGroupMarker = false;
          }
        }
      } else {
        shouldClearGroupMarker = false;
        if (!candidateTrashIds.length || keepSet.size) return res.status(404).json({ error: "duplicate_group_not_found", message: "该组已失效" });
        for (const id of candidateTrashIds) {
          const inspected = await inspectOutsideGroupAsset(id);
          if (inspected.status === "forbidden") {
            return res.status(403).json({ statusCode: 403, error: "asset_not_owned", message: "包含无权删除的他人照片" });
          }
          if (inspected.status === "already_trashed" || inspected.status === "already_deleted") {
            alreadyTrashedCount++;
          } else if (inspected.status === "active_owned") {
            return res.status(404).json({ statusCode: 404, error: "duplicate_group_not_found", message: "该重复组已失效或已处理，请刷新列表" });
          } else {
            return res.status(502).json({ statusCode: 502, error: "immich_upstream_error", message: "校验照片归属失败" });
          }
        }
      }

      if (toTrashIds.length > 0) {
        if (!shown) return changed();
        // 逐项校验期间上游仍可能发生变化，真正回收前再核对一次。
        const latest = await listCurrent(true);
        if (!matchesView(latest) || res.destroyed || getAuthUser(req)?.id !== user.id) return changed();
        if (bindingChanged()) return res.status(409).json({ error: "immich_binding_changed", message: "请刷新后重试" });
        // 核对通过后读取待删成员指纹；读取期间账号或绑定变化同样拒绝写入。
        const tombstones = await prepareDeleteTombstones(user, row, toTrashIds);
        if (res.destroyed || getAuthUser(req)?.id !== user.id) return changed();
        if (bindingChanged()) return res.status(409).json({ error: "immich_binding_changed", message: "请刷新后重试" });
        beforeTrash = group.assets;
        // 旧客户端也要核对逐项回执，部分成功时保留分组标记并使旧缓存失效。
        let confirmed = false;
        try {
          trashedIds = await duplicateReview.trash(
            (route, options) => fetchImmichNoRedirect(IMMICH_INTERNAL_URL + route, row.api_key, options), toTrashIds
          );
          trashedCount = trashedIds.length;
          confirmed = true;
        } catch (err) {
          // 只有逐项回执明确成功的成员写入删除指纹；未确认成员绝不进入黑名单，并轮转 mediaRev 让各端重新核对。
          const receipted = Array.isArray(err.payload?.trashedIds) ? err.payload.trashedIds : [];
          tombstoneStatus = tombstones.commit(receipted);
          if (bindingChanged()) return res.status(409).json({ error: "immich_binding_changed", message: "请刷新后重试", tombstones: tombstoneStatus });
          return res.status(502).json({ ...err.payload, error: "immich_dup_trash_failed", tombstones: tombstoneStatus });
        } finally {
          if (confirmed) tombstoneStatus = tombstones.commit(trashedIds);
          invalidateUserPhotosReadCache(user.id, {
            allUsersAlbums: true, mediaChanged: !confirmed, assetsRemoved: true, immichUserId: row.immich_user_id, assetIds: toTrashIds,
          });
        }
      }
    }

    if (bindingChanged()) return res.status(409).json({ error: "immich_binding_changed", message: "请刷新后重试" });
    // 删标记是独立写入。只允许本次已确认回收的成员消失或进入回收站。
    if (shouldClearGroupMarker) {
      const latest = await listForMarker(true);
      const matches = latest.filter(g => g?.duplicateId === duplicateId);
      if (!matches.length) shouldClearGroupMarker = false;
      else {
        const assets = matches[0].assets;
        if (!validView() || duplicateReview.hasCrossGroupAmbiguity(latest, expectedOwner) || matches.length !== 1 || !Array.isArray(assets) || assets.some(a => a?.ownerId !== expectedOwner)) return changed();
        if (stamp(assets) !== shown) {
          const moved = new Set(trashedIds);
          const retained = a => !moved.has(a.id);
          if (!beforeTrash || assets.some(a => !retained(a) && a.isTrashed !== true && a.deletedAt == null) ||
              stamp(assets.filter(retained)) !== stamp(beforeTrash.filter(retained))) return changed();
        }
        if (res.destroyed || getAuthUser(req)?.id !== user.id || bindingChanged()) return changed();
      }
    }
    if (shouldClearGroupMarker) {
      const clearRes = await fetchImmichNoRedirect(`${IMMICH_INTERNAL_URL}/api/duplicates/${duplicateId}`, row.api_key, {
        method: "DELETE",
        timeoutMs: 15000,
      }).catch(() => null);
      if (!clearRes || clearRes.status === 207 || (!clearRes.ok && clearRes.status !== 404)) {
        return res.status(502).json({ statusCode: 502, error: "immich_dup_clear_failed", partial: trashedCount > 0,
          trashedIds, trashedCount, message: trashedCount ? "已移入回收站，但分组标记未更新，请刷新" : "标记保留失败" });
      }
    }

    if (trashedCount === 0) {
      invalidateUserPhotosReadCache(user.id, { allUsersAlbums: true });
    }
    return res.json({
      ok: true,
      action,
      trashedCount,
      trashedIds,
      alreadyTrashedCount,
      mediaRev: getUserMediaRev(user),
      ...(tombstoneStatus ? { tombstones: tombstoneStatus } : {}),
    });
  } catch (err) {
    if (!trashedCount && err.payload?.error === "review_changed") return res.status(409).json(err.payload);
    if (trashedCount) return res.status(502).json({ statusCode: 502, error: "immich_dup_clear_failed", partial: true,
      trashedIds, trashedCount, message: "已移入回收站，但未能复核分组，请刷新核对", ...(tombstoneStatus ? { tombstones: tombstoneStatus } : {}) });
    return res.status(502).json({ statusCode: 502, error: "immich_unreachable", message: "处理重复照片失败，请刷新核对" });
  } finally {
    releaseWrite?.();
  }
}));

// === Admin Duplicate Detection Threshold Setting (Immich machineLearning.duplicateDetection.maxDistance) ===
const DUP_THRESHOLD_MIN = 0.005;
const DUP_THRESHOLD_MAX = 0.1;
const DUP_THRESHOLD_PRESETS = Object.freeze([0.01, 0.03, 0.05]);
const DUP_RESCAN_COOLDOWN_MS = (() => {
  const raw = process.env.DUP_RESCAN_COOLDOWN_MS;
  if (raw === undefined || raw === "") return 90 * 1000;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return 90 * 1000;
  return Math.floor(parsed);
})();
let duplicateThresholdLastRescanAt = 0;
let duplicateThresholdPendingRescan = false;
let duplicateThresholdUpdateInFlight = false;

function getDuplicateRescanCooldownRemainingSec(nowMs = Date.now()) {
  if (!duplicateThresholdLastRescanAt || DUP_RESCAN_COOLDOWN_MS <= 0) return 0;
  const remainingMs = duplicateThresholdLastRescanAt + DUP_RESCAN_COOLDOWN_MS - nowMs;
  return remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0;
}

function parseImmichDuplicateQueueStatus(jobsData) {
  const dup =
    jobsData && typeof jobsData === "object" && !Array.isArray(jobsData)
      ? jobsData.duplicateDetection
      : null;
  if (!dup || typeof dup !== "object" || Array.isArray(dup)) {
    return { known: false, scanning: false };
  }
  const counts = dup.jobCounts && typeof dup.jobCounts === "object" && !Array.isArray(dup.jobCounts)
    ? dup.jobCounts
    : null;
  const status = dup.queueStatus && typeof dup.queueStatus === "object" && !Array.isArray(dup.queueStatus)
    ? dup.queueStatus
    : null;
  if (!counts || !status) {
    return { known: false, scanning: false };
  }
  const isNonNegInt = (v) => typeof v === "number" && Number.isInteger(v) && v >= 0;
  if (
    !isNonNegInt(counts.active) ||
    !isNonNegInt(counts.waiting) ||
    (counts.delayed !== undefined && !isNonNegInt(counts.delayed)) ||
    typeof status.isActive !== "boolean"
  ) {
    return { known: false, scanning: false };
  }
  const delayed = counts.delayed || 0;
  return {
    known: true,
    scanning: counts.active > 0 || counts.waiting > 0 || delayed > 0 || status.isActive === true,
  };
}

function isImmichDuplicateQueueScanning(jobsData) {
  return parseImmichDuplicateQueueStatus(jobsData).scanning;
}

function parseDuplicateThresholdInput(raw) {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return {
      ok: false,
      message: `灵敏度阈值必须是 ${DUP_THRESHOLD_MIN} 到 ${DUP_THRESHOLD_MAX.toFixed(2)} 之间的有限数字`,
    };
  }
  if (raw < DUP_THRESHOLD_MIN || raw > DUP_THRESHOLD_MAX) {
    return {
      ok: false,
      message: `灵敏度阈值必须在 ${DUP_THRESHOLD_MIN} 到 ${DUP_THRESHOLD_MAX.toFixed(2)} 之间`,
    };
  }
  const normalized = Math.round(raw * 10000) / 10000;
  if (normalized < DUP_THRESHOLD_MIN || normalized > DUP_THRESHOLD_MAX) {
    return {
      ok: false,
      message: `灵敏度阈值必须在 ${DUP_THRESHOLD_MIN} 到 ${DUP_THRESHOLD_MAX.toFixed(2)} 之间`,
    };
  }
  return { ok: true, value: normalized };
}

function buildDuplicateThresholdPayload(systemConfig, extras = {}) {
  const ml =
    systemConfig && typeof systemConfig === "object" && !Array.isArray(systemConfig) && systemConfig.machineLearning && typeof systemConfig.machineLearning === "object"
      ? systemConfig.machineLearning
      : {};
  const dup =
    ml.duplicateDetection && typeof ml.duplicateDetection === "object" && !Array.isArray(ml.duplicateDetection)
      ? ml.duplicateDetection
      : {};
  const maxDistance =
    typeof dup.maxDistance === "number" && Number.isFinite(dup.maxDistance)
      ? Math.round(dup.maxDistance * 10000) / 10000
      : null;
  const enabled = Boolean(ml.enabled !== false && dup.enabled !== false);
  const payload = {
    enabled,
    maxDistance,
    min: DUP_THRESHOLD_MIN,
    max: DUP_THRESHOLD_MAX,
    presets: [...DUP_THRESHOLD_PRESETS],
    scanning: Boolean(extras.scanning),
    cooldownRemainingSec: Math.max(0, Math.floor(Number(extras.cooldownRemainingSec || 0))),
  };
  if (typeof extras.changed === "boolean") payload.changed = extras.changed;
  if (typeof extras.rescanTriggered === "boolean") payload.rescanTriggered = extras.rescanTriggered;
  if (typeof extras.rescanSkippedReason === "string" && extras.rescanSkippedReason) {
    payload.rescanSkippedReason = extras.rescanSkippedReason;
  }
  if (typeof extras.message === "string" && extras.message) {
    payload.message = extras.message;
  }
  return payload;
}

function mapImmichSystemConfigError(err, actionLabel) {
  if (err && err.code === "IMMICH_AUTH") {
    return {
      status: 403,
      body: {
        statusCode: 403,
        error: "immich_admin_required",
        message: "当前绑定的 Immich 密钥缺少管理员系统配置权限（systemConfig.read/update）",
      },
    };
  }
  if (err && err.code === "IMMICH_REDIRECT") {
    return {
      status: 502,
      body: { statusCode: 502, error: "immich_redirect_blocked", message: "云相册响应异常" },
    };
  }
  if (err && (err.code === "IMMICH_TIMEOUT" || err.name === "TimeoutError")) {
    return {
      status: 504,
      body: { statusCode: 504, error: "immich_timeout", message: `${actionLabel}超时，请稍后重试` },
    };
  }
  return {
    status: 502,
    body: { statusCode: 502, error: "immich_system_config_failed", message: `${actionLabel}失败，请稍后重试` },
  };
}

app.get("/api/family/photos/settings/duplicate-threshold", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  res.set("Vary", "Cookie");
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  }
  if (user.isAdmin !== true) {
    return res.status(403).json({ statusCode: 403, error: "admin_required", message: "仅家庭管理员可查看或配置相似照片灵敏度" });
  }
  const row = getUserImmichKeyRow(user);
  if (!row || !row.api_key) {
    return res.status(400).json({ statusCode: 400, error: "immich_not_linked", message: "当前管理员账号尚未绑定云相册" });
  }
  try {
    const [systemConfig, jobsData] = await Promise.all([
      fetchImmichJson(`${IMMICH_INTERNAL_URL}/api/system-config`, row.api_key, undefined, 10000),
      fetchImmichJson(`${IMMICH_INTERNAL_URL}/api/jobs`, row.api_key, undefined, 6000).catch(() => null),
    ]);
    if (!systemConfig || typeof systemConfig !== "object" || Array.isArray(systemConfig)) {
      return res.status(502).json({
        statusCode: 502,
        error: "immich_system_config_invalid",
        message: "读取云相册系统配置失败",
      });
    }
    return res.json(
      buildDuplicateThresholdPayload(systemConfig, {
        scanning: isImmichDuplicateQueueScanning(jobsData),
        cooldownRemainingSec: getDuplicateRescanCooldownRemainingSec(),
      })
    );
  } catch (err) {
    const mapped = mapImmichSystemConfigError(err, "读取相似照片灵敏度");
    return res.status(mapped.status).json(mapped.body);
  }
}));

app.put("/api/family/photos/settings/duplicate-threshold", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  res.set("Vary", "Cookie");
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  }
  if (user.isAdmin !== true) {
    return res.status(403).json({ statusCode: 403, error: "admin_required", message: "仅家庭管理员可配置相似照片灵敏度" });
  }
  const rawMaxDistance =
    req.body && typeof req.body === "object" && !Array.isArray(req.body) && Object.prototype.hasOwnProperty.call(req.body, "maxDistance")
      ? req.body.maxDistance
      : undefined;
  const parsed = parseDuplicateThresholdInput(rawMaxDistance);
  if (!parsed.ok) {
    return res.status(400).json({ statusCode: 400, error: "invalid_max_distance", message: parsed.message });
  }
  const nextMaxDistance = parsed.value;

  const row = getUserImmichKeyRow(user);
  if (!row || !row.api_key) {
    return res.status(400).json({ statusCode: 400, error: "immich_not_linked", message: "当前管理员账号尚未绑定云相册" });
  }
  if (duplicateThresholdUpdateInFlight) {
    return res.status(409).json({
      statusCode: 409,
      error: "update_in_progress",
      message: "正在保存灵敏度配置，请稍后再试",
    });
  }

  duplicateThresholdUpdateInFlight = true;
  try {
    const currentConfig = await fetchImmichJson(
      `${IMMICH_INTERNAL_URL}/api/system-config`,
      row.api_key,
      undefined,
      10000
    );
    if (
      !currentConfig ||
      typeof currentConfig !== "object" ||
      Array.isArray(currentConfig) ||
      !currentConfig.machineLearning ||
      typeof currentConfig.machineLearning !== "object" ||
      Array.isArray(currentConfig.machineLearning) ||
      !currentConfig.machineLearning.duplicateDetection ||
      typeof currentConfig.machineLearning.duplicateDetection !== "object" ||
      Array.isArray(currentConfig.machineLearning.duplicateDetection)
    ) {
      return res.status(502).json({
        statusCode: 502,
        error: "immich_system_config_invalid",
        message: "云相册系统配置结构异常，已取消写入以保护现有配置",
      });
    }

    const prevMaxDistance = currentConfig.machineLearning.duplicateDetection.maxDistance;
    const changed =
      typeof prevMaxDistance !== "number" ||
      !Number.isFinite(prevMaxDistance) ||
      Math.abs(prevMaxDistance - nextMaxDistance) > 1e-9;

    let effectiveConfig = currentConfig;
    if (changed) {
      const nextConfig = structuredClone(currentConfig);
      nextConfig.machineLearning.duplicateDetection.maxDistance = nextMaxDistance;
      // Record pending rescan BEFORE the upstream PUT so an uncertain timeout/disconnect
      // after Immich commits never silently loses the required rescan on retry.
      const prevPendingRescan = duplicateThresholdPendingRescan;
      duplicateThresholdPendingRescan = true;

      const putRes = await fetchImmichNoRedirect(`${IMMICH_INTERNAL_URL}/api/system-config`, row.api_key, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(nextConfig),
        timeoutMs: 15000,
      });
      if (putRes.status === 401 || putRes.status === 403) {
        duplicateThresholdPendingRescan = prevPendingRescan;
        try { await putRes.body?.cancel(); } catch {}
        return res.status(403).json({
          statusCode: 403,
          error: "immich_admin_required",
          message: "当前绑定的 Immich 密钥缺少管理员系统配置权限（systemConfig.update）",
        });
      }
      if (putRes.status >= 400 && putRes.status < 500) {
        duplicateThresholdPendingRescan = prevPendingRescan;
        try { await putRes.body?.cancel(); } catch {}
        return res.status(502).json({
          statusCode: 502,
          error: "immich_system_config_update_failed",
          message: `保存云相册系统配置失败（HTTP ${putRes.status}）`,
        });
      }
      if (!putRes.ok && putRes.status !== 204) {
        try { await putRes.body?.cancel(); } catch {}
        return res.status(502).json({
          statusCode: 502,
          error: "immich_system_config_update_failed",
          message: `保存云相册系统配置失败（HTTP ${putRes.status}）`,
        });
      }
      // Cancel upstream full-config response stream without buffering sensitive fields;
      // nextConfig already carries the exact committed enabled & maxDistance values.
      try { await putRes.body?.cancel(); } catch {}
      effectiveConfig = nextConfig;
    }

    const jobsData = await fetchImmichJson(`${IMMICH_INTERNAL_URL}/api/jobs`, row.api_key, undefined, 6000).catch(() => null);
    const queueStatus = parseImmichDuplicateQueueStatus(jobsData);
    let scanning = queueStatus.scanning;
    let cooldownRemainingSec = getDuplicateRescanCooldownRemainingSec();
    const dupEnabled = Boolean(
      effectiveConfig.machineLearning.enabled !== false &&
      effectiveConfig.machineLearning.duplicateDetection.enabled !== false
    );
    const shouldAttemptRescan = changed || duplicateThresholdPendingRescan;

    let rescanTriggered = false;
    let rescanSkippedReason = "";
    let message = "";

    if (!shouldAttemptRescan) {
      rescanSkippedReason = "unchanged";
      message = "灵敏度未变化，无需重算";
    } else if (!dupEnabled) {
      duplicateThresholdPendingRescan = false;
      rescanSkippedReason = "disabled";
      message = changed ? "阈值已保存，但 Immich 相似照片检测未启用" : "Immich 相似照片检测未启用";
    } else if (!queueStatus.known) {
      duplicateThresholdPendingRescan = true;
      rescanSkippedReason = "queue_status_unknown";
      message = changed
        ? "阈值已保存，暂时无法确认后台队列状态，为保护服务器未自动触发重算"
        : "暂时无法确认后台队列状态，请稍后再试";
    } else if (scanning) {
      duplicateThresholdPendingRescan = true;
      rescanSkippedReason = "already_scanning";
      message = changed
        ? "阈值已保存，后台正在扫描相似照片，未重复触发队列"
        : "后台正在扫描相似照片，请稍候完成后再试";
    } else if (cooldownRemainingSec > 0) {
      duplicateThresholdPendingRescan = true;
      rescanSkippedReason = "cooldown";
      message = changed
        ? `阈值已保存，冷却保护中，${cooldownRemainingSec} 秒后可再次触发后台重算`
        : `冷却保护中，请 ${cooldownRemainingSec} 秒后再试`;
    } else {
      // Reserve cooldown BEFORE dispatching so an accepted-but-unacknowledged rescan
      // (timeout / 5xx) cannot be immediately double-triggered on retry.
      const prevLastRescanAt = duplicateThresholdLastRescanAt;
      duplicateThresholdLastRescanAt = Date.now();
      const jobRes = await fetchImmichNoRedirect(
        `${IMMICH_INTERNAL_URL}/api/jobs/duplicateDetection`,
        row.api_key,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ command: "start", force: true }),
          timeoutMs: 12000,
        }
      ).catch(() => null);
      if (jobRes && (jobRes.ok || jobRes.status === 204)) {
        try { await jobRes.body?.cancel(); } catch {}
        duplicateThresholdPendingRescan = false;
        rescanTriggered = true;
        scanning = true;
        cooldownRemainingSec = getDuplicateRescanCooldownRemainingSec();
        message = changed ? "灵敏度已保存，已触发后台全量重算" : "已触发后台全量重算";
      } else {
        if (jobRes && jobRes.status >= 400 && jobRes.status < 500) {
          // Definitive 4xx rejection: Immich did not enqueue a job, so release cooldown reservation
          duplicateThresholdLastRescanAt = prevLastRescanAt;
        }
        if (jobRes) {
          try { await jobRes.body?.cancel(); } catch {}
        }
        duplicateThresholdPendingRescan = true;
        cooldownRemainingSec = getDuplicateRescanCooldownRemainingSec();
        rescanSkippedReason = "job_trigger_failed";
        message = changed
          ? "阈值已保存，但自动触发后台重算失败，请稍后在 Immich 后台手动重算"
          : "自动触发后台重算失败，请稍后再试";
      }
    }

    return res.json(
      buildDuplicateThresholdPayload(effectiveConfig, {
        scanning,
        cooldownRemainingSec,
        changed,
        rescanTriggered,
        rescanSkippedReason,
        message,
      })
    );
  } catch (err) {
    const mapped = mapImmichSystemConfigError(err, "保存相似照片灵敏度");
    return res.status(mapped.status).json(mapped.body);
  } finally {
    duplicateThresholdUpdateInFlight = false;
  }
}));

const PHOTO_REC_AUTO_ADD_SWEEP_MS = Math.max(
  25,
  parseInt(process.env.PHOTO_REC_AUTO_ADD_SWEEP_MS || String(10 * 60 * 1000), 10) || 10 * 60 * 1000
);
let autoAddSweepRunning = false;

async function runAutoAddRulesSweep() {
  if (!hubDb || autoAddSweepRunning) return;
  autoAddSweepRunning = true;
  try {
    const userRows = hubDb
      .prepare("SELECT DISTINCT user_id FROM photo_album_smart_rules WHERE auto_add = 1 AND match_mode NOT IN ('off', 'pets', 'people')")
      .all();
    for (const u of userRows) {
      const keyRow = hubDb
        .prepare("SELECT * FROM immich_backup_keys WHERE pingvin_user_id = ? LIMIT 1")
        .get(String(u.user_id));
      if (!keyRow || !keyRow.api_key) continue;
      const res = await getOrComputePhotoRecommendations(u.user_id, keyRow, { onlyAutoAdd: true, forceRefresh: true }).catch(() => null);
      if (res && res.autoAdded && res.autoAdded.length > 0) {
        console.log("[photo-smart-auto-add]", u.user_id, JSON.stringify(res.autoAdded));
      }
    }
  } catch (err) {
    console.warn("[photo-smart-auto-add] sweep error:", err.message);
  } finally {
    autoAddSweepRunning = false;
  }
}

let autoAddTimer = null;
if (IMMICH_ENABLED && process.env.NODE_ENV !== "test" && process.env.DISABLE_BG_SWEEPER !== "1") {
  autoAddTimer = setInterval(runAutoAddRulesSweep, PHOTO_REC_AUTO_ADD_SWEEP_MS);
  if (typeof autoAddTimer.unref === "function") autoAddTimer.unref();
}

app.post(
  "/api/family/photos/upload",
  express.raw({ type: () => true, limit: "500mb" }),
  async (req, res) => {
    res.set("Cache-Control", "no-store");
    const user = getAuthUser(req);
    if (!user) {
      return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
    }
    const row = getUserImmichKeyRow(user);
    if (!row) {
      return res.status(400).json({ statusCode: 400, error: "immich_not_linked", message: "当前账号尚未绑定云相册" });
    }
    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (buf.length === 0) {
      return res.status(400).json({ statusCode: 400, error: "empty_file", message: "文件内容为空" });
    }

    const filename = String(req.query.filename || "photo.jpg").trim() || "photo.jpg";
    const nowIso = new Date().toISOString();
    const fileCreatedAt = String(req.query.fileCreatedAt || nowIso);
    const fileModifiedAt = String(req.query.fileModifiedAt || fileCreatedAt);
    const isFavorite = String(req.query.isFavorite || "false") === "true";
    const visibility = String(req.query.visibility || "timeline") === "archive" ? "archive" : "timeline";
    const albumId = String(req.query.albumId || "").trim();
    const mime = String(req.headers["content-type"] || "application/octet-stream").split(";")[0].trim();

    try {
      const form = new FormData();
      form.append("fileCreatedAt", fileCreatedAt);
      form.append("fileModifiedAt", fileModifiedAt);
      form.append("filename", filename);
      if (isFavorite) form.append("isFavorite", "true");
      if (visibility === "archive") form.append("visibility", "archive");
      form.append("assetData", new Blob([buf], { type: mime }), filename);

      const upRes = await fetchImmichNoRedirect(`${IMMICH_INTERNAL_URL}/api/assets`, row.api_key, {
        method: "POST",
        body: form,
        timeoutMs: 300000,
      });
      const upData = await upRes.json().catch(() => ({}));
      if (!upRes.ok) {
        return res.status(upRes.status).json({
          statusCode: upRes.status,
          error: "immich_upload_failed",
          message: upData.message || `上传云相册失败 (${upRes.status})`,
        });
      }

      const assetId = upData.id;
      const status = upData.status || (upRes.status === 200 ? "duplicate" : "created");
      let albumAdded = false;

      if (albumId && assetId) {
        try {
          const albRes = await fetchImmichNoRedirect(
            `${IMMICH_INTERNAL_URL}/api/albums/${encodeURIComponent(albumId)}/assets`,
            row.api_key,
            {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ ids: [assetId] }),
              timeoutMs: 15000,
            }
          );
          albumAdded = albRes.ok;
        } catch (albErr) {
          if (albErr && albErr.code === "IMMICH_REDIRECT") {
            return res.status(502).json({ statusCode: 502, error: "immich_redirect_blocked", message: "云相册响应异常" });
          }
          albumAdded = false;
        }
      }

      invalidateUserPhotosReadCache(user.id, { allUsersAlbums: Boolean(albumId) });
      return res.status(upRes.status === 200 ? 200 : 201).json({
        id: assetId,
        status,
        albumAdded,
      });
    } catch (err) {
      if (err && err.code === "IMMICH_REDIRECT") {
        return res.status(502).json({ statusCode: 502, error: "immich_redirect_blocked", message: "云相册响应异常" });
      }
      return res.status(502).json({ statusCode: 502, error: "immich_unreachable", message: `上传云相册失败：${err.message}` });
    }
  }
);

app.get("/api/family/mine", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  res.set("Vary", "Cookie");
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
  }
  const bypass = parseRefreshBypassQuery(req, res);
  if (bypass === null) return;
  const out = await hubReadCache.execute({
    scope: "mine",
    userId: user.id,
    resolveAttempt: () => {
      const now = Date.now();
      const st = computeAuthoritativeStoreState(now);
      return { rev: st.rev, subKey: `mine:rev=${st.rev}`, state: { now, nextExpiryAt: st.nextExpiryAt } };
    },
    bypassCache: bypass,
    req,
    res,
    producer: async (_signal, startRev, attemptState) => {
      const shareItems = await hydrateDocxCardPreviews(loadSharesBundle("WHERE s.creatorId = ?", [user.id], user));
      const artifactItems = loadArtifactsBundle(user).filter((item) => item.isOwner);
      const items = [...shareItems, ...artifactItems].sort(
        (a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt)
      );
      const nextExpiryAt = (attemptState && attemptState.nextExpiryAt) || 0;
      return {
        status: 200,
        maxExpiresAt: nextExpiryAt,
        payload: { items, total: items.length, rev: startRev, nextExpiryAt },
      };
    },
  });
  if (res.writableEnded) return;
  return res.status(out.status).json(out.payload);
}));

app.put("/api/family/artifacts/:slug/settings", (req, res) => {
  res.set("Cache-Control", "no-store");
  const slug = String(req.params.slug || "");
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录" });
  }
  if (!ARTIFACT_SLUG_RE.test(slug)) {
    return res.status(400).json({ statusCode: 400, message: "无效的网页标识" });
  }
  const meta = readArtifactMeta(slug);
  if (!meta) {
    return res.status(404).json({ statusCode: 404, error: "not_found", message: "未找到该网页作品" });
  }
  const ownerMatch = isArtifactOwner(user, meta.owner);
  const rawAccess = req.body && (req.body.access !== undefined ? req.body.access : req.body.visibility);
  const hasPinnedUpdate = Boolean(req.body && req.body.pinned !== undefined);
  const hasNonPinUpdate =
    rawAccess !== undefined ||
    (req.body && req.body.title !== undefined) ||
    (req.body && req.body.description !== undefined);
  const artifactAccessNow = normalizeArtifactAccess(meta.access, "private");
  const adminPinOnlyAllowed = Boolean(
    user.isAdmin && hasPinnedUpdate && !hasNonPinUpdate && (artifactAccessNow === "family" || artifactAccessNow === "public")
  );
  if (!ownerMatch && !adminPinOnlyAllowed) {
    return res.status(403).json({ statusCode: 403, error: "owner_only", message: "仅创建者本人可修改访问权限" });
  }
  if (rawAccess !== undefined) {
    const normalized = normalizeArtifactAccess(rawAccess, null);
    if (!normalized) {
      return res.status(400).json({ statusCode: 400, message: "access 必须为 private、family 或 public" });
    }
    meta.access = normalized;
  }
  if (req.body && req.body.title !== undefined) {
    meta.title = String(req.body.title || slug).slice(0, 120);
  }
  if (req.body && req.body.description !== undefined) {
    meta.description = String(req.body.description || "").slice(0, 500);
  }
  if (hasPinnedUpdate) {
    meta.pinned = Boolean(req.body.pinned);
  }
  meta.updatedAt = new Date().toISOString();
  try {
    writeArtifactMetaAtomic(slug, meta);
  } catch (err) {
    return res.status(500).json({ statusCode: 500, message: "保存网页设置失败：" + err.message });
  }
  invalidateShareAndArtifactCaches();
  return res.json({
    ok: true,
    slug,
    access: meta.access,
    visibility: meta.access,
    pinned: Boolean(meta.pinned),
    title: meta.title,
    description: meta.description || "",
  });
});

app.delete("/api/family/artifacts/:slug", (req, res) => {
  res.set("Cache-Control", "no-store");
  const slug = String(req.params.slug || "");
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录" });
  }
  if (!ARTIFACT_SLUG_RE.test(slug)) {
    return res.status(400).json({ statusCode: 400, message: "无效的网页标识" });
  }
  const meta = readArtifactMeta(slug);
  if (!meta) {
    return res.status(404).json({ statusCode: 404, error: "not_found", message: "未找到该网页作品" });
  }
  if (!isArtifactOwner(user, meta.owner)) {
    return res.status(403).json({ statusCode: 403, error: "owner_only", message: "仅创建者本人可删除该网页" });
  }
  try {
    fs.rmSync(path.join(ARTIFACTS_DIR, "sites", slug), { recursive: true, force: true });
    hubDb.prepare("DELETE FROM share_likes WHERE share_id = ?").run(`artifact:${slug}`);
    hubDb.prepare("DELETE FROM share_visibility WHERE share_id = ?").run(`artifact:${slug}`);
  } catch (err) {
    return res.status(500).json({ statusCode: 500, message: "删除网页失败：" + err.message });
  }
  invalidateShareAndArtifactCaches();
  return res.json({ ok: true, deleted: true, slug });
});

app.post("/api/family/artifacts/:slug/like", (req, res) => {
  res.set("Cache-Control", "no-store");
  const slug = String(req.params.slug || "");
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录" });
  }
  if (!ARTIFACT_SLUG_RE.test(slug)) {
    return res.status(400).json({ statusCode: 400, message: "无效的网页标识" });
  }
  const meta = readArtifactMeta(slug);
  if (!meta) {
    return res.status(404).json({ statusCode: 404, error: "not_found", message: "未找到该网页作品" });
  }
  const access = normalizeArtifactAccess(meta.access, "private");
  if (access !== "family" && access !== "public") {
    return res.status(403).json({ statusCode: 403, message: "仅家庭组或公开网页支持点赞" });
  }
  const likeKey = `artifact:${slug}`;
  const exists = hubDb
    .prepare("SELECT 1 FROM share_likes WHERE share_id = ? AND user_id = ?")
    .get(likeKey, user.id);
  let liked;
  if (exists) {
    hubDb.prepare("DELETE FROM share_likes WHERE share_id = ? AND user_id = ?").run(likeKey, user.id);
    liked = false;
  } else {
    hubDb
      .prepare("INSERT INTO share_likes (share_id, user_id, created_at) VALUES (?, ?, ?)")
      .run(likeKey, user.id, Date.now());
    liked = true;
  }
  const row = hubDb.prepare("SELECT COUNT(*) AS cnt FROM share_likes WHERE share_id = ?").get(likeKey);
  invalidateShareAndArtifactCaches();
  return res.json({ liked, likesCount: Number(row.cnt) });
});

app.get("/api/family/artifacts/:slug/qr.svg", async (req, res) => {
  const slug = String(req.params.slug || "");
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录" });
  }
  if (!ARTIFACT_SLUG_RE.test(slug)) {
    return res.status(400).json({ statusCode: 400, message: "无效的网页标识" });
  }
  const meta = readArtifactMeta(slug);
  if (!meta) {
    return res.status(404).json({ statusCode: 404, error: "not_found", message: "未找到该网页作品" });
  }
  const access = normalizeArtifactAccess(meta.access, "private");
  if (access === "private" && !isArtifactOwner(user, meta.owner)) {
    return res.status(403).json({ statusCode: 403, error: "private_artifact_only_owner", message: "无权访问此私密网页" });
  }
  const cfg = getPingvinRuntimeConfig();
  const url = `${cfg.appUrl}/a/${encodeURIComponent(slug)}/`;
  try {
    const svg = renderSolidQrSvg(url, {
      margin: 2,
      width: 280,
      dark: "#0f172a",
      light: "#ffffff",
    });
    res.set("Content-Type", "image/svg+xml; charset=utf-8");
    res.set("Cache-Control", "private, no-store");
    return res.send(svg);
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
});

app.get("/api/family/artifacts/:slug/qr.png", async (req, res) => {
  const slug = String(req.params.slug || "");
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录" });
  }
  if (!ARTIFACT_SLUG_RE.test(slug)) {
    return res.status(400).json({ statusCode: 400, message: "无效的网页标识" });
  }
  const meta = readArtifactMeta(slug);
  if (!meta) {
    return res.status(404).json({ statusCode: 404, error: "not_found", message: "未找到该网页作品" });
  }
  const access = normalizeArtifactAccess(meta.access, "private");
  if (access === "private" && !isArtifactOwner(user, meta.owner)) {
    return res.status(403).json({ statusCode: 403, error: "private_artifact_only_owner", message: "无权访问此私密网页" });
  }
  const cfg = getPingvinRuntimeConfig();
  const url = `${cfg.appUrl}/a/${encodeURIComponent(slug)}/`;
  try {
    const buf = await QRCode.toBuffer(url, {
      type: "png",
      margin: 2,
      width: 512,
      color: { dark: "#0f172a", light: "#ffffff" },
    });
    res.set("Content-Type", "image/png");
    res.set("Content-Disposition", `inline; filename="${slug.replace(/[^a-zA-Z0-9_-]/g, "_")}-qr.png"`);
    res.set("Cache-Control", "private, no-store");
    return res.send(buf);
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
});

app.get("/api/family/shares/:id", async (req, res) => {
  res.set("Cache-Control", "no-store");
  const shareId = req.params.id;
  const user = getAuthUser(req);
  const access = checkShareAccess(shareId, user);
  if (access.status !== 200) {
    return res.status(access.status).json({
      statusCode: access.status,
      error: access.error,
      message: access.message,
      visibility: access.visibility || null,
    });
  }
  const cfg = getPingvinRuntimeConfig();
  const { files, creator } = withPingvinDb((db) => {
    const files = db.prepare("SELECT id, name, size, shareId FROM File WHERE shareId = ? ORDER BY name ASC").all(shareId);
    const creator = db.prepare("SELECT id, username, email, isAdmin FROM User WHERE id = ?").get(access.share.creatorId);
    return { files, creator };
  });
  const likesInfo = getLikesMap(user ? user.id : null);
  const isOwner = Boolean(user && access.share.creatorId === user.id);
  const hasShareTokenCookie = Boolean(req.cookies && req.cookies[`share_${shareId}_token`]);
  const item = enrichShare(
    access.share,
    files,
    creator,
    user,
    access.visRow,
    likesInfo,
    cfg.appUrl,
    hasShareTokenCookie || isOwner
  );
  await hydrateDocxCardPreviews([item]);
  return res.json({ item, unlocked: !item.hasPassword || hasShareTokenCookie || item.isOwner });
});

app.get("/api/family/shares/:id/stream/:fileId", (req, res) => {
  const resolved = resolveAuthorizedShareFile(req, req.params.id, req.params.fileId);
  if (resolved.status !== 200) {
    return res.status(resolved.status).json({ statusCode: resolved.status, error: resolved.error, message: resolved.message });
  }
  const { diskPath, ext } = resolved;
  const mime = STREAM_MIME_MAP[ext] || "application/octet-stream";
  const stat = fs.statSync(diskPath);
  const fileSize = stat.size;
  const range = req.headers.range;

  res.set("X-Content-Type-Options", "nosniff");
  res.set("Cache-Control", "private, no-store");
  res.set("Accept-Ranges", "bytes");

  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    if (!m) {
      res.set("Content-Range", `bytes */${fileSize}`);
      return res.status(416).end();
    }
    const start = m[1] === "" ? Math.max(0, fileSize - Number(m[2] || 0)) : Number(m[1]);
    const end = m[2] === "" ? fileSize - 1 : Math.min(fileSize - 1, Number(m[2]));
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= fileSize) {
      res.set("Content-Range", `bytes */${fileSize}`);
      return res.status(416).end();
    }
    res.status(206);
    res.set("Content-Range", `bytes ${start}-${end}/${fileSize}`);
    res.set("Content-Length", String(end - start + 1));
    res.set("Content-Type", mime);
    fs.createReadStream(diskPath, { start, end }).pipe(res);
    return;
  }

  res.set("Content-Length", String(fileSize));
  res.set("Content-Type", mime);
  fs.createReadStream(diskPath).pipe(res);
});

app.get("/api/family/shares/:id/preview/:fileId", async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  res.set("X-Content-Type-Options", "nosniff");
  const resolved = resolveAuthorizedShareFile(req, req.params.id, req.params.fileId);
  if (resolved.status !== 200) {
    return res.status(resolved.status).json({ statusCode: resolved.status, error: resolved.error, message: resolved.message });
  }

  const { fileRow, diskPath, ext } = resolved;
  const previewType = getPreviewType(ext);
  if (!previewType) {
    return res.status(415).json({ statusCode: 415, error: "unsupported_preview", message: "暂不支持此格式在线预览" });
  }

  try {
    const stat = fs.statSync(diskPath);
    if (previewType === "text" || previewType === "markdown" || previewType === "csv") {
      const MAX_TEXT_BYTES = 512 * 1024;
      const truncatedBytes = stat.size > MAX_TEXT_BYTES;
      const readLen = Math.min(stat.size, MAX_TEXT_BYTES);
      const buf = Buffer.alloc(readLen);
      const fd = fs.openSync(diskPath, "r");
      try {
        fs.readSync(fd, buf, 0, readLen, 0);
      } finally {
        fs.closeSync(fd);
      }
      let text = buf.toString("utf8");

      if (previewType === "csv") {
        const delim = ext === ".tsv" ? "\t" : ",";
        const parsed = parseCsvRows(text, delim, 300, 40);
        return res.json({
          type: "csv",
          name: fileRow.name,
          rows: parsed.rows,
          truncated: truncatedBytes || parsed.truncated,
        });
      }

      if (ext === ".json" && !truncatedBytes) {
        try {
          text = JSON.stringify(JSON.parse(text), null, 2);
        } catch {
          // keep raw text if invalid JSON
        }
      }

      return res.json({
        type: previewType,
        name: fileRow.name,
        ext,
        text,
        truncated: truncatedBytes,
      });
    }

    if (previewType === "docx") {
      const MAX_OFFICE_BYTES = 25 * 1024 * 1024;
      if (stat.size > MAX_OFFICE_BYTES) {
        return res.status(413).json({ statusCode: 413, error: "file_too_large", message: "文档超过 25 MB，请直接下载查看" });
      }
      const result = await mammoth.convertToHtml({ path: diskPath });
      const imageStats = {};
      const html = sanitizeDocxHtml(result.value || "", imageStats);
      return res.json({
        type: "docx",
        name: fileRow.name,
        html,
        omittedImages: imageStats.omittedImages,
        blockedImages: imageStats.blockedImages,
      });
    }

    if (previewType === "xlsx") {
      const MAX_OFFICE_BYTES = 25 * 1024 * 1024;
      if (stat.size > MAX_OFFICE_BYTES) {
        return res.status(413).json({ statusCode: 413, error: "file_too_large", message: "表格超过 25 MB，请直接下载查看" });
      }
      const wb = readPreviewWorkbook(diskPath, 301);
      if (!wb) return res.status(422).json({ statusCode: 422, error: "invalid_workbook", message: "表格格式无效或不受支持" });
      const sheetNames = (wb.SheetNames || []).slice(0, 10);
      const sheets = sheetNames.map((sname) => {
        const ws = wb.Sheets[sname];
        const rawRows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: "" });
        const truncated = rawRows.length > 300;
        const rows = rawRows.slice(0, 300).map((r) => (Array.isArray(r) ? r.slice(0, 40).map((v) => String(v ?? "")) : []));
        return { name: sname, rows, truncated };
      });
      return res.json({
        type: "xlsx",
        name: fileRow.name,
        sheets,
        truncatedSheets: (wb.SheetNames || []).length > 10,
      });
    }

    return res.json({
      type: previewType,
      name: fileRow.name,
      streamUrl: `/api/family/shares/${encodeURIComponent(req.params.id)}/stream/${encodeURIComponent(fileRow.id)}`,
    });
  } catch (err) {
    return res.status(500).json({ statusCode: 500, error: "preview_failed", message: `预览解析失败：${err.message}` });
  }
});

const shareLifecycleLocks = new Map();

async function withShareLifecycleLock(shareId, fn) {
  const key = String(shareId || "");
  const prev = shareLifecycleLocks.get(key) || Promise.resolve();
  let release;
  const next = new Promise((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => next);
  shareLifecycleLocks.set(key, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (shareLifecycleLocks.get(key) === chained) {
      shareLifecycleLocks.delete(key);
    }
  }
}

function normalizePingvinCreatedAt(createdAt) {
  if (createdAt instanceof Date) {
    return String(createdAt.getTime());
  }
  if (typeof createdAt === "number" && Number.isFinite(createdAt)) {
    return String(Math.trunc(createdAt));
  }
  if (typeof createdAt === "string" && createdAt.trim()) {
    const asNum = Number(createdAt);
    if (Number.isFinite(asNum)) return String(Math.trunc(asNum));
    const parsed = Date.parse(createdAt);
    if (Number.isFinite(parsed)) return String(parsed);
    return createdAt.trim();
  }
  return "";
}

const SHARE_RECLAIM_QUARANTINE_DIR = ".hub-reclaim-quarantine";

function computeReclaimGenerationKey(shareId, createdAt, attemptId) {
  const sid = typeof shareId === "string" ? shareId.trim() : "";
  const cat = normalizePingvinCreatedAt(createdAt);
  const att = typeof attemptId === "string" ? attemptId.trim() : "";
  if (!SHARE_ID_RE.test(sid) || !cat || !UPLOAD_ATTEMPT_ID_RE.test(att)) return "";
  return crypto
    .createHash("sha256")
    .update(`${sid}\0${cat}\0${att}`, "utf8")
    .digest("hex");
}

function inspectPendingReclaimJournal(shareId, attemptId, createdAt) {
  const genKey = computeReclaimGenerationKey(shareId, createdAt, attemptId);
  if (!genKey) return { status: "invalid", reason: "invalid_reclaim_identity", journal: null };
  const uploadsRoot = path.resolve(PINGVIN_UPLOADS_DIR);
  const quarantineRoot = path.resolve(uploadsRoot, SHARE_RECLAIM_QUARANTINE_DIR);
  if (!quarantineRoot.startsWith(uploadsRoot + path.sep)) {
    return { status: "invalid", reason: "invalid_quarantine_root", journal: null };
  }
  const journalPath = path.resolve(quarantineRoot, `${genKey}.json`);
  if (!journalPath.startsWith(quarantineRoot + path.sep)) {
    return { status: "invalid", reason: "invalid_journal_path", journal: null };
  }
  try {
    fs.lstatSync(journalPath);
  } catch (err) {
    if (err && err.code === "ENOENT") return { status: "absent", journal: null };
    return { status: "read_error", reason: "journal_stat_failed", error: err, journal: null };
  }
  let raw;
  try {
    raw = fs.readFileSync(journalPath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return { status: "absent", journal: null };
    return { status: "read_error", reason: "journal_read_failed", error: err, journal: null };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: "corrupt", reason: "journal_corrupt_json", journal: null };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { status: "corrupt", reason: "journal_corrupt_shape", journal: null };
  }
  const pShareId = typeof parsed.shareId === "string" ? parsed.shareId.trim() : "";
  const pAttemptId = typeof parsed.attemptId === "string" ? parsed.attemptId.trim() : "";
  const pCreatedAt = normalizePingvinCreatedAt(parsed.createdAt);
  const pCreatorId = typeof parsed.creatorId === "string" ? parsed.creatorId.trim() : "";
  const pStage = typeof parsed.stage === "string" ? parsed.stage.trim() : "";
  if (
    pShareId !== shareId ||
    pAttemptId !== attemptId ||
    pCreatedAt !== normalizePingvinCreatedAt(createdAt) ||
    (pStage !== "pending_delete" && pStage !== "db_deleted" && pStage !== "quarantined")
  ) {
    return { status: "corrupt", reason: "journal_identity_mismatch", journal: null };
  }
  return {
    status: "found",
    journal: {
      genKey,
      shareId: pShareId,
      attemptId: pAttemptId,
      creatorId: pCreatorId,
      createdAt: pCreatedAt,
      stage: pStage,
    },
  };
}

function readPendingReclaimJournal(shareId, attemptId, createdAt) {
  const res = inspectPendingReclaimJournal(shareId, attemptId, createdAt);
  return res.status === "found" ? res.journal : null;
}

function inspectHubShareAttemptDir(shareId, attemptId, userId, expectedCreatedAt) {
  if (!SHARE_ID_RE.test(shareId)) {
    return { status: "invalid", reason: "invalid_share_id", marker: null };
  }
  const uploadsRoot = path.resolve(PINGVIN_UPLOADS_DIR);
  try {
    fs.lstatSync(uploadsRoot);
  } catch (err) {
    if (err && err.code !== "ENOENT") {
      return { status: "read_error", reason: "uploads_root_stat_failed", error: err, marker: null };
    }
  }
  const shareDir = path.resolve(uploadsRoot, shareId);
  if (!shareDir.startsWith(uploadsRoot + path.sep)) {
    return { status: "invalid", reason: "invalid_share_dir", marker: null };
  }
  try {
    fs.lstatSync(shareDir);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { status: "absent", marker: null };
    }
    return { status: "read_error", reason: "share_dir_stat_failed", error: err, marker: null };
  }
  const markerPath = path.resolve(shareDir, SHARE_ATTEMPT_MARKER_FILE);
  if (!markerPath.startsWith(shareDir + path.sep)) {
    return { status: "invalid", reason: "invalid_marker_path", marker: null };
  }
  try {
    fs.lstatSync(markerPath);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { status: "marker_missing", reason: "orphan_dir_marker_missing", marker: null };
    }
    return { status: "read_error", reason: "marker_stat_failed", error: err, marker: null };
  }
  let raw;
  try {
    raw = fs.readFileSync(markerPath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { status: "marker_missing", reason: "orphan_dir_marker_missing", marker: null };
    }
    return { status: "read_error", reason: "marker_read_failed", error: err, marker: null };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: "marker_mismatch", reason: "orphan_dir_marker_invalid", marker: null };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { status: "marker_mismatch", reason: "orphan_dir_marker_invalid", marker: null };
  }
  const parsedAttemptId = typeof parsed.attemptId === "string" ? parsed.attemptId.trim() : "";
  if (!UPLOAD_ATTEMPT_ID_RE.test(parsedAttemptId)) {
    return { status: "marker_mismatch", reason: "orphan_dir_marker_invalid", marker: null };
  }
  const marker = {
    shareId: typeof parsed.shareId === "string" ? parsed.shareId.trim() : "",
    attemptId: parsedAttemptId,
    creatorId: typeof parsed.creatorId === "string" ? parsed.creatorId.trim() : "",
    createdAt: normalizePingvinCreatedAt(parsed.createdAt),
  };
  const normExpectedCreatedAt = normalizePingvinCreatedAt(expectedCreatedAt);
  if (
    marker.shareId !== shareId ||
    marker.attemptId !== attemptId ||
    marker.creatorId !== userId ||
    !marker.createdAt ||
    (normExpectedCreatedAt && marker.createdAt !== normExpectedCreatedAt)
  ) {
    return { status: "marker_mismatch", reason: "orphan_dir_marker_mismatch", marker: null };
  }
  return { status: "matched", marker };
}

function readShareAttemptMarker(shareId) {
  if (!SHARE_ID_RE.test(shareId)) return null;
  const uploadsRoot = path.resolve(PINGVIN_UPLOADS_DIR);
  const markerPath = path.resolve(uploadsRoot, shareId, SHARE_ATTEMPT_MARKER_FILE);
  if (!markerPath.startsWith(uploadsRoot + path.sep)) return null;
  try {
    if (!fs.existsSync(markerPath)) return null;
    const raw = fs.readFileSync(markerPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const attemptId = typeof parsed.attemptId === "string" ? parsed.attemptId.trim() : "";
    if (!UPLOAD_ATTEMPT_ID_RE.test(attemptId)) return null;
    return {
      shareId: typeof parsed.shareId === "string" ? parsed.shareId.trim() : "",
      attemptId,
      creatorId: typeof parsed.creatorId === "string" ? parsed.creatorId.trim() : "",
      createdAt: normalizePingvinCreatedAt(parsed.createdAt),
    };
  } catch {
    return null;
  }
}

function verifyShareAttemptOwnership(shareId, attemptId, userId, share, session) {
  if (!share) {
    return { verified: false, reason: "confirmed_absent" };
  }
  if (share.creatorId !== userId) {
    return { verified: false, reason: "not_owner" };
  }
  const shareCreatedAt = normalizePingvinCreatedAt(share.createdAt);
  const marker = readShareAttemptMarker(shareId);
  if (marker) {
    const markerMatches =
      marker.shareId === shareId &&
      marker.attemptId === attemptId &&
      marker.creatorId === userId &&
      Boolean(shareCreatedAt) &&
      marker.createdAt === shareCreatedAt;
    if (!markerMatches) {
      return { verified: false, reason: "attempt_identity_mismatch" };
    }
    return { verified: true, source: "pingvin_attempt_marker", createdAt: shareCreatedAt };
  }
  // No immutable Pingvin attempt marker on disk:
  // ONLY trust a session that actually completed creation through Hub with exact matching Share.createdAt.
  // A mere "reserved" session with no Pingvin marker and no bound share_created_at MUST fail closed!
  if (
    session &&
    (session.status === "created" || session.status === "reclaiming") &&
    typeof session.share_created_at === "string" &&
    session.share_created_at.length > 0 &&
    Boolean(shareCreatedAt) &&
    session.share_created_at === shareCreatedAt
  ) {
    return { verified: true, source: "hub_created_binding", createdAt: shareCreatedAt };
  }
  return {
    verified: false,
    reason: session && session.status === "reserved" ? "attempt_identity_unverified" : "attempt_identity_mismatch",
  };
}

async function forwardToPingvin(method, apiPath, req, extraHeaders = {}, jsonBody = undefined) {
  const headers = {
    Accept: "application/json",
    ...extraHeaders,
  };
  if (req && req.headers && req.headers.cookie) {
    headers.Cookie = req.headers.cookie;
  }
  const init = {
    method,
    headers,
    signal: AbortSignal.timeout(15000),
  };
  if (jsonBody !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(jsonBody);
  }
  return fetch(`${PINGVIN_INTERNAL_URL}${apiPath}`, init);
}

function evaluateUploadSessionReclaim(shareId, attemptId, userId) {
  const session = hubDb
    .prepare("SELECT share_id, attempt_id, user_id, status, share_created_at, created_at, updated_at FROM share_upload_sessions WHERE share_id = ?")
    .get(shareId);
  const vis = getVisibilityRow(shareId);
  const share = withPingvinDb((db) =>
    db.prepare("SELECT id, creatorId, createdAt, uploadLocked FROM Share WHERE id = ?").get(shareId)
  );
  if (!session || session.user_id !== userId || session.attempt_id !== attemptId) {
    return {
      canDelete: false,
      committed: false,
      exists: Boolean(share),
      reason: "attempt_mismatch",
    };
  }
  const visMatchesLive = Boolean(
    vis &&
      (share
        ? isVisibilityRowMatchingShare(vis, share)
        : Boolean(session.share_created_at && vis.share_created_at === session.share_created_at))
  );
  if (session.status === "committed" || visMatchesLive) {
    return {
      canDelete: false,
      committed: true,
      exists: Boolean(share),
      reason: "already_committed",
    };
  }
  if (session.status === "reclaimed") {
    return {
      canDelete: false,
      committed: false,
      exists: Boolean(share),
      reason: "already_reclaimed",
    };
  }
  if (session.status !== "reserved" && session.status !== "created" && session.status !== "reclaiming") {
    return {
      canDelete: false,
      committed: false,
      exists: Boolean(share),
      reason: "session_closed",
    };
  }
  if (!share) {
    if (session.share_created_at) {
      const jCheck = inspectPendingReclaimJournal(shareId, attemptId, session.share_created_at);
      if (jCheck.status === "found" && (!jCheck.journal.creatorId || jCheck.journal.creatorId === userId)) {
        return {
          canDelete: true,
          committed: false,
          exists: false,
          reason: "reclaimable",
          proof: "reclaim_journal",
        };
      }
      if (jCheck.status === "read_error" || jCheck.status === "corrupt") {
        return {
          canDelete: false,
          committed: false,
          exists: false,
          reason: jCheck.reason,
        };
      }
    }
    const dirCheck = inspectHubShareAttemptDir(shareId, attemptId, userId, session.share_created_at);
    if (dirCheck.status === "matched") {
      return {
        canDelete: true,
        committed: false,
        exists: false,
        reason: "reclaimable",
        proof: "pingvin_attempt_marker",
      };
    }
    if (dirCheck.status === "absent") {
      return {
        canDelete: false,
        committed: false,
        exists: false,
        reason: "confirmed_absent",
      };
    }
    return {
      canDelete: false,
      committed: false,
      exists: false,
      reason: dirCheck.reason || "orphan_dir_identity_unverified",
    };
  }
  const ownership = verifyShareAttemptOwnership(shareId, attemptId, userId, share, session);
  if (!ownership.verified) {
    return {
      canDelete: false,
      committed: false,
      exists: true,
      reason: ownership.reason,
    };
  }
  return {
    canDelete: true,
    committed: false,
    exists: true,
    reason: "reclaimable",
    proof: ownership.source,
  };
}

app.post("/api/family/shares/:id/draft", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "no-store");
  const shareId = String(req.params.id || "").trim();
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录" });
  }
  if (!SHARE_ID_RE.test(shareId)) {
    return res.status(400).json({ statusCode: 400, error: "invalid_share_id", message: "短链 ID 只能包含字母、数字、- 和 _，长度 3~50" });
  }
  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  const attemptId = String(body.attemptId || req.headers["x-upload-attempt-id"] || "").trim();
  if (!UPLOAD_ATTEMPT_ID_RE.test(attemptId)) {
    return res.status(400).json({ statusCode: 400, error: "invalid_attempt_id", message: "缺少有效的上传创建标识" });
  }

  return withShareLifecycleLock(shareId, async () => {
    const existingShare = withPingvinDb((db) =>
      db.prepare("SELECT id, creatorId, createdAt, uploadLocked FROM Share WHERE id = ?").get(shareId)
    );
    const now = Date.now();
    let idempotentResp = null;

    hubDb.exec("BEGIN IMMEDIATE");
    try {
      const existingSession = hubDb
        .prepare("SELECT share_id, attempt_id, user_id, status, share_created_at, created_at, updated_at FROM share_upload_sessions WHERE share_id = ?")
        .get(shareId);

      if (existingShare) {
        if (existingSession && existingSession.user_id === user.id && existingSession.attempt_id === attemptId) {
          const own = verifyShareAttemptOwnership(shareId, attemptId, user.id, existingShare, existingSession);
          if (own.verified) {
            if (existingSession.status === "reserved") {
              hubDb
                .prepare("UPDATE share_upload_sessions SET status = 'created', share_created_at = ?, updated_at = ? WHERE share_id = ? AND attempt_id = ?")
                .run(own.createdAt, now, shareId, attemptId);
            }
            hubDb.exec("COMMIT");
            idempotentResp = {
              ok: true,
              shareId,
              attemptId,
              status: existingSession.status === "reserved" ? "created" : existingSession.status,
              createdAt: own.createdAt,
              idempotent: true,
            };
          } else {
            hubDb.exec("ROLLBACK");
            return res.status(409).json({
              statusCode: 409,
              error: "share_id_taken",
              message: "该短链 ID 已被其他分享占用，请更换其他短链 ID",
            });
          }
        } else {
          hubDb.exec("ROLLBACK");
          return res.status(409).json({
            statusCode: 409,
            error: "share_id_taken",
            message: "该短链 ID 已被占用，请更换其他短链 ID",
          });
        }
      } else {
        if (existingSession) {
          const isSameAttempt = existingSession.user_id === user.id && existingSession.attempt_id === attemptId;
          const isFreshActive =
            (existingSession.status === "reserved" || existingSession.status === "reclaiming") &&
            now - Number(existingSession.updated_at || 0) < UPLOAD_SESSION_TTL_MS;
          if (!isSameAttempt && isFreshActive) {
            hubDb.exec("ROLLBACK");
            return res.status(409).json({
              statusCode: 409,
              error: "share_id_reserved",
              message: "该短链 ID 正在上传占用中，请更换其他短链 ID",
            });
          }
        }
        // Share does not exist in Pingvin DB; clear any stale orphaned visibility row from a previously deleted share
        hubDb.prepare("DELETE FROM share_visibility WHERE share_id = ?").run(shareId);
        hubDb
          .prepare(
            `INSERT INTO share_upload_sessions (share_id, attempt_id, user_id, status, share_created_at, created_at, updated_at)
             VALUES (?, ?, ?, 'reserved', NULL, ?, ?)
             ON CONFLICT(share_id) DO UPDATE SET
               attempt_id = excluded.attempt_id,
               user_id = excluded.user_id,
               status = 'reserved',
               share_created_at = NULL,
               created_at = excluded.created_at,
               updated_at = excluded.updated_at`
          )
          .run(shareId, attemptId, user.id, now, now);
        hubDb.exec("COMMIT");
      }
    } catch (err) {
      try {
        hubDb.exec("ROLLBACK");
      } catch {}
      throw err;
    }

    if (idempotentResp) {
      return res.status(200).json(idempotentResp);
    }

    const createPayload = {
      id: shareId,
      expiration: typeof body.expiration === "string" && body.expiration.trim() ? body.expiration.trim() : "never",
      recipients: Array.isArray(body.recipients) ? body.recipients : [],
      security: body.security && typeof body.security === "object" && !Array.isArray(body.security) ? body.security : {},
    };
    if (typeof body.name === "string" && body.name.trim()) {
      createPayload.name = body.name.trim();
    }
    if (typeof body.description === "string" && body.description.trim()) {
      createPayload.description = body.description.trim().slice(0, 512);
    }

    let upstreamRes;
    try {
      upstreamRes = await forwardToPingvin(
        "POST",
        "/api/shares",
        req,
        { "X-Upload-Attempt-Id": attemptId },
        createPayload
      );
    } catch (err) {
      // Upstream timeout/network error: outcome is ambiguous.
      // Leave session as 'reserved' with share_created_at=NULL; reclaim will ONLY delete if
      // Pingvin persisted our immutable .hub-attempt.json marker!
      return res.status(502).json({
        statusCode: 502,
        error: "upstream_create_ambiguous",
        message: "创建分享上游连接中断，请重试",
      });
    }

    let upstreamBody = null;
    try {
      upstreamBody = await upstreamRes.json();
    } catch {}

    if (!upstreamRes.ok) {
      const deterministicClientError =
        upstreamRes.status >= 400 &&
        upstreamRes.status < 500 &&
        upstreamRes.status !== 408 &&
        upstreamRes.status !== 429;
      if (deterministicClientError) {
        hubDb
          .prepare(
            "UPDATE share_upload_sessions SET status = 'aborted', updated_at = ? WHERE share_id = ? AND attempt_id = ? AND user_id = ? AND status = 'reserved'"
          )
          .run(Date.now(), shareId, attemptId, user.id);
      }
      const msg =
        upstreamBody && upstreamBody.message
          ? Array.isArray(upstreamBody.message)
            ? upstreamBody.message.join("; ")
            : String(upstreamBody.message)
          : "创建分享失败";
      return res.status(upstreamRes.status).json({
        statusCode: upstreamRes.status,
        error: (upstreamBody && upstreamBody.error) || "create_share_failed",
        message: msg,
      });
    }

    const createdShare = withPingvinDb((db) =>
      db.prepare("SELECT id, creatorId, createdAt, uploadLocked FROM Share WHERE id = ?").get(shareId)
    );
    if (!createdShare || createdShare.creatorId !== user.id) {
      return res.status(502).json({
        statusCode: 502,
        error: "draft_creation_unverified",
        message: "创建分享未能验证记录归属",
      });
    }
    const createdAtStr = normalizePingvinCreatedAt(createdShare.createdAt);
    const marker = readShareAttemptMarker(shareId);
    if (
      marker &&
      (marker.shareId !== shareId ||
        marker.attemptId !== attemptId ||
        marker.creatorId !== user.id ||
        marker.createdAt !== createdAtStr)
    ) {
      hubDb
        .prepare(
          "UPDATE share_upload_sessions SET status = 'aborted', updated_at = ? WHERE share_id = ? AND attempt_id = ? AND user_id = ? AND status = 'reserved'"
        )
        .run(Date.now(), shareId, attemptId, user.id);
      return res.status(409).json({
        statusCode: 409,
        error: "attempt_identity_mismatch",
        message: "该短链已被其他并发请求创建",
      });
    }

    hubDb
      .prepare(
        "UPDATE share_upload_sessions SET status = 'created', share_created_at = ?, updated_at = ? WHERE share_id = ? AND attempt_id = ? AND user_id = ? AND status = 'reserved'"
      )
      .run(createdAtStr, Date.now(), shareId, attemptId, user.id);

    return res.status(201).json({
      ok: true,
      shareId,
      attemptId,
      status: "created",
      createdAt: createdAtStr,
      share: upstreamBody || { id: shareId },
    });
  });
}));

function doesUploadSessionMatchCurrentShare(shareId, share, sess) {
  if (!share || !sess) return false;
  const shareCreatedAt = normalizePingvinCreatedAt(share.createdAt);
  const marker = readShareAttemptMarker(shareId);
  const hasCurrentMarker = Boolean(
    marker &&
      marker.shareId === shareId &&
      Boolean(shareCreatedAt) &&
      marker.createdAt === shareCreatedAt
  );

  // If the prior draft was already confirmed reclaimed on Pingvin, any live Share row now
  // present in Pingvin DB belongs to a new generation UNLESS the live record's immutable
  // on-disk attempt marker STILL proves it is that exact reclaimed attempt.
  if (sess.status === "reclaimed") {
    return Boolean(
      hasCurrentMarker &&
        marker.attemptId === sess.attempt_id &&
        marker.creatorId === share.creatorId &&
        sess.user_id === share.creatorId
    );
  }

  if (hasCurrentMarker) {
    return Boolean(
      marker.attemptId === sess.attempt_id &&
        marker.creatorId === share.creatorId &&
        sess.user_id === share.creatorId &&
        (!sess.share_created_at || sess.share_created_at === shareCreatedAt)
    );
  }

  // No immutable marker on current share (e.g. reused via normal Pingvin POST /api/shares):
  // ONLY treat session as belonging to this share if creator AND exact Share.createdAt match!
  return Boolean(
    sess.user_id === share.creatorId &&
      typeof sess.share_created_at === "string" &&
      sess.share_created_at.length > 0 &&
      Boolean(shareCreatedAt) &&
      sess.share_created_at === shareCreatedAt
  );
}

app.post("/api/family/shares/:id/reclaim", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "no-store");
  const shareId = String(req.params.id || "").trim();
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录" });
  }
  if (!SHARE_ID_RE.test(shareId)) {
    return res.status(400).json({ statusCode: 400, error: "invalid_share_id", message: "无效的短链 ID" });
  }
  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  const attemptId = String(body.attemptId || req.headers["x-upload-attempt-id"] || "").trim();
  if (!UPLOAD_ATTEMPT_ID_RE.test(attemptId)) {
    return res.status(400).json({ statusCode: 400, error: "invalid_attempt_id", message: "无效的上传创建标识" });
  }

  return withShareLifecycleLock(shareId, async () => {
    const now = Date.now();
    let immediateResponse = null;
    let reclaimTargetCreatedAt = "";
    let prevSessionStatus = "";
    let prevSessionShareCreatedAt = null;
    let prevSessionUpdatedAt = now;

    hubDb.exec("BEGIN IMMEDIATE");
    try {
      const session = hubDb
        .prepare("SELECT share_id, attempt_id, user_id, status, share_created_at, created_at, updated_at FROM share_upload_sessions WHERE share_id = ?")
        .get(shareId);
      const vis = getVisibilityRow(shareId);
      const share = withPingvinDb((db) =>
        db.prepare("SELECT id, creatorId, createdAt, uploadLocked FROM Share WHERE id = ?").get(shareId)
      );

      if (!session || session.user_id !== user.id || session.attempt_id !== attemptId) {
        hubDb.exec("ROLLBACK");
        return res.status(409).json({
          ok: false,
          statusCode: 409,
          error: "attempt_mismatch",
          message: "上传创建标识不匹配，拒绝自动回收",
        });
      }
      const journalCheck = session.share_created_at
        ? inspectPendingReclaimJournal(shareId, attemptId, session.share_created_at)
        : { status: "absent", journal: null };
      if (journalCheck.status === "read_error") {
        hubDb.exec("ROLLBACK");
        return res.status(500).json({
          ok: false,
          statusCode: 500,
          error: journalCheck.reason || "journal_read_failed",
          message: "回收日志读取失败，拒绝结束上传会话",
        });
      }
      if (journalCheck.status === "corrupt") {
        hubDb.exec("ROLLBACK");
        return res.status(409).json({
          ok: false,
          statusCode: 409,
          error: journalCheck.reason || "journal_corrupt_or_mismatch",
          message: "回收日志身份不一致，拒绝结束上传会话",
        });
      }
      const pendingJournal = journalCheck.status === "found" ? journalCheck.journal : null;
      const hasResumableQuarantine = Boolean(
        pendingJournal && (!pendingJournal.creatorId || pendingJournal.creatorId === user.id)
      );
      const visMatchesSession = Boolean(
        vis &&
          (share
            ? isVisibilityRowMatchingShare(vis, share) &&
              (!session.share_created_at || vis.share_created_at === session.share_created_at)
            : Boolean(session.share_created_at && vis.share_created_at === session.share_created_at))
      );
      if (session.status === "committed" || (visMatchesSession && !hasResumableQuarantine)) {
        hubDb.exec("ROLLBACK");
        return res.status(409).json({
          ok: false,
          committed: true,
          statusCode: 409,
          error: "already_committed",
          message: "分享权限已落库提交，拒绝自动回收删除",
        });
      }
      if (session.status === "reclaimed") {
        hubDb.exec("ROLLBACK");
        return res.status(200).json({
          ok: true,
          shareId,
          attemptId,
          status: "already_reclaimed",
          deleted: false,
        });
      }
      if (session.status !== "created" && session.status !== "reserved" && session.status !== "reclaiming") {
        hubDb.exec("ROLLBACK");
        return res.status(409).json({
          ok: false,
          statusCode: 409,
          error: "session_closed",
          message: "上传会话已关闭，拒绝自动回收",
        });
      }

      prevSessionStatus = session.status;
      prevSessionShareCreatedAt = session.share_created_at;
      prevSessionUpdatedAt = session.updated_at;

      if (hasResumableQuarantine) {
        // Resuming a prior reclaim whose DB row was already deleted and whose files were quarantined
        // into a generation-isolated directory. Safe even if a new share now occupies shareId!
        reclaimTargetCreatedAt = pendingJournal.createdAt;
        hubDb
          .prepare(
            "UPDATE share_upload_sessions SET status = 'reclaiming', share_created_at = COALESCE(share_created_at, ?), updated_at = ? WHERE share_id = ? AND attempt_id = ? AND user_id = ?"
          )
          .run(reclaimTargetCreatedAt, now, shareId, attemptId, user.id);
        hubDb.exec("COMMIT");
      } else if (!share) {
        const dirCheck = inspectHubShareAttemptDir(shareId, attemptId, user.id, session.share_created_at);
        if (dirCheck.status === "read_error") {
          hubDb.exec("ROLLBACK");
          return res.status(500).json({
            ok: false,
            statusCode: 500,
            error: dirCheck.reason || "share_dir_read_failed",
            message: "上传目录检查失败，拒绝确认分享已不存在",
          });
        }
        if (dirCheck.status === "marker_missing" || dirCheck.status === "marker_mismatch" || dirCheck.status === "invalid") {
          hubDb.exec("ROLLBACK");
          return res.status(409).json({
            ok: false,
            statusCode: 409,
            error: dirCheck.reason || "orphan_dir_identity_mismatch",
            message: "残留上传目录身份未确认，拒绝报告回收完成",
          });
        }
        if (dirCheck.status === "matched") {
          reclaimTargetCreatedAt = dirCheck.marker.createdAt;
          hubDb
            .prepare(
              "UPDATE share_upload_sessions SET status = 'reclaiming', share_created_at = COALESCE(share_created_at, ?), updated_at = ? WHERE share_id = ? AND attempt_id = ? AND user_id = ?"
            )
            .run(reclaimTargetCreatedAt, now, shareId, attemptId, user.id);
          hubDb.exec("COMMIT");
        } else {
          // dirCheck.status === "absent": live share directory is confirmed ENOENT on disk.
          const existingCreatedAt = typeof session.share_created_at === "string" ? session.share_created_at.trim() : "";
          if (existingCreatedAt) {
            // Generation was created/reclaiming: dispatch to Pingvin to verify under withShareOpLock
            // and obtain an explicit confirmed_absent / reclaimed proof before closing the session.
            reclaimTargetCreatedAt = existingCreatedAt;
            hubDb
              .prepare(
                "UPDATE share_upload_sessions SET status = 'reclaiming', share_created_at = COALESCE(share_created_at, ?), updated_at = ? WHERE share_id = ? AND attempt_id = ? AND user_id = ?"
              )
              .run(reclaimTargetCreatedAt, now, shareId, attemptId, user.id);
            hubDb.exec("COMMIT");
          } else {
            // Reserved-only session that never created a Pingvin Share AND live shareDir is proven ENOENT.
            hubDb
              .prepare("UPDATE share_upload_sessions SET status = 'aborted', updated_at = ? WHERE share_id = ? AND attempt_id = ?")
              .run(now, shareId, attemptId);
            hubDb.exec("COMMIT");
            immediateResponse = {
              ok: true,
              shareId,
              attemptId,
              status: "confirmed_absent",
              deleted: false,
            };
          }
        }
      } else {
        const ownership = verifyShareAttemptOwnership(shareId, attemptId, user.id, share, session);
        if (!ownership.verified) {
          hubDb.exec("ROLLBACK");
          const code = ownership.reason === "not_owner" ? 403 : 409;
          return res.status(code).json({
            ok: false,
            statusCode: code,
            error: ownership.reason,
            message:
              ownership.reason === "not_owner"
                ? "仅分享创建者本人可回收该分享"
                : "分享记录未绑定当前上传尝试，拒绝自动回收删除",
          });
        }
        reclaimTargetCreatedAt = ownership.createdAt;
        // Atomically mark 'reclaiming' BEFORE dispatching DELETE to Pingvin so concurrent PUT /settings CANNOT commit!
        hubDb
          .prepare(
            "UPDATE share_upload_sessions SET status = 'reclaiming', share_created_at = COALESCE(share_created_at, ?), updated_at = ? WHERE share_id = ? AND attempt_id = ? AND user_id = ?"
          )
          .run(ownership.createdAt, now, shareId, attemptId, user.id);
        hubDb.exec("COMMIT");
      }
    } catch (err) {
      try {
        hubDb.exec("ROLLBACK");
      } catch {}
      throw err;
    }

    if (immediateResponse) {
      return res.status(200).json(immediateResponse);
    }

    let delRes;
    try {
      delRes = await forwardToPingvin("DELETE", `/api/shares/${encodeURIComponent(shareId)}`, req, {
        "X-Reclaim-Mode": "1",
        "X-Reclaim-Attempt-Id": attemptId,
        "X-Reclaim-Created-At": reclaimTargetCreatedAt,
      });
    } catch (err) {
      return res.status(502).json({
        ok: false,
        statusCode: 502,
        error: "upstream_delete_failed",
        message: "自动回收删除上游失败，请稍后核查",
      });
    }

    if (delRes.status === 409) {
      // Pingvin atomically rejected the conditional reclaim because the short link now points
      // to a different share generation or mismatched attempt identity. Restore the exact prior
      // session state so an identity conflict leaves ZERO lasting Hub or Pingvin DB side effects!
      hubDb
        .prepare(
          "UPDATE share_upload_sessions SET status = ?, share_created_at = ?, updated_at = ? WHERE share_id = ? AND attempt_id = ? AND user_id = ? AND status = 'reclaiming'"
        )
        .run(
          prevSessionStatus,
          prevSessionShareCreatedAt,
          prevSessionUpdatedAt,
          shareId,
          attemptId,
          user.id
        );
      return res.status(409).json({
        ok: false,
        statusCode: 409,
        error: "attempt_identity_mismatch",
        deleted: false,
        message: "目标短链已指向新记录或创建身份不匹配，已拒绝自动回收删除",
      });
    }

    // Only close the upload session when Pingvin returns an explicit verified reclaim proof
    // ("reclaimed" or "confirmed_absent") for this exact (shareId, attemptId, createdAt).
    // NEVER treat a generic HTTP 404 or an unverified 200 as proof of isolation or directory absence!
    let delBody = null;
    if (delRes.status === 200) {
      try {
        delBody = await delRes.json();
      } catch {
        delBody = null;
      }
    }
    const verifiedReclaimStatus =
      delRes.status === 200 &&
      delBody &&
      typeof delBody === "object" &&
      delBody.ok === true &&
      delBody.shareId === shareId &&
      delBody.attemptId === attemptId &&
      (!reclaimTargetCreatedAt || delBody.createdAt === reclaimTargetCreatedAt) &&
      (delBody.reclaimStatus === "reclaimed" || delBody.reclaimStatus === "confirmed_absent")
        ? delBody.reclaimStatus
        : "";

    if (verifiedReclaimStatus) {
      hubDb
        .prepare(
          "UPDATE share_upload_sessions SET status = 'reclaimed', share_created_at = COALESCE(share_created_at, ?), updated_at = ? WHERE share_id = ? AND attempt_id = ? AND user_id = ?"
        )
        .run(reclaimTargetCreatedAt || null, Date.now(), shareId, attemptId, user.id);
      invalidateShareAndArtifactCaches();
      return res.status(200).json({
        ok: true,
        shareId,
        attemptId,
        status: verifiedReclaimStatus,
        deleted: verifiedReclaimStatus === "reclaimed",
      });
    }

    return res.status(502).json({
      ok: false,
      statusCode: 502,
      error: "upstream_delete_failed",
      upstreamStatus: delRes.status,
      message: "自动回收删除上游失败，请稍后核查",
    });
  });
}));

app.post("/api/family/shares/:id/upload-session", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "no-store");
  const shareId = String(req.params.id || "").trim();
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录" });
  }
  if (!SHARE_ID_RE.test(shareId)) {
    return res.status(400).json({ statusCode: 400, error: "invalid_share_id", message: "短链 ID 只能包含字母、数字、- 和 _，长度 3~50" });
  }
  const attemptId = String((req.body && req.body.attemptId) || "").trim();
  if (!UPLOAD_ATTEMPT_ID_RE.test(attemptId)) {
    return res.status(400).json({ statusCode: 400, error: "invalid_attempt_id", message: "缺少有效的上传创建标识" });
  }

  return withShareLifecycleLock(shareId, async () => {
    const existingShare = withPingvinDb((db) =>
      db.prepare("SELECT id, creatorId, createdAt FROM Share WHERE id = ?").get(shareId)
    );

    const now = Date.now();
    hubDb.exec("BEGIN IMMEDIATE");
    try {
      const existingSession = hubDb
        .prepare("SELECT share_id, attempt_id, user_id, status, share_created_at, created_at, updated_at FROM share_upload_sessions WHERE share_id = ?")
        .get(shareId);

      if (existingShare) {
        if (existingSession && existingSession.user_id === user.id && existingSession.attempt_id === attemptId) {
          const own = verifyShareAttemptOwnership(shareId, attemptId, user.id, existingShare, existingSession);
          if (own.verified) {
            hubDb.exec("COMMIT");
            return res.status(200).json({
              ok: true,
              shareId,
              attemptId,
              status: existingSession.status,
              idempotent: true,
            });
          }
        }
        hubDb.exec("ROLLBACK");
        return res.status(409).json({
          statusCode: 409,
          error: "share_id_taken",
          message: "该短链 ID 已被占用，请更换其他短链 ID",
        });
      }

      if (existingSession) {
        if (existingSession.user_id === user.id && existingSession.attempt_id === attemptId) {
          hubDb.exec("COMMIT");
          return res.status(200).json({
            ok: true,
            shareId,
            attemptId,
            status: existingSession.status,
            idempotent: true,
          });
        }
        const isFreshActive =
          (existingSession.status === "reserved" || existingSession.status === "reclaiming") &&
          now - Number(existingSession.updated_at || 0) < UPLOAD_SESSION_TTL_MS;
        if (isFreshActive) {
          hubDb.exec("ROLLBACK");
          return res.status(409).json({
            statusCode: 409,
            error: "share_id_reserved",
            message: "该短链 ID 正在上传占用中，请更换其他短链 ID",
          });
        }
      }

      // Share does not exist in Pingvin DB; clear any stale orphaned visibility row from a previously deleted share
      hubDb.prepare("DELETE FROM share_visibility WHERE share_id = ?").run(shareId);
      hubDb
        .prepare(
          `INSERT INTO share_upload_sessions (share_id, attempt_id, user_id, status, share_created_at, created_at, updated_at)
           VALUES (?, ?, ?, 'reserved', NULL, ?, ?)
           ON CONFLICT(share_id) DO UPDATE SET
             attempt_id = excluded.attempt_id,
             user_id = excluded.user_id,
             status = 'reserved',
             share_created_at = NULL,
             created_at = excluded.created_at,
             updated_at = excluded.updated_at`
        )
        .run(shareId, attemptId, user.id, now, now);
      hubDb.exec("COMMIT");
      return res.status(201).json({
        ok: true,
        shareId,
        attemptId,
        status: "reserved",
      });
    } catch (err) {
      try {
        hubDb.exec("ROLLBACK");
      } catch {}
      throw err;
    }
  });
}));

app.get("/api/family/shares/:id/upload-session", (req, res) => {
  res.set("Cache-Control", "no-store");
  const shareId = String(req.params.id || "").trim();
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录" });
  }
  if (!SHARE_ID_RE.test(shareId)) {
    return res.status(400).json({ statusCode: 400, error: "invalid_share_id", message: "无效的短链 ID" });
  }
  const attemptId = String(req.query.attemptId || req.headers["x-upload-attempt-id"] || "").trim();
  if (!UPLOAD_ATTEMPT_ID_RE.test(attemptId)) {
    return res.status(400).json({ statusCode: 400, error: "invalid_attempt_id", message: "无效的上传创建标识" });
  }
  const verdict = evaluateUploadSessionReclaim(shareId, attemptId, user.id);
  return res.json({
    ok: true,
    shareId,
    attemptId,
    ...verdict,
  });
});

app.delete("/api/family/shares/:id/upload-session", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "no-store");
  const shareId = String(req.params.id || "").trim();
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录" });
  }
  if (!SHARE_ID_RE.test(shareId)) {
    return res.status(400).json({ statusCode: 400, error: "invalid_share_id", message: "无效的短链 ID" });
  }
  const attemptId = String(req.query.attemptId || req.headers["x-upload-attempt-id"] || "").trim();
  if (!UPLOAD_ATTEMPT_ID_RE.test(attemptId)) {
    return res.status(400).json({ statusCode: 400, error: "invalid_attempt_id", message: "无效的上传创建标识" });
  }
  return withShareLifecycleLock(shareId, async () => {
    const info = hubDb
      .prepare(
        "UPDATE share_upload_sessions SET status = 'aborted', updated_at = ? WHERE share_id = ? AND attempt_id = ? AND user_id = ? AND status = 'reserved'"
      )
      .run(Date.now(), shareId, attemptId, user.id);
    return res.json({
      ok: true,
      shareId,
      attemptId,
      released: Number(info && info.changes) > 0,
    });
  });
}));

app.put("/api/family/shares/:id/settings", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "no-store");
  const shareId = req.params.id;
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录" });
  }

  const rawAttemptId = req.body && req.body.attemptId !== undefined ? String(req.body.attemptId || "").trim() : "";
  if (rawAttemptId && !UPLOAD_ATTEMPT_ID_RE.test(rawAttemptId)) {
    return res.status(400).json({ statusCode: 400, error: "invalid_attempt_id", message: "无效的上传创建标识" });
  }

  return withShareLifecycleLock(shareId, async () => {
    const share = withPingvinDb((db) =>
      db.prepare("SELECT id, creatorId, createdAt FROM Share WHERE id = ?").get(shareId)
    );
    if (!share) {
      return res.status(404).json({ statusCode: 404, error: "not_found", message: "未找到该分享" });
    }
    const isShareOwner = share.creatorId === user.id;
    const rawVis = req.body && (req.body.visibility !== undefined ? req.body.visibility : req.body.access);
    const hasPinnedUpdate = Boolean(req.body && req.body.pinned !== undefined);
    const hasCategoryPayload = Boolean(req.body && req.body.category !== undefined);
    const adminPinOnlyRequest = Boolean(
      !isShareOwner && user.isAdmin && hasPinnedUpdate && rawVis === undefined && !hasCategoryPayload && !rawAttemptId
    );
    if (!isShareOwner && !adminPinOnlyRequest) {
      return res.status(403).json({ statusCode: 403, error: "owner_only", message: "仅分享创建者本人可修改访问权限" });
    }
    const targetGen = computeShareGeneration(share);
    if (!targetGen || !targetGen.createdAt) {
      return res.status(409).json({ statusCode: 409, error: "share_generation_unverified", message: "无法校验分享创建代次" });
    }

    if (rawVis !== undefined && !VALID_VISIBILITIES.has(String(rawVis))) {
      return res.status(400).json({ statusCode: 400, message: "visibility 必须为 private、family 或 public" });
    }
    let hasCategoryUpdate = false;
    let parsedCategory = null;
    if (hasCategoryPayload) {
      hasCategoryUpdate = true;
      const c = req.body.category === null || req.body.category === "" ? null : String(req.body.category);
      if (c !== null && !VALID_CATEGORIES.has(c)) {
        return res.status(400).json({ statusCode: 400, message: "无效的分类" });
      }
      parsedCategory = c;
    }

    let visibility = "private";
    let category = null;
    let pinned = 0;

    const now = Date.now();
    hubDb.exec("BEGIN IMMEDIATE");
    try {
      // Re-verify live Pingvin Share generation INSIDE the Hub write transaction to eliminate
      // cross-process TOCTOU races (e.g., direct Caddy->Pingvin delete & short-link reuse between check and write).
      const liveShare = withPingvinDb((db) =>
        db.prepare("SELECT id, creatorId, createdAt FROM Share WHERE id = ?").get(shareId)
      );
      if (!liveShare) {
        hubDb.exec("ROLLBACK");
        return res.status(404).json({ statusCode: 404, error: "not_found", message: "未找到该分享" });
      }
      const liveGen = computeShareGeneration(liveShare);
      if (
        !liveGen ||
        liveGen.createdAt !== targetGen.createdAt ||
        liveGen.creatorId !== targetGen.creatorId ||
        liveGen.attemptId !== targetGen.attemptId
      ) {
        hubDb.exec("ROLLBACK");
        return res.status(409).json({
          statusCode: 409,
          error: "share_generation_changed",
          message: "目标短链已指向新代次分享，拒绝覆盖权限设置",
        });
      }

      const rawExisting = getVisibilityRow(shareId);
      const effectiveExisting = isVisibilityRowMatchingShare(rawExisting, liveShare) ? rawExisting : null;
      if (adminPinOnlyRequest && (!effectiveExisting || (effectiveExisting.visibility !== "family" && effectiveExisting.visibility !== "public"))) {
        hubDb.exec("ROLLBACK");
        return res.status(403).json({ statusCode: 403, error: "owner_only", message: "仅可精选家庭广场可见的分享" });
      }
      visibility = rawVis !== undefined ? String(rawVis) : effectiveExisting ? effectiveExisting.visibility : "private";
      category = hasCategoryUpdate ? parsedCategory : effectiveExisting ? effectiveExisting.category : null;
      pinned = hasPinnedUpdate ? (req.body.pinned ? 1 : 0) : effectiveExisting ? effectiveExisting.pinned : 0;

      const shareCreatedAt = liveGen.createdAt;
      const hasCurrentMarker = Boolean(liveGen.attemptId);

      const sess = hubDb
        .prepare("SELECT attempt_id, user_id, status, share_created_at FROM share_upload_sessions WHERE share_id = ?")
        .get(shareId);
      const sessionMatchesCurrent = sess ? doesUploadSessionMatchCurrentShare(shareId, liveShare, sess) : false;

      if (rawAttemptId) {
        // Upload-commit flow carrying attemptId MUST positively prove binding to THIS exact share generation
        // via either the immutable on-disk attempt marker or a matching live session for this generation.
        // Never accept an attemptId merely because both marker and session row are absent!
        if (
          sess &&
          (sess.status === "reclaiming" || sess.status === "reclaimed") &&
          (sessionMatchesCurrent || sess.attempt_id === rawAttemptId)
        ) {
          hubDb.exec("ROLLBACK");
          return res.status(409).json({
            statusCode: 409,
            error: "reclaim_in_progress",
            message: "该未完成分享正在自动回收中，无法提交权限设置",
          });
        }
        const markerBound = Boolean(
          hasCurrentMarker &&
            liveGen.attemptId === rawAttemptId &&
            liveGen.creatorId === user.id
        );
        const sessionBound = Boolean(
          sess &&
            sessionMatchesCurrent &&
            sess.attempt_id === rawAttemptId &&
            sess.user_id === user.id &&
            sess.status !== "aborted" &&
            sess.status !== "reclaiming" &&
            sess.status !== "reclaimed"
        );
        if (
          (hasCurrentMarker && !markerBound) ||
          (sess && sessionMatchesCurrent && !sessionBound) ||
          (!markerBound && !sessionBound)
        ) {
          hubDb.exec("ROLLBACK");
          return res.status(409).json({
            statusCode: 409,
            error: "attempt_mismatch",
            message: "上传创建标识冲突或未绑定当前分享，拒绝覆盖权限设置",
          });
        }
      } else {
        // Normal settings update (no attemptId): only block if a live reclaim is targeting THIS current share generation.
        if (
          sess &&
          (sess.status === "reclaiming" || sess.status === "reclaimed") &&
          sessionMatchesCurrent
        ) {
          hubDb.exec("ROLLBACK");
          return res.status(409).json({
            statusCode: 409,
            error: "reclaim_in_progress",
            message: "该未完成分享正在自动回收中，无法提交权限设置",
          });
        }
      }
      hubDb
        .prepare(
          `INSERT INTO share_visibility (share_id, visibility, category, pinned, updated_at, updated_by, share_created_at, share_creator_id, share_attempt_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(share_id) DO UPDATE SET
             visibility = excluded.visibility,
             category = excluded.category,
             pinned = excluded.pinned,
             updated_at = excluded.updated_at,
             updated_by = excluded.updated_by,
             share_created_at = excluded.share_created_at,
             share_creator_id = excluded.share_creator_id,
             share_attempt_id = excluded.share_attempt_id`
        )
        .run(
          shareId,
          visibility,
          category,
          pinned,
          now,
          user.id,
          liveGen.createdAt,
          liveGen.creatorId,
          liveGen.attemptId
        );

      if (sess && sessionMatchesCurrent) {
        hubDb
          .prepare(
            "UPDATE share_upload_sessions SET status = 'committed', share_created_at = COALESCE(share_created_at, ?), updated_at = ? WHERE share_id = ?"
          )
          .run(shareCreatedAt || null, now, shareId);
      } else if (rawAttemptId) {
        // Only reachable when markerBound === true (proven bound to current share generation).
        hubDb
          .prepare(
            `INSERT INTO share_upload_sessions (share_id, attempt_id, user_id, status, share_created_at, created_at, updated_at)
             VALUES (?, ?, ?, 'committed', ?, ?, ?)
             ON CONFLICT(share_id) DO UPDATE SET
               attempt_id = excluded.attempt_id,
               user_id = excluded.user_id,
               status = 'committed',
               share_created_at = excluded.share_created_at,
               created_at = excluded.created_at,
               updated_at = excluded.updated_at`
          )
          .run(shareId, rawAttemptId, user.id, shareCreatedAt || null, now, now);
      } else if (sess && !sessionMatchesCurrent) {
        // Stale upload-session row belonged to a prior share generation (e.g., reclaimed before short-link reuse
        // via normal Pingvin POST /api/shares); purge it unless a quarantined reclaim for that old generation is still pending cleanup.
        const hasPendingOldQuarantine = Boolean(
          sess.status === "reclaiming" &&
            sess.share_created_at &&
            readPendingReclaimJournal(shareId, sess.attempt_id, sess.share_created_at)
        );
        if (!hasPendingOldQuarantine) {
          hubDb.prepare("DELETE FROM share_upload_sessions WHERE share_id = ?").run(shareId);
        }
      }
      hubDb.exec("COMMIT");
    } catch (err) {
      try {
        hubDb.exec("ROLLBACK");
      } catch {}
      throw err;
    }

    invalidateShareAndArtifactCaches();
    return res.json({
      ok: true,
      shareId,
      visibility,
      category,
      pinned: Boolean(pinned),
    });
  });
}));

app.post("/api/family/shares/:id/like", (req, res) => {
  res.set("Cache-Control", "no-store");
  const shareId = req.params.id;
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录" });
  }
  const access = checkShareAccess(shareId, user);
  if (access.status !== 200) {
    return res.status(access.status).json({ statusCode: access.status, error: access.error, message: access.message });
  }
  if (access.visibility !== "family" && access.visibility !== "public") {
    return res.status(403).json({ statusCode: 403, message: "仅家庭组或公开分享支持点赞" });
  }
  const exists = hubDb
    .prepare("SELECT 1 FROM share_likes WHERE share_id = ? AND user_id = ?")
    .get(shareId, user.id);
  let liked;
  if (exists) {
    hubDb.prepare("DELETE FROM share_likes WHERE share_id = ? AND user_id = ?").run(shareId, user.id);
    liked = false;
  } else {
    hubDb
      .prepare("INSERT INTO share_likes (share_id, user_id, created_at) VALUES (?, ?, ?)")
      .run(shareId, user.id, Date.now());
    liked = true;
  }
  const row = hubDb.prepare("SELECT COUNT(*) AS cnt FROM share_likes WHERE share_id = ?").get(shareId);
  invalidateShareAndArtifactCaches();
  return res.json({ liked, likesCount: Number(row.cnt) });
});

app.get("/api/family/shares/:id/qr.svg", asyncHandler(async (req, res) => {
  const shareId = req.params.id;
  const user = getAuthUser(req);
  const access = checkShareAccess(shareId, user);
  if (access.status !== 200) {
    return res.status(access.status).json({ statusCode: access.status, error: access.error, message: access.message });
  }
  const cfg = getPingvinRuntimeConfig();
  const url = `${cfg.appUrl}/s/${encodeURIComponent(shareId)}`;
  try {
    const svg = renderSolidQrSvg(url, {
      margin: 2,
      width: 280,
      dark: "#0f172a",
      light: "#ffffff",
    });
    res.set("Content-Type", "image/svg+xml; charset=utf-8");
    res.set("Cache-Control", "private, no-store");
    return res.send(svg);
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
}));

app.get("/api/family/shares/:id/qr.png", asyncHandler(async (req, res) => {
  const shareId = req.params.id;
  const user = getAuthUser(req);
  const access = checkShareAccess(shareId, user);
  if (access.status !== 200) {
    return res.status(access.status).json({ statusCode: access.status, error: access.error, message: access.message });
  }
  const cfg = getPingvinRuntimeConfig();
  const url = `${cfg.appUrl}/s/${encodeURIComponent(shareId)}`;
  try {
    const buf = await QRCode.toBuffer(url, {
      type: "png",
      margin: 2,
      width: 512,
      color: { dark: "#0f172a", light: "#ffffff" },
    });
    res.set("Content-Type", "image/png");
    res.set("Content-Disposition", `inline; filename="${shareId.replace(/[^a-zA-Z0-9_-]/g, "_")}-qr.png"`);
    res.set("Cache-Control", "private, no-store");
    return res.send(buf);
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
}));

app.get("/api/family/notifications/config", (req, res) => {
  res.set("Cache-Control", "no-store");
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录" });
  }
  const myRows = hubDb
    .prepare(
      "SELECT device_id, platform, device_name, created_at, last_seen_at FROM notification_devices WHERE user_id = ? AND enabled = 1 ORDER BY last_seen_at DESC"
    )
    .all(user.id);
  const allCountRow = hubDb
    .prepare("SELECT COUNT(*) AS cnt FROM notification_devices WHERE enabled = 1")
    .get();
  return res.json({
    vapidPublicKey: VAPID_KEYS.publicKey,
    myDevices: myRows.map((r) => ({
      deviceId: r.device_id,
      platform: r.platform,
      deviceName: r.device_name,
      createdAt: Number(r.created_at),
      lastSeenAt: Number(r.last_seen_at),
    })),
    myDeviceCount: myRows.length,
    familyDeviceCount: Number(allCountRow ? allCountRow.cnt : 0),
  });
});

app.post("/api/family/notifications/register", (req, res) => {
  res.set("Cache-Control", "no-store");
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录" });
  }
  const body = req.body || {};
  const platform = String(body.platform || "").trim().toLowerCase();
  if (platform !== "webpush" && platform !== "android") {
    return res.status(400).json({ statusCode: 400, message: "platform 必须为 webpush 或 android" });
  }
  const deviceName = String(body.deviceName || (platform === "android" ? "Android App" : "桌面浏览器"))
    .trim()
    .slice(0, 80);
  const now = Date.now();
  const requestedId = typeof body.deviceId === "string" && DEVICE_ID_RE.test(body.deviceId) ? body.deviceId : "";

  let existingById = null;
  if (requestedId) {
    existingById = hubDb
      .prepare("SELECT device_id, user_id, platform, subscription_json FROM notification_devices WHERE device_id = ?")
      .get(requestedId);
    if (existingById) {
      if (existingById.user_id !== user.id) {
        return res.status(403).json({ statusCode: 403, error: "device_owner_mismatch", message: "无权覆盖其他账号的设备注册" });
      }
      if (existingById.platform !== platform) {
        return res.status(409).json({ statusCode: 409, error: "device_platform_mismatch", message: "设备平台类型冲突" });
      }
    } else {
      const existingAlias = hubDb
        .prepare("SELECT alias_device_id, real_device_id, user_id FROM notification_device_aliases WHERE alias_device_id = ?")
        .get(requestedId);
      if (existingAlias && existingAlias.user_id !== user.id) {
        return res.status(403).json({ statusCode: 403, error: "device_owner_mismatch", message: "无权覆盖其他账号的设备注册" });
      }
    }
  }

  if (platform === "webpush") {
    const sub = body.subscription;
    if (!sub || typeof sub !== "object" || typeof sub.endpoint !== "string" || !sub.endpoint.startsWith("https://")) {
      return res.status(400).json({ statusCode: 400, message: "无效的 Web Push 订阅信息" });
    }
    const subJson = JSON.stringify(sub);
    // Deduplicate by endpoint for this user when no existing deviceId was supplied
    const existingByEndpoint = !existingById
      ? hubDb
          .prepare("SELECT device_id, subscription_json FROM notification_devices WHERE user_id = ? AND platform = 'webpush' AND subscription_json = ?")
          .get(user.id, subJson)
      : null;

    const registrationId = newRegistrationId();
    if (existingById) {
      hubDb
        .prepare(
          `UPDATE notification_devices
           SET device_name = ?, subscription_json = ?, enabled = 1, generation = COALESCE(generation, 1) + 1, registration_id = ?, last_seen_at = ?
           WHERE device_id = ? AND user_id = ? AND platform = 'webpush'`
        )
        .run(deviceName, subJson, registrationId, now, existingById.device_id, user.id);
      if (existingById.subscription_json !== subJson) {
        revokeDeviceStreamsAndQueue(existingById.device_id);
      }
      return res.status(201).json({ ok: true, deviceId: existingById.device_id, platform: "webpush", deviceName });
    }

    if (existingByEndpoint) {
      hubDb.exec("BEGIN IMMEDIATE");
      try {
        hubDb
          .prepare(
            `UPDATE notification_devices
             SET device_name = ?, subscription_json = ?, enabled = 1, generation = COALESCE(generation, 1) + 1, registration_id = ?, last_seen_at = ?
             WHERE device_id = ? AND user_id = ? AND platform = 'webpush'`
          )
          .run(deviceName, subJson, registrationId, now, existingByEndpoint.device_id, user.id);
        // M4: Persist client candidate requestedId -> real deduplicated device_id mapping so even if
        // this HTTP 201 response is lost, DELETE /devices/:requestedId deterministically revokes the real record!
        if (requestedId && requestedId !== existingByEndpoint.device_id) {
          hubDb
            .prepare(
              `INSERT INTO notification_device_aliases (alias_device_id, real_device_id, user_id, created_at)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(alias_device_id) DO UPDATE SET
                 real_device_id = excluded.real_device_id,
                 user_id = excluded.user_id,
                 created_at = excluded.created_at`
            )
            .run(requestedId, existingByEndpoint.device_id, user.id, now);
        }
        hubDb.exec("COMMIT");
      } catch (err) {
        try {
          hubDb.exec("ROLLBACK");
        } catch {}
        throw err;
      }
      return res.status(201).json({ ok: true, deviceId: existingByEndpoint.device_id, platform: "webpush", deviceName });
    }

    const deviceId = requestedId || `wp-${crypto.randomBytes(12).toString("hex")}`;
    hubDb.exec("BEGIN IMMEDIATE");
    try {
      hubDb.prepare("DELETE FROM notification_device_aliases WHERE alias_device_id = ?").run(deviceId);
      hubDb
        .prepare(
          `INSERT INTO notification_devices (device_id, user_id, platform, device_name, subscription_json, device_token_hash, enabled, generation, registration_id, created_at, last_seen_at)
           VALUES (?, ?, 'webpush', ?, ?, NULL, 1, 1, ?, ?, ?)`
        )
        .run(deviceId, user.id, deviceName, subJson, registrationId, now, now);
      hubDb.exec("COMMIT");
    } catch (err) {
      try {
        hubDb.exec("ROLLBACK");
      } catch {}
      throw err;
    }

    return res.status(201).json({ ok: true, deviceId, platform: "webpush", deviceName });
  }

  // Android self-hosted direct push registration
  const deviceId = (existingById && existingById.device_id) || requestedId || `and-${crypto.randomBytes(12).toString("hex")}`;
  const deviceToken = crypto.randomBytes(32).toString("hex");
  const tokenHash = sha256Hex(deviceToken);
  const registrationId = newRegistrationId();

  if (existingById) {
    hubDb
      .prepare(
        `UPDATE notification_devices
         SET device_name = ?, device_token_hash = ?, enabled = 1, generation = COALESCE(generation, 1) + 1, registration_id = ?, last_seen_at = ?
         WHERE device_id = ? AND user_id = ? AND platform = 'android'`
      )
      .run(deviceName, tokenHash, registrationId, now, deviceId, user.id);
    // Token rotated -> immediately terminate prior SSE streams and clear previously queued events
    revokeDeviceStreamsAndQueue(deviceId);
  } else {
    hubDb.exec("BEGIN IMMEDIATE");
    try {
      hubDb.prepare("DELETE FROM notification_device_aliases WHERE alias_device_id = ?").run(deviceId);
      hubDb
        .prepare(
          `INSERT INTO notification_devices (device_id, user_id, platform, device_name, subscription_json, device_token_hash, enabled, generation, registration_id, created_at, last_seen_at)
           VALUES (?, ?, 'android', ?, NULL, ?, 1, 1, ?, ?, ?)`
        )
        .run(deviceId, user.id, deviceName, tokenHash, registrationId, now, now);
      hubDb.exec("COMMIT");
    } catch (err) {
      try {
        hubDb.exec("ROLLBACK");
      } catch {}
      throw err;
    }
    revokeDeviceStreamsAndQueue(deviceId);
  }

  return res.status(201).json({ ok: true, deviceId, deviceToken, platform: "android", deviceName });
});

app.delete("/api/family/notifications/devices/:deviceId", (req, res) => {
  res.set("Cache-Control", "no-store");
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录" });
  }
  const deviceId = String(req.params.deviceId || "");
  if (!DEVICE_ID_RE.test(deviceId)) {
    return res.status(400).json({ statusCode: 400, message: "无效的设备 ID" });
  }

  let deletedRealId = "";
  hubDb.exec("BEGIN IMMEDIATE");
  try {
    let row = hubDb
      .prepare("SELECT device_id, user_id FROM notification_devices WHERE device_id = ?")
      .get(deviceId);
    if (!row) {
      const aliasRow = hubDb
        .prepare("SELECT alias_device_id, real_device_id, user_id FROM notification_device_aliases WHERE alias_device_id = ?")
        .get(deviceId);
      if (aliasRow) {
        if (aliasRow.user_id !== user.id) {
          hubDb.exec("ROLLBACK");
          return res.status(403).json({ statusCode: 403, message: "只能管理自己账号下的设备" });
        }
        row = hubDb
          .prepare("SELECT device_id, user_id FROM notification_devices WHERE device_id = ?")
          .get(aliasRow.real_device_id);
        if (!row) {
          hubDb.prepare("DELETE FROM notification_device_aliases WHERE alias_device_id = ?").run(deviceId);
          hubDb.exec("COMMIT");
          return res.json({ ok: true, deleted: false });
        }
      }
    }
    if (!row) {
      hubDb.exec("COMMIT");
      return res.json({ ok: true, deleted: false });
    }
    if (row.user_id !== user.id) {
      hubDb.exec("ROLLBACK");
      return res.status(403).json({ statusCode: 403, message: "只能管理自己账号下的设备" });
    }
    deletedRealId = row.device_id;
    hubDb.prepare("DELETE FROM notification_devices WHERE device_id = ?").run(deletedRealId);
    hubDb
      .prepare("DELETE FROM notification_device_aliases WHERE real_device_id = ? OR alias_device_id = ?")
      .run(deletedRealId, deviceId);
    hubDb.exec("COMMIT");
  } catch (err) {
    try {
      hubDb.exec("ROLLBACK");
    } catch {}
    throw err;
  }

  revokeDeviceStreamsAndQueue(deletedRealId);
  return res.json({ ok: true, deleted: true, deviceId: deletedRealId });
});

app.post("/api/family/notifications/send", async (req, res) => {
  res.set("Cache-Control", "no-store");
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录" });
  }
  const body = req.body || {};
  const itemType = String(body.itemType || "share").trim();
  const itemId = String(body.itemId || "").trim();
  const senderDeviceId = typeof body.senderDeviceId === "string" && DEVICE_ID_RE.test(body.senderDeviceId)
    ? body.senderDeviceId
    : "";

  // Strict negative validation: if caller explicitly passes target/url, reject any unsafe/non-allowlisted target
  const explicitTargetRaw = body.target !== undefined ? body.target : body.url;
  let explicitTargetValidated = null;
  if (explicitTargetRaw !== undefined && explicitTargetRaw !== null && explicitTargetRaw !== "") {
    const check = validateNotificationTarget(explicitTargetRaw);
    if (!check.ok) {
      return res.status(400).json({
        statusCode: 400,
        error: "invalid_notification_target",
        reason: check.reason,
        message: "无效的通知跳转目标",
      });
    }
    explicitTargetValidated = check.target;
  }

  let visibility = "private";
  let explicitRecipientUserIds = null;
  let itemName = itemId;
  let notifTitle = "";
  let notifBody = "点击查看分享内容";
  let targetUrl = "/";
  let notifTag = `fh-${itemType}-${itemId || Date.now()}`;
  let shareCreatedAt = null;

  if (itemType === "artifact") {
    const slug = itemId.replace(/^artifact:/, "");
    const meta = readArtifactMeta(slug);
    if (!meta) {
      return res.status(404).json({ statusCode: 404, message: "未找到该网页作品" });
    }
    visibility = normalizeArtifactAccess(meta.access, "private");
    if (visibility === "private" && !isArtifactOwner(user, meta.owner)) {
      return res.status(403).json({ statusCode: 403, message: "无权为此私密网页发送通知" });
    }
    itemName = meta.title || slug;
    notifTitle = `${user.displayName} 分享了「${itemName}」`;
    notifBody = `网页应用 · ${formatBytesShort(meta.totalBytes || 0)} · 点击预览`;
    targetUrl = `/a/${encodeURIComponent(slug)}/`;
    notifTag = `fh-artifact-${slug}`;
  } else if (itemType === "album") {
    if (!NOTIF_UUID_RE.test(itemId)) {
      return res.status(400).json({ statusCode: 400, error: "invalid_album_id", message: "无效的相册 ID" });
    }
    const row = getUserImmichKeyRow(user);
    if (!row) {
      return res.status(403).json({ statusCode: 403, error: "immich_not_linked", message: "当前账号尚未绑定云相册，无法发送相册通知" });
    }
    let album;
    try {
      album = await fetchImmichJson(`${IMMICH_INTERNAL_URL}/api/albums/${itemId}`, row.api_key, undefined, 15000, 16 * 1024 * 1024);
    } catch (err) {
      if (err && err.code === "IMMICH_NOT_FOUND") {
        return res.status(404).json({ statusCode: 404, error: "album_not_found", message: "相册不存在或无权访问" });
      }
      if (err && err.code === "IMMICH_AUTH") {
        return res.status(403).json({ statusCode: 403, error: "album_forbidden", message: "无权访问该相册" });
      }
      return res.status(502).json({ statusCode: 502, error: "immich_album_failed", message: "验证相册权限失败，请稍后重试" });
    }
    const expectedOwner = String(row.immich_user_id || "").trim();
    const own = parseAlbumOwnership(album, expectedOwner);
    if (!own.isMember) {
      return res.status(403).json({ statusCode: 403, error: "album_forbidden", message: "无权访问该相册" });
    }

    const recipientSet = new Set([user.id]);
    if (body.visibility !== "private") {
      const allowedImmichIds = new Set();
      if (own.ownerId) allowedImmichIds.add(own.ownerId);
      for (const m of own.members) {
        if (m && m.userId) allowedImmichIds.add(m.userId);
      }
      if (allowedImmichIds.size > 0) {
        const boundRows = hubDb
          .prepare("SELECT pingvin_user_id, immich_user_id FROM immich_backup_keys WHERE pingvin_user_id IS NOT NULL")
          .all();
        for (const br of boundRows) {
          if (br && br.pingvin_user_id && allowedImmichIds.has(String(br.immich_user_id || "").trim())) {
            recipientSet.add(String(br.pingvin_user_id).trim());
          }
        }
      }
    }
    explicitRecipientUserIds = Array.from(recipientSet);
    visibility = explicitRecipientUserIds.length > 1 ? "family" : "private";
    itemName = String(body.title || (album && album.albumName) || "云相册").trim().slice(0, 80) || "云相册";
    notifTitle = `${user.displayName} 更新了相册「${itemName}」`;
    notifBody = String(body.body || "点击查看云相册内容").trim().slice(0, 160) || "点击查看云相册内容";
    targetUrl = `/#tab=photos&sub=albums&album=${encodeURIComponent(itemId)}`;
    notifTag = `fh-album-${itemId}`;
  } else if (itemType === "photos" || itemType === "system") {
    if (!user.isAdmin) {
      return res.status(403).json({ statusCode: 403, error: "admin_required", message: "仅管理员可发送系统或云相册广播通知" });
    }
    visibility = body.visibility === "family" ? "family" : "private";
    notifTitle = String(body.title || (itemType === "photos" ? "云相册动态" : `${CANONICAL_APP_NAME} 通知`)).trim().slice(0, 80);
    notifBody = String(body.body || "点击查看详情").trim().slice(0, 160);
    targetUrl = explicitTargetValidated || (itemType === "photos" ? "/#tab=photos" : "/#tab=store");
    notifTag = `fh-${itemType}-${itemId || Date.now()}`;
  } else if (itemType === "share") {
    const access = checkShareAccess(itemId, user);
    if (access.status !== 200) {
      return res.status(access.status).json({ statusCode: access.status, message: access.message });
    }
    visibility = access.visibility;
    shareCreatedAt = access.share ? normalizePingvinCreatedAt(access.share.createdAt) : null;
    const files = withPingvinDb((db) =>
      db.prepare("SELECT size FROM File WHERE shareId = ?").all(itemId)
    );
    const totalSize = files.reduce((acc, f) => acc + Number(f.size || 0), 0);
    itemName = access.share.name || itemId;
    notifTitle = `${user.displayName} 分享了「${itemName}」`;
    notifBody = `${files.length} 个文件 (${formatBytesShort(totalSize)}) · 点击查看`;
    targetUrl = `/s/${encodeURIComponent(itemId)}`;
    notifTag = `fh-share-${itemId}`;
  } else {
    return res.status(400).json({ statusCode: 400, error: "invalid_item_type", message: "不支持的通知类型" });
  }

  const targetCheck = validateNotificationTarget(targetUrl);
  if (!targetCheck.ok) {
    return res.status(400).json({
      statusCode: 400,
      error: "invalid_notification_target",
      reason: targetCheck.reason,
      message: "无效的通知跳转目标",
    });
  }
  const canonicalTarget = targetCheck.target;
  if (!shareCreatedAt) {
    const targetShareId = parseInboxTargetResource(canonicalTarget).shareId;
    if (targetShareId) {
      const targetShareAccess = checkShareAccess(targetShareId, user);
      if (targetShareAccess && targetShareAccess.status === 200 && targetShareAccess.share) {
        shareCreatedAt = normalizePingvinCreatedAt(targetShareAccess.share.createdAt) || null;
      }
    }
  }

  // Permission-aligned target device selection (never notify the sending device itself)
  let targetDevices;
  if (Array.isArray(explicitRecipientUserIds)) {
    if (explicitRecipientUserIds.length === 0) {
      targetDevices = [];
    } else {
      const placeholders = explicitRecipientUserIds.map(() => "?").join(", ");
      targetDevices = hubDb
        .prepare(
          `SELECT device_id, user_id, platform, device_name, subscription_json, COALESCE(generation, 1) AS generation, registration_id FROM notification_devices WHERE enabled = 1 AND user_id IN (${placeholders}) AND device_id != ?`
        )
        .all(...explicitRecipientUserIds, senderDeviceId);
    }
  } else if (visibility === "private") {
    targetDevices = hubDb
      .prepare(
        "SELECT device_id, user_id, platform, device_name, subscription_json, COALESCE(generation, 1) AS generation, registration_id FROM notification_devices WHERE enabled = 1 AND user_id = ? AND device_id != ?"
      )
      .all(user.id, senderDeviceId);
  } else {
    targetDevices = hubDb
      .prepare(
        "SELECT device_id, user_id, platform, device_name, subscription_json, COALESCE(generation, 1) AS generation, registration_id FROM notification_devices WHERE enabled = 1 AND device_id != ?"
      )
      .all(senderDeviceId);
  }

  const payload = {
    title: notifTitle,
    body: notifBody,
    url: canonicalTarget,
    target: canonicalTarget,
    tag: notifTag,
  };

  // Record in-app notification inbox for eligible users (scoped by verified access or visibility)
  let inboxRecipients = [user.id];
  if (Array.isArray(explicitRecipientUserIds)) {
    inboxRecipients = explicitRecipientUserIds;
  } else if (visibility !== "private") {
    try {
      const allUsers = withPingvinDb((db) => db.prepare("SELECT id FROM User").all());
      inboxRecipients = allUsers.map((u) => u.id);
    } catch {
      inboxRecipients = [user.id];
    }
  }
  recordNotificationInbox(inboxRecipients, {
    senderUserId: user.id,
    visibility,
    itemType,
    itemId,
    title: notifTitle,
    body: notifBody,
    target: canonicalTarget,
    tag: notifTag,
    createdAt: Date.now(),
    shareCreatedAt,
  });

  const stats = await deliverNotificationToDevices(targetDevices, user.id, payload);
  return res.json({
    ok: true,
    visibility,
    target: canonicalTarget,
    ...stats,
  });
});

app.post("/api/family/notifications/test", async (req, res) => {
  res.set("Cache-Control", "no-store");
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录" });
  }
  const deviceId = String((req.body && req.body.deviceId) || "").trim();
  if (!DEVICE_ID_RE.test(deviceId)) {
    return res.status(400).json({ statusCode: 400, message: "缺少有效的设备 ID" });
  }
  const rawTestTarget =
    req.body && req.body.target !== undefined
      ? req.body.target
      : req.body && req.body.url !== undefined
      ? req.body.url
      : "/?tab=mine";
  const targetCheck = validateNotificationTarget(rawTestTarget);
  if (!targetCheck.ok) {
    return res.status(400).json({
      statusCode: 400,
      error: "invalid_notification_target",
      reason: targetCheck.reason,
      message: "无效的通知跳转目标",
    });
  }
  const canonicalTarget = targetCheck.target;

  const dev = hubDb
    .prepare(
      "SELECT device_id, user_id, platform, device_name, subscription_json, COALESCE(generation, 1) AS generation, registration_id FROM notification_devices WHERE device_id = ? AND user_id = ? AND enabled = 1"
    )
    .get(deviceId, user.id);
  if (!dev) {
    return res.status(404).json({ statusCode: 404, message: "当前设备尚未开启通知" });
  }
  const tag = `fh-test-${Date.now()}`;
  const title = `${CANONICAL_APP_NAME} 测试通知`;
  const bodyText = `已向 ${dev.device_name} 发送系统原生通知，一切正常`;
  let testShareCreatedAt = null;
  const testTargetShareId = parseInboxTargetResource(canonicalTarget).shareId;
  if (testTargetShareId) {
    const targetShareAccess = checkShareAccess(testTargetShareId, user);
    if (targetShareAccess && targetShareAccess.status === 200 && targetShareAccess.share) {
      testShareCreatedAt = normalizePingvinCreatedAt(targetShareAccess.share.createdAt) || null;
    }
  }
  recordNotificationInbox([user.id], {
    senderUserId: user.id,
    visibility: "private",
    itemType: "system",
    itemId: deviceId,
    title,
    body: bodyText,
    target: canonicalTarget,
    tag,
    createdAt: Date.now(),
    shareCreatedAt: testShareCreatedAt,
  });
  const stats = await deliverNotificationToDevices([dev], user.id, {
    title,
    body: bodyText,
    url: canonicalTarget,
    target: canonicalTarget,
    tag,
  });
  return res.json({ ok: true, target: canonicalTarget, ...stats });
});

function parseInboxTargetResource(safeTarget) {
  const out = { shareId: "", artifactSlug: "", albumId: "" };
  if (typeof safeTarget !== "string" || !safeTarget.startsWith("/")) return out;
  try {
    const u = new URL(safeTarget, "http://localhost");
    const decodedPath = decodeURIComponent(u.pathname || "/");
    const shareMatch = decodedPath.match(/^\/(?:s|share)\/([^/]+)\/?$/);
    if (shareMatch) {
      out.shareId = shareMatch[1];
      return out;
    }
    const artMatch = decodedPath.match(/^\/a\/([^/]+)(?:\/.*)?$/);
    if (artMatch) {
      out.artifactSlug = artMatch[1];
      return out;
    }
    const rawHash = String(u.hash || "").replace(/^#/, "");
    const hashParams = new URLSearchParams(rawHash);
    const albumFromHash = hashParams.get("album") || u.searchParams.get("album") || "";
    if (albumFromHash && NOTIF_UUID_RE.test(albumFromHash)) {
      out.albumId = albumFromHash;
    }
  } catch {}
  return out;
}

app.get("/api/family/notifications/inbox", async (req, res) => {
  res.set("Cache-Control", "no-store");
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录" });
  }
  const limit = Math.min(50, Math.max(1, parseInt(String(req.query.limit || "20"), 10) || 20));
  const rows = hubDb
    .prepare(
      "SELECT id, recipient_user_id, sender_user_id, visibility, item_type, item_id, title, body, target, tag, created_at, share_created_at FROM notification_inbox WHERE recipient_user_id = ? ORDER BY id DESC LIMIT 500"
    )
    .all(user.id);

  const shareAccessCache = new Map();
  const artifactAccessCache = new Map();
  const albumAccessCache = new Map();
  let immichRowLoaded = false;
  let immichRow = null;

  const getCachedShareAccess = (shareId) => {
    if (!shareAccessCache.has(shareId)) {
      shareAccessCache.set(shareId, checkShareAccess(shareId, user));
    }
    return shareAccessCache.get(shareId);
  };

  const getCachedArtifactAccess = (slug) => {
    if (!artifactAccessCache.has(slug)) {
      const meta = readArtifactMeta(slug);
      if (!meta) {
        artifactAccessCache.set(slug, { allowed: false, visibility: "private" });
      } else {
        const latestVis = normalizeArtifactAccess(meta.access, "private");
        const allowed = latestVis !== "private" || isArtifactOwner(user, meta.owner);
        artifactAccessCache.set(slug, { allowed, visibility: latestVis });
      }
    }
    return artifactAccessCache.get(slug);
  };

  const getCachedAlbumAccess = async (albumId) => {
    if (!albumAccessCache.has(albumId)) {
      if (!immichRowLoaded) {
        immichRowLoaded = true;
        immichRow = getUserImmichKeyRow(user);
      }
      if (!immichRow || !immichRow.api_key) {
        albumAccessCache.set(albumId, false);
      } else {
        try {
          const album = await fetchImmichJson(
            `${IMMICH_INTERNAL_URL}/api/albums/${encodeURIComponent(albumId)}`,
            immichRow.api_key,
            undefined,
            5000,
            16 * 1024 * 1024
          );
          const expectedOwner = String(immichRow.immich_user_id || "").trim();
          const own = parseAlbumOwnership(album, expectedOwner);
          albumAccessCache.set(albumId, Boolean(own && own.isMember));
        } catch {
          albumAccessCache.set(albumId, false);
        }
      }
    }
    return albumAccessCache.get(albumId);
  };

  const authorizedItems = [];
  for (const r of rows) {
    const safeTarget = normalizeNotificationTarget(r.target, "/");
    const targetRes = parseInboxTargetResource(safeTarget);
    let effectiveVisibility = VALID_VISIBILITIES.has(r.visibility) ? r.visibility : "private";
    let allowed = true;

    // 1. Re-verify underlying share visibility, existence, expiration, and generation
    if (r.item_type === "share" || targetRes.shareId) {
      const primaryShareId =
        r.item_type === "share" ? String(r.item_id || targetRes.shareId || "").trim() : targetRes.shareId;
      if (!primaryShareId) {
        allowed = false;
      } else {
        const shareIdsToVerify = [primaryShareId];
        if (targetRes.shareId && targetRes.shareId !== primaryShareId) {
          shareIdsToVerify.push(targetRes.shareId);
        }
        for (const sid of shareIdsToVerify) {
          const access = getCachedShareAccess(sid);
          if (!access || access.status !== 200) {
            allowed = false;
            break;
          }
          if (sid === primaryShareId) {
            // Fail closed on missing or mismatched generation proof: legacy rows migrated with
            // share_created_at = NULL cannot prove they belong to a reused short link's live share.
            const expectedCreatedAt = r.share_created_at ? normalizePingvinCreatedAt(r.share_created_at) : "";
            const liveCreatedAt = access.share ? normalizePingvinCreatedAt(access.share.createdAt) : "";
            if (!expectedCreatedAt || !liveCreatedAt || expectedCreatedAt !== liveCreatedAt) {
              allowed = false;
              break;
            }
            if (r.item_type === "share") {
              effectiveVisibility = access.visibility || "private";
            }
          }
        }
      }
    }
    if (!allowed) continue;

    // 2. Re-verify underlying artifact visibility & existence
    if (r.item_type === "artifact" || targetRes.artifactSlug) {
      const primarySlug =
        r.item_type === "artifact"
          ? String(r.item_id || targetRes.artifactSlug || "").replace(/^artifact:/, "").trim()
          : targetRes.artifactSlug;
      if (!primarySlug) {
        allowed = false;
      } else {
        const slugsToVerify = [primarySlug];
        if (targetRes.artifactSlug && targetRes.artifactSlug !== primarySlug) {
          slugsToVerify.push(targetRes.artifactSlug);
        }
        for (const slug of slugsToVerify) {
          const artCheck = getCachedArtifactAccess(slug);
          if (!artCheck || !artCheck.allowed) {
            allowed = false;
            break;
          }
          if (slug === primarySlug && r.item_type === "artifact") {
            effectiveVisibility = artCheck.visibility;
          }
        }
      }
    }
    if (!allowed) continue;

    // 3. Re-verify underlying Immich album membership & existence
    if (r.item_type === "album" || targetRes.albumId) {
      const primaryAlbumId =
        r.item_type === "album" ? String(r.item_id || targetRes.albumId || "").trim() : targetRes.albumId;
      if (!primaryAlbumId || !NOTIF_UUID_RE.test(primaryAlbumId)) {
        allowed = false;
      } else {
        const albumIdsToVerify = [primaryAlbumId];
        if (targetRes.albumId && targetRes.albumId !== primaryAlbumId) {
          albumIdsToVerify.push(targetRes.albumId);
        }
        for (const aid of albumIdsToVerify) {
          if (!NOTIF_UUID_RE.test(aid) || !(await getCachedAlbumAccess(aid))) {
            allowed = false;
            break;
          }
        }
      }
    }
    if (!allowed) continue;

    authorizedItems.push({
      id: Number(r.id),
      itemType: r.item_type,
      itemId: r.item_id,
      visibility: effectiveVisibility,
      title: r.title,
      body: r.body,
      target: safeTarget,
      url: safeTarget,
      tag: r.tag,
      createdAt: Number(r.created_at),
    });
  }

  return res.json({
    items: authorizedItems.slice(0, limit),
    total: authorizedItems.length,
  });
});

app.get("/api/family/notifications/poll", (req, res) => {
  res.set("Cache-Control", "no-store");
  const dev = authenticateDeviceToken(req);
  if (!dev) {
    return res.status(401).json({ statusCode: 401, error: "device_auth_required", message: "设备鉴权失败" });
  }
  const now = Date.now();
  hubDb.prepare("UPDATE notification_devices SET last_seen_at = ? WHERE device_id = ?").run(now, dev.device_id);
  const sinceId = Math.max(0, parseInt(String(req.query.sinceId || "0"), 10) || 0);
  const rows = hubDb
    .prepare(
      "SELECT id, title, body, url, tag, created_at FROM notification_events WHERE target_device_id = ? AND registration_id = ? AND id > ? ORDER BY id ASC LIMIT 25"
    )
    .all(dev.device_id, dev.registration_id, sinceId);
  if (rows.length > 0) {
    const maxId = Number(rows[rows.length - 1].id);
    hubDb
      .prepare("UPDATE notification_events SET delivered_at = COALESCE(delivered_at, ?) WHERE target_device_id = ? AND registration_id = ? AND id <= ?")
      .run(now, dev.device_id, dev.registration_id, maxId);
  }
  return res.json({
    events: rows.map((r) => {
      const safeTarget = normalizeNotificationTarget(r.url, "/");
      return {
        id: Number(r.id),
        title: r.title,
        body: r.body,
        url: safeTarget,
        target: safeTarget,
        tag: r.tag,
        createdAt: Number(r.created_at),
      };
    }),
  });
});

app.get("/api/family/notifications/stream", (req, res) => {
  const dev = authenticateDeviceToken(req);
  if (!dev) {
    return res.status(401).json({ statusCode: 401, error: "device_auth_required", message: "设备鉴权失败" });
  }
  const now = Date.now();
  hubDb.prepare("UPDATE notification_devices SET last_seen_at = ? WHERE device_id = ?").run(now, dev.device_id);

  res.status(200);
  res.set({
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  if (typeof res.flushHeaders === "function") res.flushHeaders();
  res.write(`: connected\n\n`);

  const sinceRaw = req.headers["last-event-id"] || req.query.sinceId || "0";
  const sinceId = Math.max(0, parseInt(String(sinceRaw), 10) || 0);
  const missed = hubDb
    .prepare(
      "SELECT id, title, body, url, tag, created_at FROM notification_events WHERE target_device_id = ? AND registration_id = ? AND id > ? ORDER BY id ASC LIMIT 25"
    )
    .all(dev.device_id, dev.registration_id, sinceId);
  for (const r of missed) {
    const safeTarget = normalizeNotificationTarget(r.url, "/");
    const data = JSON.stringify({
      id: Number(r.id),
      title: r.title,
      body: r.body,
      url: safeTarget,
      target: safeTarget,
      tag: r.tag,
      createdAt: Number(r.created_at),
    });
    res.write(`id: ${r.id}\nevent: notification\ndata: ${data}\n\n`);
    hubDb
      .prepare("UPDATE notification_events SET delivered_at = COALESCE(delivered_at, ?) WHERE id = ?")
      .run(now, r.id);
  }

  if (!sseClients.has(dev.device_id)) {
    sseClients.set(dev.device_id, new Set());
  }
  const clientEntry = { res, registrationId: dev.registration_id, generation: Number(dev.generation || 1), pingTimer: null };
  sseClients.get(dev.device_id).add(clientEntry);

  const pingTimer = setInterval(() => {
    try {
      res.write(`: ping ${Date.now()}\n\n`);
    } catch {
      clearInterval(pingTimer);
    }
  }, 25000);
  clientEntry.pingTimer = pingTimer;

  req.on("close", () => {
    clearInterval(pingTimer);
    const set = sseClients.get(dev.device_id);
    if (set) {
      set.delete(clientEntry);
      if (set.size === 0) sseClients.delete(dev.device_id);
    }
  });
});

const dropService = dropRelay.install(app, {
  db: () => hubDb,
  auth: getAuthUser,
  // 查不到才返回 null（账号确实不存在）；账号库暂时异常必须抛出 directory_unavailable（503），
  // 绝不冒充「账号不存在」——否则快捷指令密钥等会被误删
  lookupUser: (userId) => {
    let row;
    try {
      row = withPingvinDb((db) => db.prepare("SELECT id, username, email FROM User WHERE id = ?").get(String(userId)));
    } catch (err) {
      throw Object.assign(new Error("user directory unavailable"), { code: "directory_unavailable", status: 503, cause: err });
    }
    return row ? { id: row.id, displayName: formatDisplayName(row) } : null;
  },
  listUsers: () =>
    withPingvinDb((db) => db.prepare("SELECT id, username, email FROM User").all()).map((row) => ({
      id: row.id,
      displayName: formatDisplayName(row),
    })),
  wrap: asyncHandler,
  env: process.env,
  hubDbPath: HUB_DB_PATH,
  appName: CANONICAL_APP_NAME,
  locale: DEFAULT_LOCALE,
  assetVer: ASSET_VER,
  iconHref: BRAND_ICON_CONFIG.url,
});

// 桌面端配对成功后下发的会话与网页 / App 登录同构（同一 JWT 与 access_token Cookie），HttpOnly 防脚本读取
function issueDesktopSession(req, res, userId) {
  const cfg = getPingvinRuntimeConfig();
  const user = withPingvinDb((db) =>
    db.prepare("SELECT id, username, email, isAdmin, typeof(isAdmin) AS isAdminType FROM User WHERE id = ?").get(String(userId || ""))
  );
  if (!user || !cfg.jwtSecret) return null;
  const accessToken = jwt.sign(
    {
      sub: user.id,
      email: user.email,
      isAdmin: isCanonicalSqliteAdmin(user.isAdmin, user.isAdminType),
      desktopApp: true,
    },
    cfg.jwtSecret,
    { expiresIn: "30d" }
  );
  res.cookie("access_token", accessToken, {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: isHttpsRequest(req),
    maxAge: 1000 * 60 * 60 * 24 * 30,
  });
  return { id: user.id, name: formatDisplayName(user), email: user.email || "" };
}

const desktopAuthService = desktopAuth.install(app, {
  db: () => hubDb,
  auth: getAuthUser,
  issueSession: issueDesktopSession,
  wrap: asyncHandler,
  appName: CANONICAL_APP_NAME,
});

app.get(["/", "/family", "/family/*", "/store", "/store/*"], (req, res) => {
  res.set("Cache-Control", "no-cache, no-store");
  const user = getAuthUser(req);

  // If this OAuth login was started by the Android App via Chrome Custom Tabs, hand off a one-time code!
  if (req.cookies && req.cookies.family_mobile_auth === "1" && user) {
    res.clearCookie("family_mobile_auth", { path: "/" });
    hubDb.prepare("DELETE FROM mobile_auth_codes WHERE expires_at < ?").run(Date.now());
    const code = crypto.randomBytes(32).toString("hex");
    hubDb
      .prepare("INSERT INTO mobile_auth_codes (code, user_id, expires_at) VALUES (?, ?, ?)")
      .run(code, user.id, Date.now() + 60 * 1000);
    return res.type("html").send(renderMobileHandoffPage(code));
  }

  // Never redirect based on origin-wide cookies (prevents cross-tab/cross-account target disclosure).
  // Clear any legacy return cookies and hand the single-use opaque auth flow nonce to the initiating tab's BOOT shell.
  if (req.cookies && (req.cookies.family_return_to || req.cookies.family_return_attempt)) {
    res.clearCookie("family_return_to", { path: "/" });
    res.clearCookie("family_return_attempt", { path: "/" });
  }
  let authFlowId = null;
  let mobileAuthCompleted = false;
  if (user && req.path === "/") {
    const rawFlow = req.cookies && typeof req.cookies.family_auth_flow === "string" ? req.cookies.family_auth_flow.trim() : "";
    if (req.cookies && req.cookies.family_auth_flow !== undefined) {
      res.clearCookie("family_auth_flow", { path: "/" });
    }
    if (rawFlow && AUTH_FLOW_ID_RE.test(rawFlow)) {
      authFlowId = rawFlow;
    }
    if (req.cookies && req.cookies.family_mobile_login_done !== undefined) {
      const doneUserId = String(req.cookies.family_mobile_login_done || "");
      res.clearCookie("family_mobile_login_done", { path: "/" });
      if (doneUserId && doneUserId === String(user.id)) {
        mobileAuthCompleted = true;
      }
    }
  }
  return res.type("html").send(
    renderHtmlShell({
      title: `${CANONICAL_APP_NAME} · 家庭共享广场`,
      mode: "hub",
      shareId: null,
      authFlowId,
      mobileAuthCompleted,
    })
  );
});

app.get(["/s/:id", "/share/:id"], (req, res) => {
  res.set("Cache-Control", "no-cache, no-store");
  const shareId = String(req.params.id || "");
  if (!SHARE_ID_RE.test(shareId)) {
    return res.status(404).type("text/plain; charset=utf-8").send("Not Found");
  }
  return res
    .type("html")
    .send(renderHtmlShell({ title: `${CANONICAL_APP_NAME} · 分享详情`, mode: "share", shareId }));
});

app.use((err, _req, res, _next) => {
  if (res.headersSent) {
    if (!res.writableEnded) res.destroy();
    return;
  }
  res.set("Cache-Control", "private, no-store");
  res.set("Vary", "Cookie");
  if (err && err.type === "entity.parse.failed") {
    return res.status(400).json({ statusCode: 400, error: "invalid_json", message: "请求格式错误" });
  }
  if (
    err instanceof URIError ||
    (err && err.name === "URIError" && (err.status === 400 || err.statusCode === 400))
  ) {
    return res.status(400).json({ statusCode: 400, error: "invalid_uri", message: "无效的请求路径" });
  }
  console.error("Unhandled route error:", err && err.message ? err.message : err);
  return res.status(500).json({ statusCode: 500, error: "internal_error", message: "服务内部错误" });
});

if (process.argv.includes("--check-immich-bindings")) {
  if (String(process.env.ENABLE_IMMICH || "").trim().toLowerCase() === "false" && !process.argv.includes("--force")) {
    console.log("[check-immich-bindings] SKIP: ENABLE_IMMICH=false");
    process.exitCode = 0;
  } else {
  const dryRun = process.argv.includes("--dry-run");
  (async () => {
    if (dryRun) {
      const check = await checkImmichBindingsDryRun();
      if (!check.ok) {
        for (const msg of check.errors) console.error(`[check-immich-bindings] FAIL: ${msg}`);
        process.exitCode = 1;
        return;
      }
      console.log(
        `[check-immich-bindings] OK (dry-run): all immich_backup_keys rows are bound and verified with user.read (${check.migratedCount || 0} pending migration).`
      );
      process.exitCode = 0;
      return;
    }
    initHubDb();
    const mig = runExplicitImmichKeyMigrations();
    const allRows = hubDb
      .prepare("SELECT login_email, pingvin_user_id, immich_user_id, immich_email, api_key FROM immich_backup_keys")
      .all();
    const scopeErrors = allRows.length > 0 ? await verifyAllImmichKeysUserRead(allRows) : [];
    for (const msg of scopeErrors) console.error(`[check-immich-bindings] FAIL: ${msg}`);
    if (mig.errors.length > 0 || mig.unboundCount > 0 || scopeErrors.length > 0) {
      console.error(
        `[check-immich-bindings] FAIL: ${mig.unboundCount} unbound row(s), ${mig.errors.length} binding error(s), ${scopeErrors.length} user.read prerequisite error(s).`
      );
      process.exitCode = 1;
      return;
    }
    console.log("[check-immich-bindings] OK: all immich_backup_keys rows are bound and verified with user.read.");
    process.exitCode = 0;
  })().catch((err) => {
    console.error(`[check-immich-bindings] FAIL: ${err && err.message ? err.message : String(err)}`);
    process.exitCode = 1;
  });
  }
} else {
  initHubDb();
  dropService.start();
  desktopAuthService.start();
  seedInitialShares();
  backfillShareVisibilityGenerations();
  if (IMMICH_ENABLED) {
    runExplicitImmichKeyMigrations();
    photoPicker = vision.createPicker(hubDb, reviewBackground);
    if (process.env.NODE_ENV !== 'test' && process.env.DISABLE_BG_SWEEPER !== '1') photoPicker.start();
  }

  const server = app.listen(PORT, "0.0.0.0", () => {
    console.log(`${CANONICAL_APP_NAME} listening on :${PORT} (immich=${IMMICH_ENABLED}, artifacts=${ARTIFACT_HOST_ENABLED})`);
  });

  let shuttingDown = false;
  let hubDbClosed = false;
  function closeHubDbSafely() {
    if (hubDbClosed) return;
    hubDbClosed = true;
    if (hubDb) {
      try {
        hubDb.close();
      } catch (err) {
        console.error("[shutdown] Failed to close SQLite:", err && err.message ? err.message : err);
      }
      hubDb = null;
    }
  }

  function gracefulShutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    const rawTimeout = Number(process.env.GRACEFUL_SHUTDOWN_TIMEOUT_MS);
    const timeoutMs =
      Number.isFinite(rawTimeout) && rawTimeout >= 200 && rawTimeout <= 30000 ? rawTimeout : 3500;
    console.log(`[shutdown] Received ${signal}, closing HTTP server (timeout=${timeoutMs}ms)...`);

    photoPicker?.stop();
    dropService.stop();
    if (autoAddTimer) {
      clearInterval(autoAddTimer);
      autoAddTimer = null;
    }
    for (const set of sseClients.values()) {
      for (const entry of set) {
        if (entry.pingTimer) {
          clearInterval(entry.pingTimer);
          entry.pingTimer = null;
        }
        try {
          entry.res.end();
        } catch {}
      }
    }
    sseClients.clear();

    let finished = false;
    const finalize = (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(forceTimer);
      closeHubDbSafely();
      process.exit(code);
    };

    const forceTimer = setTimeout(() => {
      console.warn(`[shutdown] Drain timeout (${timeoutMs}ms) reached, forcing remaining connections closed`);
      try {
        if (typeof server.closeAllConnections === "function") {
          server.closeAllConnections();
        }
      } catch {}
      finalize(0);
    }, timeoutMs);

    try {
      server.close((err) => {
        if (err) {
          console.error("[shutdown] HTTP server close error:", err && err.message ? err.message : err);
          finalize(1);
          return;
        }
        console.log("[shutdown] HTTP server drained cleanly");
        finalize(0);
      });
      if (typeof server.closeIdleConnections === "function") {
        server.closeIdleConnections();
      }
    } catch (err) {
      console.error("[shutdown] Unexpected error while closing server:", err && err.message ? err.message : err);
      finalize(1);
    }
  }

  process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
  process.on("SIGINT", () => gracefulShutdown("SIGINT"));
}
