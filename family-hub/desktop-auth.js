"use strict";

// 桌面客户端「浏览器一键登录」（PKCE S256 配对）：Windows 原生客户端与未来完整桌面端共用，全程零手动令牌。
// 1) 客户端 POST /api/desktop/auth/start 携带 codeChallenge，拿到 5 分钟内有效的一次性 pairId 与确认页地址；
// 2) 用户在已登录 Orange Hub 的浏览器打开 /desktop-auth?pair=…，只需点「允许登录」或「取消」（同源 + 一次性表单令牌）；
// 3) 客户端 POST /api/desktop/auth/poll 携带 codeVerifier，校验 base64url(sha256(verifier)) === challenge 且已允许后，
//    一次性消费配对并通过标准 Set-Cookie 下发 Orange Hub 登录会话（与网页登录同一会话，天然可调用全部 API）。
const crypto = require("node:crypto");

const PAIR_TTL_MS = 5 * 60 * 1000;
const PAIR_RETAIN_MS = 10 * 60 * 1000;
const MAX_PENDING_TOTAL = 500;
const MAX_PENDING_PER_IP = 20;
const POLL_INTERVAL_MS = 2000;
const RETURN_COOKIE = "family_desktop_pair";
// 与 server.js 的标准网页登录 flow 记号同名：/desktop-auth/login 用自己的一次性 nonce 发起登录，回到 "/" 时只认这一个
const AUTH_FLOW_COOKIE = "family_auth_flow";
const PROVIDER_RE = /^[a-z][a-z0-9-]{1,31}$/;

const PAIR_ID_RE = /^[A-Za-z0-9_-]{43}$/;
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const CSRF_RE = /^[A-Za-z0-9_-]{43}$/;
const PLATFORMS = new Map([
  ["windows", "Windows 电脑"],
  ["mac", "Mac"],
  ["linux", "Linux 电脑"],
  ["android", "Android 设备"],
  ["ios", "iOS 设备"],
  ["other", "桌面客户端"],
]);

function base64url(buf) {
  return Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomToken() {
  return base64url(crypto.randomBytes(32));
}

// RFC 7636 S256：base64url(sha256(ascii(code_verifier)))
function s256(verifier) {
  return base64url(crypto.createHash("sha256").update(String(verifier), "ascii").digest());
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function cleanLabel(raw, max = 40) {
  return String(raw == null ? "" : raw)
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function escHtml(v) {
  return String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function getHeader(req, name) {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v == null ? "" : String(v);
}

function requestHost(req) {
  return (getHeader(req, "x-forwarded-host") || getHeader(req, "host")).split(",")[0].trim().toLowerCase();
}

function clientIp(req) {
  const xff = getHeader(req, "x-forwarded-for").split(",")[0].trim();
  return xff || (req.socket && req.socket.remoteAddress) || "";
}

function hashIp(ip) {
  return ip ? crypto.createHash("sha256").update(`desktop-auth:${ip}`).digest("hex").slice(0, 32) : "";
}

// 非浏览器客户端不带 Origin，放行；带了就必须同源
function originAllowed(req) {
  const origin = getHeader(req, "origin");
  if (!origin) return true;
  try {
    const host = requestHost(req);
    return Boolean(host) && new URL(origin).host.toLowerCase() === host;
  } catch (_e) {
    return false;
  }
}

// 确认页表单提交：必须是浏览器发起的同源请求（Origin 必须存在且同源，Sec-Fetch-Site 若存在必须 same-origin）
function strictSameOrigin(req) {
  const origin = getHeader(req, "origin");
  if (!origin || !originAllowed(req)) return false;
  const site = getHeader(req, "sec-fetch-site").toLowerCase();
  return !site || site === "same-origin";
}

async function readSmallForm(req, maxBytes = 4096) {
  if (req.body && typeof req.body === "object" && Object.keys(req.body).length) return req.body;
  const ctype = getHeader(req, "content-type").toLowerCase();
  if (!ctype.startsWith("application/x-www-form-urlencoded")) return {};
  let raw = "";
  for await (const chunk of req) {
    raw += chunk.toString("utf8");
    if (raw.length > maxBytes) return {};
  }
  const out = {};
  for (const [k, v] of new URLSearchParams(raw)) if (!(k in out)) out[k] = v;
  return out;
}

function install(app, deps) {
  const getDb = deps.db;
  const getAuthUser = deps.auth;
  const issueSession = deps.issueSession;
  const wrap = deps.wrap;
  const appName = String(deps.appName || "Orange Hub");
  const isHttps = typeof deps.isHttps === "function" ? deps.isHttps : () => false;
  const loginProviders = () => {
    try {
      const list = typeof deps.loginProviders === "function" ? deps.loginProviders() : [];
      return Array.isArray(list) ? list.filter((p) => PROVIDER_RE.test(String(p))) : [];
    } catch (_e) {
      return [];
    }
  };
  let started = false;

  function db() {
    const d = getDb();
    if (!d || !started) throw Object.assign(new Error("desktop auth store not ready"), { status: 503 });
    return d;
  }

  function initSchema(d) {
    d.exec(`
      CREATE TABLE IF NOT EXISTS desktop_auth_pairs (
        pair_id TEXT PRIMARY KEY,
        code_challenge TEXT NOT NULL,
        device_name TEXT NOT NULL,
        platform TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'consumed')),
        user_id TEXT,
        csrf_token TEXT NOT NULL,
        initiator_ip TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        decided_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_desktop_auth_pairs_expires ON desktop_auth_pairs(expires_at);
    `);
  }

  function sweep(now = Date.now()) {
    return Number(db().prepare("DELETE FROM desktop_auth_pairs WHERE expires_at < ?").run(now - PAIR_RETAIN_MS).changes) || 0;
  }

  function getPair(pairId) {
    if (!PAIR_ID_RE.test(String(pairId || ""))) return null;
    return db().prepare("SELECT * FROM desktop_auth_pairs WHERE pair_id = ?").get(String(pairId)) || null;
  }

  // 对外状态：过期一律 expired（已消费的也视为过期，防重放）
  function publicStatus(row, now = Date.now()) {
    if (!row || row.status === "consumed") return "expired";
    if (row.status === "denied") return "denied";
    if (Number(row.expires_at) <= now) return "expired";
    return row.status;
  }

  function jsonError(res, status, error, message) {
    res.set("Cache-Control", "private, no-store");
    return res.status(status).json({ statusCode: status, error, message });
  }

  function returnCookieOpts(req) {
    return { path: "/", httpOnly: true, sameSite: "lax", secure: isHttps(req) };
  }

  app.use(["/api/desktop", "/desktop-auth"], (_req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    res.set("Vary", "Cookie");
    next();
  });

  app.post("/api/desktop/auth/start", (req, res) => {
    if (!originAllowed(req)) return jsonError(res, 403, "origin_mismatch", "请求来源不受信任");
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const method = body.codeChallengeMethod == null ? "S256" : String(body.codeChallengeMethod);
    if (method !== "S256") return jsonError(res, 400, "unsupported_challenge_method", "仅支持 S256");
    const challenge = typeof body.codeChallenge === "string" ? body.codeChallenge : "";
    if (!CHALLENGE_RE.test(challenge)) return jsonError(res, 400, "invalid_code_challenge", "codeChallenge 必须是 43 位 base64url（S256）");
    const rawPlatform = String(body.platform || "").trim().toLowerCase();
    const platform = PLATFORMS.has(rawPlatform) ? rawPlatform : "other";
    const deviceName = cleanLabel(body.deviceName) || PLATFORMS.get(platform);
    const now = Date.now();
    sweep(now);
    const ipHash = hashIp(clientIp(req));
    const pending = db().prepare("SELECT COUNT(*) AS n FROM desktop_auth_pairs WHERE status = 'pending' AND expires_at > ?").get(now);
    const mine = ipHash
      ? db().prepare("SELECT COUNT(*) AS n FROM desktop_auth_pairs WHERE status = 'pending' AND expires_at > ? AND initiator_ip = ?").get(now, ipHash)
      : { n: 0 };
    if (Number(pending.n) >= MAX_PENDING_TOTAL || Number(mine.n) >= MAX_PENDING_PER_IP) {
      return jsonError(res, 429, "too_many_pending", "登录请求过多，请稍后再试");
    }
    const pairId = randomToken();
    const expiresAt = now + PAIR_TTL_MS;
    db()
      .prepare(
        `INSERT INTO desktop_auth_pairs (pair_id, code_challenge, device_name, platform, status, csrf_token, initiator_ip, created_at, expires_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?)`
      )
      .run(pairId, challenge, deviceName, platform, randomToken(), ipHash, now, expiresAt);
    res.status(201).json({
      pairId,
      authorizeUrl: `/desktop-auth?pair=${encodeURIComponent(pairId)}`,
      expiresAt,
      pollIntervalMs: POLL_INTERVAL_MS,
    });
  });

  // ---------- 浏览器确认页 ----------
  function renderPage({ title, lines = [], tone = "", actions = "" }) {
    const body = lines.map((l) => `<p class="${l.cls || ""}">${escHtml(l.text)}</p>`).join("\n      ");
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="robots" content="noindex, nofollow" />
  <meta name="referrer" content="same-origin" />
  <meta name="color-scheme" content="light dark" />
  <title>${escHtml(title)} · ${escHtml(appName)}</title>
  <style>
    :root { --bg: #faf8f4; --card: #ffffff; --text: #0f172a; --muted: #64748b; --line: #e7e2d9; --primary: #ea580c; --warn: #b45309; }
    @media (prefers-color-scheme: dark) { :root { --bg: #16130f; --card: #211d18; --text: #f5f1ea; --muted: #a8a29e; --line: #3a332b; --warn: #f59e0b; } }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px 16px; background: var(--bg); color: var(--text);
      font: 15px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
    main { width: 100%; max-width: 400px; background: var(--card); border: 1px solid var(--line); border-radius: 20px; padding: 28px 24px 24px; }
    .brand { font-size: 13px; font-weight: 600; color: var(--primary); letter-spacing: .02em; margin: 0 0 12px; }
    h1 { font-size: 19px; line-height: 1.45; margin: 0 0 8px; overflow-wrap: anywhere; }
    p { margin: 0 0 6px; color: var(--muted); font-size: 13.5px; overflow-wrap: anywhere; }
    p.warn { color: var(--warn); }
    p.ok { color: var(--text); }
    .actions { display: flex; gap: 10px; margin-top: 20px; }
    .actions form { flex: 1; margin: 0; }
    .actions.stack { flex-direction: column; }
    button, a.btn { display: block; width: 100%; min-height: 44px; border-radius: 12px; font: inherit; font-weight: 600; cursor: pointer; text-align: center; text-decoration: none; line-height: 44px; padding: 0 12px; }
    .primary { background: var(--primary); color: #fff; border: 1px solid var(--primary); }
    .secondary { background: transparent; color: var(--text); border: 1px solid var(--line); }
    button:focus-visible, a.btn:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
  </style>
</head>
<body>
  <main class="${tone}">
    <p class="brand">${escHtml(appName)}</p>
    <h1>${escHtml(title)}</h1>
      ${body}
    ${actions}
  </main>
</body>
</html>`;
  }

  function sendPage(res, status, opts) {
    res.set("X-Frame-Options", "DENY");
    res.set("X-Content-Type-Options", "nosniff");
    // same-origin 而非 no-referrer：后者会让浏览器对表单提交发送 Origin: null，导致同源校验失败
    res.set("Referrer-Policy", "same-origin");
    res.set(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"
    );
    return res.status(status).type("html").send(renderPage(opts));
  }

  function expiredPage(res) {
    return sendPage(res, 410, {
      title: "登录请求已失效",
      lines: [{ text: "该请求已过期、已处理或不存在，请回到桌面端重新发起登录。" }],
    });
  }

  function confirmForms(row) {
    const hidden = `<input type="hidden" name="pair" value="${escHtml(row.pair_id)}" /><input type="hidden" name="csrf" value="${escHtml(row.csrf_token)}" />`;
    return `<div class="actions">
      <form method="post" action="/api/desktop/auth/deny">${hidden}<button type="submit" class="secondary">取消</button></form>
      <form method="post" action="/api/desktop/auth/approve">${hidden}<button type="submit" class="primary">允许登录</button></form>
    </div>`;
  }

  app.get("/desktop-auth", (req, res) => {
    const pairId = typeof req.query.pair === "string" ? req.query.pair : "";
    const row = getPair(pairId);
    if (!row || publicStatus(row) !== "pending") return expiredPage(res);
    const user = getAuthUser(req);
    if (!user) {
      // 只给入口、不写任何回跳记号：仅当用户从这里点「去登录」（/desktop-auth/login）时才登记本次登录的 flow nonce，
      // 其他标签页的普通登录永远不会被带到这里
      const base = `/desktop-auth/login?pair=${encodeURIComponent(row.pair_id)}`;
      const providers = loginProviders();
      const links = providers.length
        ? providers.map((p) => ({ href: `${base}&provider=${encodeURIComponent(p)}`, label: providers.length > 1 ? `用 ${providerLabel(p)} 登录` : "去登录" }))
        : [{ href: `${base}&mode=local`, label: "去登录" }];
      return sendPage(res, 200, {
        title: "请先登录 Orange Hub",
        lines: [{ text: `登录后将返回本页，确认是否允许「${row.device_name}」登录。` }],
        actions: `<div class="actions stack">${links.map((l) => `<a class="btn primary" href="${escHtml(l.href)}">${escHtml(l.label)}</a>`).join("")}</div>`,
      });
    }
    const lines = [
      { text: `将以「${user.displayName}」的身份登录，之后该设备可使用你的 Orange Hub 全部功能。`, cls: "ok" },
      { text: "只有在你刚刚亲自从这台电脑发起登录时才点「允许登录」。" },
    ];
    const ipHash = hashIp(clientIp(req));
    if (row.initiator_ip && ipHash && row.initiator_ip !== ipHash) {
      lines.push({ text: "注意：该登录请求来自与当前浏览器不同的网络。如果不是你本人发起，请点「取消」。", cls: "warn" });
    }
    return sendPage(res, 200, { title: `允许「${row.device_name}」登录 Orange Hub？`, lines, actions: confirmForms(row) });
  });

  function providerLabel(p) {
    return { microsoft: "Microsoft", google: "Google", github: "GitHub", discord: "Discord", oidc: "单点登录" }[p] || p;
  }

  // 从确认页发起登录：记下 pairId.nonce，并以同一 nonce 作为标准网页登录 flow；登录完成回到 "/" 时 nonce 对上才带回确认页
  app.get("/desktop-auth/login", (req, res) => {
    const row = getPair(typeof req.query.pair === "string" ? req.query.pair : "");
    if (!row || publicStatus(row) !== "pending") return expiredPage(res);
    const provider = typeof req.query.provider === "string" ? req.query.provider : "";
    const local = req.query.mode === "local";
    if (!local && !PROVIDER_RE.test(provider)) return expiredPage(res);
    const nonce = randomToken();
    res.cookie(RETURN_COOKIE, `${row.pair_id}.${nonce}`, Object.assign(returnCookieOpts(req), { maxAge: Math.max(1000, Number(row.expires_at) - Date.now()) }));
    const q = local ? "mode=local" : `provider=${encodeURIComponent(provider)}`;
    return res.redirect(302, `/api/family/auth/start?${q}&flow=${encodeURIComponent(nonce)}`);
  });

  function decide(decision) {
    return wrap(async (req, res) => {
      const form = await readSmallForm(req);
      const user = getAuthUser(req);
      if (!user) return sendPage(res, 401, { title: "请先登录 Orange Hub", lines: [{ text: "登录状态已失效，请重新打开桌面端发起登录。" }] });
      if (!strictSameOrigin(req)) return sendPage(res, 403, { title: "请求来源不受信任", lines: [{ text: "请直接在确认页面上点击按钮。" }] });
      const row = getPair(form.pair);
      if (!row || publicStatus(row) !== "pending") return expiredPage(res);
      if (!CSRF_RE.test(String(form.csrf || "")) || !safeEqual(form.csrf, row.csrf_token)) {
        return sendPage(res, 403, { title: "请求已失效", lines: [{ text: "请刷新确认页面后重试。" }] });
      }
      const now = Date.now();
      const r = db()
        .prepare("UPDATE desktop_auth_pairs SET status = ?, user_id = ?, decided_at = ? WHERE pair_id = ? AND status = 'pending' AND expires_at > ?")
        .run(decision, decision === "approved" ? user.id : null, now, row.pair_id, now);
      if (Number(r.changes) !== 1) return expiredPage(res);
      res.clearCookie(RETURN_COOKIE, returnCookieOpts(req));
      if (decision === "approved") {
        return sendPage(res, 200, {
          title: "已允许登录",
          lines: [{ text: `「${row.device_name}」即将完成登录，可以关闭本页并回到桌面端。`, cls: "ok" }],
        });
      }
      return sendPage(res, 200, { title: "已取消登录", lines: [{ text: `已拒绝「${row.device_name}」的登录请求，可以关闭本页。` }] });
    });
  }

  app.post("/api/desktop/auth/approve", decide("approved"));
  app.post("/api/desktop/auth/deny", decide("denied"));

  app.post("/api/desktop/auth/poll", (req, res) => {
    if (!originAllowed(req)) return jsonError(res, 403, "origin_mismatch", "请求来源不受信任");
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const pairId = typeof body.pairId === "string" ? body.pairId : "";
    const verifier = typeof body.codeVerifier === "string" ? body.codeVerifier : "";
    if (!PAIR_ID_RE.test(pairId)) return jsonError(res, 400, "invalid_pair", "pairId 无效");
    if (!VERIFIER_RE.test(verifier)) return jsonError(res, 400, "invalid_code_verifier", "codeVerifier 必须是 43-128 位 PKCE 字符");
    const row = getPair(pairId);
    if (!row) return res.json({ status: "expired" });
    // 先核验 PKCE，校验失败不透露配对状态、不消费
    if (!safeEqual(s256(verifier), row.code_challenge)) return jsonError(res, 400, "invalid_code_verifier", "codeVerifier 与 codeChallenge 不匹配");
    const status = publicStatus(row);
    if (status !== "approved") return res.json({ status });
    // 一次性消费：并发轮询只有一个能拿到会话
    const r = db()
      .prepare("UPDATE desktop_auth_pairs SET status = 'consumed' WHERE pair_id = ? AND status = 'approved' AND expires_at > ?")
      .run(pairId, Date.now());
    if (Number(r.changes) !== 1) return res.json({ status: "expired" });
    const user = issueSession(req, res, row.user_id);
    if (!user) return jsonError(res, 401, "user_unavailable", "该账号已不可用");
    return res.json({ status: "approved", user: { id: user.id, name: user.name, email: user.email || "" } });
  });

  app.use(["/api/desktop", "/desktop-auth"], (err, _req, res, next) => {
    if (res.headersSent) return next(err);
    if (err && err.type === "entity.parse.failed") return jsonError(res, 400, "invalid_json", "请求格式错误");
    if (err && err.status === 503) return jsonError(res, 503, "not_ready", "登录服务正在启动");
    return next(err);
  });

  return {
    start() {
      initSchema(getDb());
      started = true;
      sweep();
    },
    sweep,
    // 未登录打开确认页 → 去 "/" 登录 → 回到 "/" 时带回仍待确认的确认页；其余情况一律清掉记号
    // 只认「由 /desktop-auth/login 发起、flow nonce 一致」的那次登录；普通登录、其他标签页的 authFlowId 与移动端登录一律不碰
    pendingReturnPath(req, res) {
      const cookies = req.cookies || {};
      const raw = typeof cookies[RETURN_COOKIE] === "string" ? cookies[RETURN_COOKIE] : "";
      const flow = typeof cookies[AUTH_FLOW_COOKIE] === "string" ? cookies[AUTH_FLOW_COOKIE].trim() : "";
      const dot = raw.indexOf(".");
      if (!started || dot <= 0 || !flow) return null;
      const pairId = raw.slice(0, dot);
      const nonce = raw.slice(dot + 1);
      if (!CSRF_RE.test(nonce) || !safeEqual(nonce, flow)) return null;
      res.clearCookie(RETURN_COOKIE, returnCookieOpts(req));
      res.clearCookie(AUTH_FLOW_COOKIE, { path: "/" });
      const row = getPair(pairId);
      return row && publicStatus(row) === "pending" ? `/desktop-auth?pair=${encodeURIComponent(row.pair_id)}` : null;
    },
  };
}

module.exports = { install, s256, PAIR_TTL_MS, RETURN_COOKIE };
