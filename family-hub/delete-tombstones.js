'use strict';

// 删除防回传：按 Orange Hub 用户隔离记录经本站删除的照片内容指纹（SHA-1）。
// 指纹只用于备份端查重跳过，绝不跨用户共享，也不返回请求之外的任何记录。

const crypto = require('node:crypto');

const SHA1_HEX_RE = /^[0-9a-f]{40}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHECK_MAX = 500;
const SQL_CHUNK = 200;
const LOOKUP_CONCURRENCY = 8;
const LOOKUP_DEADLINE_MS = 6000;
const RECONCILE_MAX = 2000;
const RECONCILE_DEADLINE_MS = 20000;

function init(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS deleted_checksums (
      user_id TEXT NOT NULL,
      checksum_sha1 TEXT NOT NULL,
      asset_id TEXT NOT NULL DEFAULT '',
      deleted_at INTEGER NOT NULL,
      UNIQUE (user_id, checksum_sha1)
    );
    CREATE INDEX IF NOT EXISTS idx_deleted_checksums_user_asset ON deleted_checksums(user_id, asset_id);
  `);
}

// Immich 返回 base64（20 字节），备份端提交 40 位 hex；统一为小写 hex，无法确认时返回空串。
function normalizeSha1(raw) {
  if (typeof raw !== 'string') return '';
  const s = raw.trim();
  if (!s) return '';
  if (/^[0-9a-fA-F]{40}$/.test(s)) return s.toLowerCase();
  if (/^\\x[0-9a-fA-F]{40}$/.test(s)) return s.slice(2).toLowerCase();
  if (/^[A-Za-z0-9+/_-]{27}=?$/.test(s)) {
    const std = s.replace(/-/g, '+').replace(/_/g, '/');
    const buf = Buffer.from(std, 'base64');
    if (buf.length === 20 && buf.toString('base64').replace(/=+$/, '') === std.replace(/=+$/, '')) {
      return buf.toString('hex');
    }
  }
  return '';
}

function chunks(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

function cleanAssetIds(ids) {
  return [...new Set((Array.isArray(ids) ? ids : []).map((x) => String(x || '').trim().toLowerCase()).filter((x) => UUID_RE.test(x)))];
}

// 删除前逐张读取 checksum。只接受归属当前云账号且 ID 一致的结果；其余原因计入 missing 并由调用方记录日志。
async function lookupChecksums({ ids, owner, lookup, concurrency = LOOKUP_CONCURRENCY, deadlineMs = LOOKUP_DEADLINE_MS }) {
  const list = cleanAssetIds(ids);
  const entries = [];
  const missing = [];
  const deadline = Date.now() + deadlineMs;
  let next = 0;
  async function worker() {
    while (next < list.length) {
      const id = list[next++];
      if (Date.now() > deadline) {
        missing.push({ assetId: id, reason: 'deadline' });
        continue;
      }
      let meta = null;
      try {
        meta = await lookup(id);
      } catch {
        missing.push({ assetId: id, reason: 'lookup_failed' });
        continue;
      }
      if (!meta || typeof meta !== 'object' || String(meta.id || '').trim().toLowerCase() !== id) {
        missing.push({ assetId: id, reason: 'not_found' });
        continue;
      }
      if (owner && String(meta.ownerId || '').trim() !== owner) {
        missing.push({ assetId: id, reason: 'not_owned' });
        continue;
      }
      const checksum = normalizeSha1(meta.checksum);
      if (!checksum) {
        missing.push({ assetId: id, reason: 'no_checksum' });
        continue;
      }
      entries.push({ assetId: id, checksum });
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, list.length)) }, worker));
  return { entries, missing };
}

function record(db, userId, entries, now = Date.now()) {
  const uid = String(userId || '').trim();
  const rows = (Array.isArray(entries) ? entries : []).filter((e) => e && SHA1_HEX_RE.test(e.checksum));
  if (!uid || rows.length === 0) return 0;
  const stmt = db.prepare(
    `INSERT INTO deleted_checksums (user_id, checksum_sha1, asset_id, deleted_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, checksum_sha1) DO UPDATE SET asset_id = excluded.asset_id, deleted_at = excluded.deleted_at`
  );
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const e of rows) stmt.run(uid, e.checksum, String(e.assetId || ''), now);
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }
  return rows.length;
}

function forgetAssets(db, userId, assetIds) {
  const uid = String(userId || '').trim();
  const ids = cleanAssetIds(assetIds);
  if (!uid || ids.length === 0) return 0;
  let removed = 0;
  for (const part of chunks(ids, SQL_CHUNK)) {
    const r = db
      .prepare(`DELETE FROM deleted_checksums WHERE user_id = ? AND asset_id IN (${part.map(() => '?').join(',')})`)
      .run(uid, ...part);
    removed += Number(r.changes || 0);
  }
  return removed;
}

function forgetChecksums(db, userId, checksums) {
  const uid = String(userId || '').trim();
  const list = [...new Set((checksums || []).filter((c) => SHA1_HEX_RE.test(c)))];
  if (!uid || list.length === 0) return 0;
  let removed = 0;
  for (const part of chunks(list, SQL_CHUNK)) {
    const r = db
      .prepare(`DELETE FROM deleted_checksums WHERE user_id = ? AND checksum_sha1 IN (${part.map(() => '?').join(',')})`)
      .run(uid, ...part);
    removed += Number(r.changes || 0);
  }
  return removed;
}

function check(db, userId, checksums) {
  const uid = String(userId || '').trim();
  const list = [...new Set((checksums || []).filter((c) => SHA1_HEX_RE.test(c)))];
  if (!uid || list.length === 0) return [];
  const hits = [];
  for (const part of chunks(list, SQL_CHUNK)) {
    const rows = db
      .prepare(`SELECT checksum_sha1 FROM deleted_checksums WHERE user_id = ? AND checksum_sha1 IN (${part.map(() => '?').join(',')})`)
      .all(uid, ...part);
    for (const r of rows) hits.push(r.checksum_sha1);
  }
  return hits;
}

// 全部恢复时 Immich 不回传资产清单：逐条核对本人指纹对应的资产，仍存在且未在回收站的即撤销。
// 查询失败或超时的记录保持不变（资产已在云端，保留记录不会导致丢图），并返回计数供日志使用。
async function reconcileRestored({ db, userId, owner, lookup, concurrency = LOOKUP_CONCURRENCY, deadlineMs = RECONCILE_DEADLINE_MS }) {
  const uid = String(userId || '').trim();
  if (!uid) return { checked: 0, removed: 0, unresolved: 0, skipped: 0 };
  const total = Number(db.prepare('SELECT COUNT(*) AS n FROM deleted_checksums WHERE user_id = ?').get(uid).n || 0);
  const rows = db
    .prepare("SELECT asset_id FROM deleted_checksums WHERE user_id = ? AND asset_id != '' ORDER BY deleted_at DESC LIMIT ?")
    .all(uid, RECONCILE_MAX);
  const ids = cleanAssetIds(rows.map((r) => r.asset_id));
  const restored = [];
  let unresolved = 0;
  let checked = 0;
  let next = 0;
  const deadline = Date.now() + deadlineMs;
  async function worker() {
    while (next < ids.length) {
      const id = ids[next++];
      if (Date.now() > deadline) {
        unresolved += 1;
        continue;
      }
      checked += 1;
      let meta = null;
      try {
        meta = await lookup(id);
      } catch {
        unresolved += 1;
        continue;
      }
      if (!meta || typeof meta !== 'object') continue;
      const sameAsset = String(meta.id || '').trim().toLowerCase() === id;
      const sameOwner = !owner || String(meta.ownerId || '').trim() === owner;
      const live = meta.isTrashed === false && meta.deletedAt == null;
      if (sameAsset && sameOwner && live) restored.push(id);
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, ids.length)) }, worker));
  const removed = forgetAssets(db, uid, restored);
  return { checked, removed, unresolved, skipped: Math.max(0, total - ids.length) };
}

function parseChecksumList(body) {
  const raw = body && Array.isArray(body.checksums) ? body.checksums : null;
  if (!raw) return { ok: false, status: 400, error: 'invalid_checksums', message: '请提供指纹列表' };
  if (raw.length > CHECK_MAX) {
    return { ok: false, status: 400, error: 'too_many_checksums', max: CHECK_MAX, message: `单次最多查询 ${CHECK_MAX} 项` };
  }
  const list = [];
  for (const item of raw) {
    const c = typeof item === 'string' ? item.trim().toLowerCase() : '';
    if (!SHA1_HEX_RE.test(c)) return { ok: false, status: 400, error: 'invalid_checksum', message: '指纹格式无效' };
    list.push(c);
  }
  return { ok: true, list: [...new Set(list)] };
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// deps.auth(req): 登录态用户；deps.userForApiKey(key): 备份端用已绑定云相册密钥换取本人身份。
function install(app, deps) {
  const resolveUser = (req) => {
    const cookieUser = deps.auth(req);
    const rawKey = req.get('x-api-key');
    if (rawKey === undefined) return cookieUser ? { user: cookieUser } : { status: 401 };
    const key = String(rawKey).trim();
    const match = key ? deps.userForApiKey(key) : null;
    if (!match || !safeEqual(match.apiKey, key)) return { status: 401 };
    if (cookieUser && cookieUser.id !== match.userId) return { status: 403 };
    return { user: cookieUser || { id: match.userId } };
  };
  const guard = (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.set('Vary', 'Cookie, X-Api-Key');
    const who = resolveUser(req);
    if (who.user) return who.user;
    if (who.status === 403) {
      res.status(403).json({ statusCode: 403, error: 'identity_mismatch', message: '登录账号与备份密钥不一致' });
    } else {
      res.status(401).json({ statusCode: 401, error: 'auth_required', message: '请先登录家庭账号' });
    }
    return null;
  };

  const reject = (res, p) =>
    res.status(p.status).json({ statusCode: p.status, error: p.error, message: p.message, ...(p.max ? { max: p.max } : {}) });

  app.post('/api/family/photos/deleted-checksums/check', (req, res) => {
    const user = guard(req, res);
    if (!user) return;
    const parsed = parseChecksumList(req.body);
    if (!parsed.ok) return reject(res, parsed);
    return res.json({ ok: true, checked: parsed.list.length, deleted: check(deps.db(), user.id, parsed.list) });
  });

  // 显式清除：用户主动重新上传或要求恢复自动备份时，仅撤销本人提交的指纹。
  app.post('/api/family/photos/deleted-checksums/clear', (req, res) => {
    const user = guard(req, res);
    if (!user) return;
    const parsed = parseChecksumList(req.body);
    if (!parsed.ok) return reject(res, parsed);
    return res.json({ ok: true, cleared: forgetChecksums(deps.db(), user.id, parsed.list) });
  });
}

module.exports = {
  init,
  install,
  normalizeSha1,
  lookupChecksums,
  record,
  forgetAssets,
  forgetChecksums,
  check,
  reconcileRestored,
  parseChecksumList,
  CHECK_MAX,
};
