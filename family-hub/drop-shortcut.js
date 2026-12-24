"use strict";

// 小橘传书 × iOS 快捷指令：在任意 App 点「分享」→「小橘传书」直接发给家里的设备。
// - 每位成员一把专属密钥（Bearer），只存 sha256 哈希，明文仅在生成 / 重置时返回一次；绑定生成它的那台设备作为发件设备。
// - 最小权限：密钥只能调用 /api/drop/shortcut/targets 与 /api/drop/shortcut/send，其余全部接口都只认登录态 Cookie。
// - 密钥管理（GET / POST / DELETE /api/drop/shortcut/token）必须是已登录的同源网页请求，拿着密钥本身无法自我续期或查看。
// - 绑定设备被移除或长期未用被清理时，密钥随之作废。
const crypto = require("node:crypto");

const TOKEN_PREFIX = "ohs_";
const TOKEN_RE = /^ohs_[A-Za-z0-9_-]{43}$/;
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const ICLOUD_RE = /^https:\/\/www\.icloud\.com\/shortcuts\/[A-Za-z0-9]{16,64}\/?$/;
const MAX_TARGET_CHARS = 200;
const LAST_USED_TOUCH_MS = 60 * 1000;

function hashToken(token) {
  return crypto.createHash("sha256").update(String(token), "utf8").digest("hex");
}

function newToken() {
  return TOKEN_PREFIX + crypto.randomBytes(32).toString("base64url");
}

// 内置的开源通用「小橘传书」快捷指令：导入时只询问「服务地址」与「专属密钥」两项，不含任何个人域名或密钥，
// 自部署无需配置即可「一键添加」。可用 DROP_SHORTCUT_ICLOUD_URL（旧名 ORANGE_HUB_IOS_SHORTCUT_ICLOUD_URL）换成自己的链接。
const DEFAULT_ICLOUD_URL = "https://www.icloud.com/shortcuts/2e0f98106369451ab1f65b9917c94e91";
const DISABLED_RE = /^(?:off|none|disabled|false|0)$/i;

// 未设置 / 留空 → 内置模板；off / none / disabled → 不显示一键添加；合法的 https://www.icloud.com/shortcuts/… → 用它；
// 其余一律视为配置错误，不显示按钮（绝不静默回落到默认模板，也绝不放行其他网址）
function resolveShortcutUrl(env) {
  const e = env || {};
  const raw = String(e.DROP_SHORTCUT_ICLOUD_URL || "").trim() || String(e.ORANGE_HUB_IOS_SHORTCUT_ICLOUD_URL || "").trim();
  if (!raw) return { url: DEFAULT_ICLOUD_URL, source: "default" };
  if (DISABLED_RE.test(raw)) return { url: "", source: "disabled" };
  if (ICLOUD_RE.test(raw)) return { url: raw, source: "custom" };
  return { url: "", source: "invalid" };
}

function icloudShortcutUrl(env) {
  return resolveShortcutUrl(env).url;
}

// 请求头只能是 latin1：既支持百分号编码，也把快捷指令直接塞进来的 UTF-8 字节还原成中文
function decodeHeaderText(raw) {
  let s = String(raw == null ? "" : raw);
  if (/%[0-9A-Fa-f]{2}/.test(s)) {
    try {
      return decodeURIComponent(s);
    } catch (_e) {}
  }
  if (/[\u0080-ÿ]/.test(s) && !/[^\u0000-ÿ]/.test(s)) {
    const utf8 = Buffer.from(s, "latin1").toString("utf8");
    if (!utf8.includes("�")) s = utf8;
  }
  return s;
}

function composeText(text, url) {
  const t = typeof text === "string" ? text : "";
  const u = typeof url === "string" ? url.trim() : "";
  if (!u) return t;
  if (!t.trim()) return u;
  return t.includes(u) ? t : `${t}\n${u}`;
}

// 标签只由目标自身决定、与在线状态和列表顺序无关：重名时追加由目标编号派生的固定短后缀（如「客厅电脑 · 3f2a」），
// 重名的设备不再出现会歧义的裸名；设备移除后它的标签与编号一起失效（明确 404），绝不顺延落到同名的另一台。
function stableSuffix(key, len) {
  return crypto.createHash("sha256").update(String(key), "utf8").digest("hex").slice(0, len);
}

function labelTargets(entries) {
  const counts = new Map();
  for (const e of entries) counts.set(e.base, (counts.get(e.base) || 0) + 1);
  const used = new Set();
  // 先放不重名的裸标签，再给重名的按编号派生后缀，冲突时加长后缀（全由编号决定，结果稳定）
  const out = entries.map((e) => Object.assign({}, e, { label: "" }));
  for (const e of out) {
    if (counts.get(e.base) === 1 && !used.has(e.base)) {
      e.label = e.base;
      used.add(e.base);
    }
  }
  // 重名的按目标编号（含 deviceId）排序后再分配后缀：撞车时谁加长完全确定，与在线遍历顺序无关
  const dups = out.filter((e) => !e.label).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (const e of dups) {
    let len = 4;
    let label = `${e.base} · ${stableSuffix(e.key, len)}`;
    while (used.has(label) && len < 64) {
      len += 2;
      label = `${e.base} · ${stableSuffix(e.key, len)}`;
    }
    e.label = label;
    used.add(label);
  }
  return out;
}

function install(app, core) {
  const resolved = resolveShortcutUrl(core.env);
  const shortcutUrl = resolved.url;
  if (resolved.source === "invalid") {
    console.warn("[drop] DROP_SHORTCUT_ICLOUD_URL must be https://www.icloud.com/shortcuts/… or off; one-tap add is hidden");
  }
  const lastTouch = new Map();

  function initSchema(d) {
    d.exec(`
      CREATE TABLE IF NOT EXISTS drop_shortcut_tokens (
        user_id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        token_prefix TEXT NOT NULL,
        device_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER
      );
    `);
  }

  function tokenMeta(row) {
    return {
      hasToken: Boolean(row),
      prefix: row ? row.token_prefix : null,
      createdAt: row ? Number(row.created_at) : null,
      lastUsedAt: row && row.last_used_at != null ? Number(row.last_used_at) : null,
      deviceId: row ? row.device_id : null,
      deviceName: row ? core.deviceName(row.user_id, row.device_id, "") : null,
      shortcutUrl: shortcutUrl || null,
    };
  }

  // ---------- 密钥管理：只认登录态 Cookie（同源写入） ----------
  app.get("/api/drop/shortcut/token", (req, res) => {
    const user = core.requireUser(req, res);
    if (!user) return;
    const row = core.db().prepare("SELECT * FROM drop_shortcut_tokens WHERE user_id = ?").get(user.id);
    res.json(tokenMeta(row));
  });

  app.post("/api/drop/shortcut/token", (req, res) => {
    const user = core.requireWriter(req, res);
    if (!user) return;
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const deviceId = String(body.deviceId || "");
    if (!DEVICE_ID_RE.test(deviceId) || !core.getDevice(user.id, deviceId)) {
      return core.jsonError(res, 400, "device_not_registered", "本机尚未登记，请刷新页面后重试");
    }
    const token = newToken();
    const now = Date.now();
    // 一人一把：重新生成即覆盖旧哈希，旧密钥立刻失效
    core
      .db()
      .prepare(
        `INSERT INTO drop_shortcut_tokens (user_id, token_hash, token_prefix, device_id, created_at, last_used_at)
         VALUES (?, ?, ?, ?, ?, NULL)
         ON CONFLICT(user_id) DO UPDATE SET token_hash = excluded.token_hash, token_prefix = excluded.token_prefix,
           device_id = excluded.device_id, created_at = excluded.created_at, last_used_at = NULL`
      )
      .run(user.id, hashToken(token), token.slice(0, 8), deviceId, now);
    lastTouch.delete(user.id);
    const row = core.db().prepare("SELECT * FROM drop_shortcut_tokens WHERE user_id = ?").get(user.id);
    res.status(201).json(Object.assign(tokenMeta(row), { token }));
  });

  app.delete("/api/drop/shortcut/token", (req, res) => {
    const user = core.requireWriter(req, res);
    if (!user) return;
    const r = core.db().prepare("DELETE FROM drop_shortcut_tokens WHERE user_id = ?").run(user.id);
    lastTouch.delete(user.id);
    res.json({ ok: true, revoked: Number(r.changes) > 0, hasToken: false });
  });

  // ---------- Bearer 鉴权：只在下面两个端点生效 ----------
  function unauthorized(res, message) {
    res.set("WWW-Authenticate", 'Bearer realm="xiaoju-drop-shortcut"');
    return core.jsonError(res, 401, "invalid_token", message || "密钥无效或已停用，请在小橘传书里重新生成", { ok: false });
  }

  function requireShortcut(req, res) {
    const header = core.getHeader(req, "authorization");
    const m = header.match(/^Bearer\s+(\S+)\s*$/i);
    if (!m || !TOKEN_RE.test(m[1])) {
      unauthorized(res, "缺少或无法识别的密钥");
      return null;
    }
    const row = core.db().prepare("SELECT * FROM drop_shortcut_tokens WHERE token_hash = ?").get(hashToken(m[1]));
    if (!row) {
      unauthorized(res);
      return null;
    }
    // 账号库 / 设备表暂时异常：503，密钥原样保留；只有确认账号或绑定设备已不存在才作废
    let account;
    let device;
    try {
      account = core.lookupUser(row.user_id);
      device = core.getDevice(row.user_id, row.device_id);
    } catch (_e) {
      core.jsonError(res, 503, "family_unavailable", "家人列表暂时无法加载，请稍后重试", { ok: false });
      return null;
    }
    if (!account || !device) {
      core.db().prepare("DELETE FROM drop_shortcut_tokens WHERE user_id = ?").run(row.user_id);
      unauthorized(res);
      return null;
    }
    const now = Date.now();
    if (now - (lastTouch.get(row.user_id) || 0) > LAST_USED_TOUCH_MS) {
      lastTouch.set(row.user_id, now);
      core.db().prepare("UPDATE drop_shortcut_tokens SET last_used_at = ? WHERE user_id = ?").run(now, row.user_id);
      core.touchDevice(row.user_id, row.device_id, false);
    }
    return { user: { id: account.id, displayName: account.displayName }, device };
  }

  // 扁平目标列表：我的其他设备 → 家人设备 → 家人（发给 TA 名下全部设备）；标签唯一，可直接在「从列表中选取」里展示
  function buildTargets(auth) {
    const users = core.listUsers();
    if (!users) return null;
    const nameById = new Map();
    for (const u of users) if (u && u.id && u.displayName) nameById.set(String(u.id), String(u.displayName));
    const rows = core.activeDevices(auth.user.id);
    const mine = [];
    const familyDevices = [];
    for (const r of rows) {
      const api = core.deviceToApi(r, "");
      if (r.user_id === auth.user.id) {
        if (r.device_id !== auth.device.device_id) mine.push(api);
      } else if (nameById.has(r.user_id)) {
        familyDevices.push(Object.assign(api, { userId: r.user_id, userName: nameById.get(r.user_id) }));
      }
    }
    const byName = (x, y) => x.localeCompare(y, "zh-CN");
    mine.sort(core.sortDevices);
    familyDevices.sort((x, y) => byName(x.userName, y.userName) || core.sortDevices(x, y));
    const people = [];
    for (const [id, name] of nameById) if (id !== auth.user.id) people.push({ userId: id, name });
    people.sort((x, y) => byName(x.name, y.name));

    const entries = [];
    for (const d of mine) {
      entries.push({ key: `dev:${auth.user.id}:${d.id}`, base: d.name || "未命名设备", group: "my-device", online: d.online, userId: auth.user.id, deviceId: d.id });
    }
    for (const d of familyDevices) {
      entries.push({ key: `dev:${d.userId}:${d.id}`, base: `${d.userName} 的 ${d.name || "未命名设备"}`, group: "family-device", online: d.online, userId: d.userId, deviceId: d.id });
    }
    for (const p of people) {
      entries.push({ key: `user:${p.userId}`, base: p.name, group: "family", online: null, userId: p.userId, deviceId: "" });
    }
    return labelTargets(entries);
  }

  function resolveTarget(targets, raw) {
    const value = String(raw == null ? "" : raw).trim().slice(0, MAX_TARGET_CHARS);
    if (!value) return targets.length === 1 ? targets[0] : null;
    return targets.find((t) => t.key === value) || targets.find((t) => t.label === value) || null;
  }

  app.get("/api/drop/shortcut/targets", (req, res) => {
    const auth = requireShortcut(req, res);
    if (!auth) return;
    const targets = buildTargets(auth);
    if (!targets) return core.jsonError(res, 503, "family_unavailable", "家人列表暂时无法加载，请稍后重试", { ok: false });
    const byLabel = {};
    for (const t of targets) byLabel[t.label] = t.key;
    res.json({
      ok: true,
      me: { name: auth.user.displayName },
      from: { deviceId: auth.device.device_id, deviceName: auth.device.display_name },
      targets: targets.map((t) => ({ key: t.key, label: t.label, group: t.group, online: t.online })),
      labels: targets.map((t) => t.label),
      byLabel,
      count: targets.length,
    });
  });

  function sent(res, row, target) {
    return res.status(201).json({ ok: true, id: row.id, kind: row.kind, targetLabel: target.label, message: `已发给 ${target.label}` });
  }

  function routeFor(auth, target) {
    const fields = { fromDeviceId: auth.device.device_id, toUserId: target.userId };
    if (target.deviceId) fields.toDeviceId = target.deviceId;
    return core.resolveRoute(auth.user, fields);
  }

  // 解析目标并校验路由；失败时返回 { fail: { status, error, message } }，由调用方在读完请求体后再响应
  function pickTarget(auth, raw) {
    const targets = buildTargets(auth);
    if (!targets) return { fail: { status: 503, error: "family_unavailable", message: "家人列表暂时无法加载，请稍后重试" } };
    const target = resolveTarget(targets, raw);
    if (!target) {
      const blank = !String(raw == null ? "" : raw).trim();
      return {
        fail: blank
          ? { status: 400, error: "invalid_target", message: "请先选择要发给谁" }
          : { status: 404, error: "target_not_found", message: "找不到这个设备或家人，请在快捷指令里重新选择" },
      };
    }
    const route = routeFor(auth, target);
    if (!route.ok) return { fail: { status: route.status, error: route.error, message: route.message } };
    return { target, route };
  }

  function fail(res, f) {
    return core.jsonError(res, f.status, f.error, f.message, { ok: false });
  }

  app.post(
    "/api/drop/shortcut/send",
    core.wrap(async (req, res) => {
      const auth = requireShortcut(req, res);
      if (!auth) return;
      const cfg = core.config;
      if (core.itemLimitReached(auth.user.id)) {
        return core.jsonError(res, 429, "too_many_items", "暂存的内容太多了，请先删除一些旧条目", { ok: false });
      }
      const ctype = core.getHeader(req, "content-type").toLowerCase();
      const headerTarget = decodeHeaderText(core.getHeader(req, "x-drop-target"));
      const queryTarget = typeof req.query.target === "string" ? req.query.target : "";

      // 1) JSON：文字 / 网址
      if (/^application\/json\b/.test(ctype)) {
        const body = req.body && typeof req.body === "object" ? req.body : {};
        const picked = pickTarget(auth, typeof body.target === "string" ? body.target : headerTarget || queryTarget);
        if (picked.fail) return fail(res, picked.fail);
        const text = composeText(body.text, body.url);
        const msg = core.validateText(text);
        if (msg) return core.jsonError(res, 400, "invalid_text", msg, { ok: false });
        const row = core.insertItem(auth.user, picked.route, { kind: "text", text });
        return sent(res, row, picked.target);
      }

      const lenRaw = core.getHeader(req, "content-length");
      const declaredLen = Number(lenRaw);
      const hasLen = lenRaw !== "" && Number.isFinite(declaredLen);

      // 2) multipart/form-data：快捷指令「获取 URL 内容 → 表单」，file + target / text / url
      if (ctype.startsWith("multipart/form-data")) {
        const bm = core.getHeader(req, "content-type").match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
        if (!bm) return core.jsonError(res, 400, "bad_multipart", "缺少 multipart boundary", { ok: false });
        const boundary = bm[1] || bm[2];
        if (boundary.length > 200) return core.jsonError(res, 400, "bad_multipart", "multipart boundary 过长", { ok: false });
        if (hasLen && declaredLen > cfg.maxFileBytes + core.MAX_FIELD_BYTES * 4) {
          if (!(await core.drainBody(req, cfg.maxFileBytes * 2))) res.set("Connection", "close");
          return core.tooLarge(res, { ok: false });
        }
        const reserve = hasLen && declaredLen <= cfg.maxFileBytes ? declaredLen : 0;
        if (!core.reserveQuota(reserve)) {
          if (!(await core.drainBody(req, cfg.maxFileBytes * 2))) res.set("Connection", "close");
          return core.quotaExceeded(res, { ok: false });
        }
        const tmpPath = core.tmpPath();
        let result;
        try {
          result = await core.streamMultipart(req, boundary, { tmpPath, limit: cfg.maxFileBytes });
        } catch (err) {
          core.unlinkQuiet(tmpPath);
          if (err && err.code === "bad_multipart") return core.jsonError(res, 400, "bad_multipart", "multipart 格式错误", { ok: false });
          if (err && err.code === "write_failed") return core.jsonError(res, 500, "write_failed", "保存文件失败，请稍后重试", { ok: false });
          throw err;
        } finally {
          core.releaseQuota(reserve);
        }
        if (result.aborted) {
          core.unlinkQuiet(tmpPath);
          res.set("Connection", "close");
          return core.tooLarge(res, { ok: false });
        }
        // 临时文件所有权：正式条目接管（改名登记）之前，任何异常（含账号库 503）都在 finally 里删除临时文件
        let owned = false;
        try {
          const f = result.fields;
          if (result.fileOverflow) return core.tooLarge(res, { ok: false });
          // 完整性前置：没有结束分隔符（中途断开 / 被截断）的表单一律拒绝，绝不按残缺字段发送文字或文件
          if (!result.complete) return core.jsonError(res, 400, "bad_multipart", "上传不完整", { ok: false });
          const picked = pickTarget(auth, f.target || headerTarget || queryTarget);
          if (picked.fail) return fail(res, picked.fail);
          if (!result.file || result.file.size <= 0) {
            const text = composeText(f.text, f.url);
            const msg = core.validateText(text);
            if (msg) return core.jsonError(res, 400, "invalid_text", msg, { ok: false });
            const row = core.insertItem(auth.user, picked.route, { kind: "text", text });
            return sent(res, row, picked.target);
          }
          if (!core.fitsQuota(result.file.size)) return core.quotaExceeded(res, { ok: false });
          const row = core.storeFile(auth.user, picked.route, {
            tmpPath,
            size: result.file.size,
            declaredMime: result.file.contentType,
            rawName: f.filename || result.file.filename,
            head: result.file.head,
          });
          owned = true;
          return sent(res, row, picked.target);
        } finally {
          if (!owned) core.unlinkQuiet(tmpPath);
        }
      }

      // 3) 原始二进制：快捷指令「文件」请求体直传（X-Drop-Target + X-Drop-Filename + Content-Type）
      const rawName = decodeHeaderText(core.getHeader(req, "x-drop-filename"));
      if (/^text\/plain\b/.test(ctype) && !rawName) {
        // 纯文本请求体按文字条目处理
        if (hasLen && declaredLen > core.MAX_FIELD_BYTES * 2) {
          if (!(await core.drainBody(req, cfg.maxFileBytes * 2))) res.set("Connection", "close");
          return core.jsonError(res, 413, "payload_too_large", "文字太长了", { ok: false });
        }
        const chunks = [];
        let total = 0;
        for await (const chunk of req) {
          total += chunk.length;
          if (total > core.MAX_FIELD_BYTES * 2) {
            req.destroy();
            return core.jsonError(res, 413, "payload_too_large", "文字太长了", { ok: false });
          }
          chunks.push(chunk);
        }
        const picked = pickTarget(auth, headerTarget || queryTarget);
        if (picked.fail) return fail(res, picked.fail);
        const text = Buffer.concat(chunks).toString("utf8");
        const msg = core.validateText(text);
        if (msg) return core.jsonError(res, 400, "invalid_text", msg, { ok: false });
        const row = core.insertItem(auth.user, picked.route, { kind: "text", text });
        return sent(res, row, picked.target);
      }
      if (hasLen && declaredLen > cfg.maxFileBytes) {
        if (!(await core.drainBody(req, cfg.maxFileBytes * 2))) res.set("Connection", "close");
        return core.tooLarge(res, { ok: false });
      }
      const picked = pickTarget(auth, headerTarget || queryTarget);
      if (picked.fail) {
        if (!(await core.drainBody(req, cfg.maxFileBytes * 2))) res.set("Connection", "close");
        return fail(res, picked.fail);
      }
      const reserve = hasLen ? declaredLen : 0;
      if (!core.reserveQuota(reserve)) {
        if (!(await core.drainBody(req, cfg.maxFileBytes * 2))) res.set("Connection", "close");
        return core.quotaExceeded(res, { ok: false });
      }
      const tmpPath = core.tmpPath();
      let raw;
      try {
        raw = await core.streamRawToFile(req, tmpPath, cfg.maxFileBytes);
      } catch (err) {
        core.unlinkQuiet(tmpPath);
        throw err;
      } finally {
        core.releaseQuota(reserve);
      }
      if (raw.error) {
        // 落盘失败或客户端中途断开：临时文件已删除，绝不登记残缺条目
        core.unlinkQuiet(tmpPath);
        res.set("Connection", "close");
        return raw.error === "write_failed"
          ? core.jsonError(res, 500, "write_failed", "保存文件失败，请稍后重试", { ok: false })
          : core.jsonError(res, 400, "upload_incomplete", "上传不完整", { ok: false });
      }
      if (raw.overflow) {
        core.unlinkQuiet(tmpPath);
        res.set("Connection", "close");
        return core.tooLarge(res, { ok: false });
      }
      let owned = false;
      try {
        if (raw.size <= 0) return core.jsonError(res, 400, "empty_file", "文件内容为空", { ok: false });
        if (!core.fitsQuota(raw.size)) return core.quotaExceeded(res, { ok: false });
        const row = core.storeFile(auth.user, picked.route, {
          tmpPath,
          size: raw.size,
          declaredMime: core.getHeader(req, "content-type"),
          rawName: rawName || (typeof req.query.filename === "string" ? req.query.filename : ""),
          head: raw.head,
        });
        owned = true;
        return sent(res, row, picked.target);
      } finally {
        if (!owned) core.unlinkQuiet(tmpPath);
      }
    })
  );

  function forgetDevice(userId, deviceId) {
    try {
      core.db().prepare("DELETE FROM drop_shortcut_tokens WHERE user_id = ? AND device_id = ?").run(userId, deviceId);
    } catch (_e) {}
  }

  return { initSchema, forgetDevice, shortcutUrl };
}

module.exports = { install, hashToken, decodeHeaderText, icloudShortcutUrl, resolveShortcutUrl, labelTargets, TOKEN_RE, DEFAULT_ICLOUD_URL };
