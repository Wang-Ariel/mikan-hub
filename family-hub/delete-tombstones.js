'use strict';

// 删除防回传：按 Orange Hub 用户隔离记录经本站删除的照片内容指纹（SHA-1）。
// 指纹只用于备份端查重跳过，绝不跨用户共享，也不返回请求之外的任何记录。

const crypto = require('node:crypto');

const SHA1_HEX_RE = /^[0-9a-f]{40}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHECK_MAX = 500;
const SQL_CHUNK = 200;
const LOOKUP_CONCURRENCY = 16;
const LOOKUP_DEADLINE_MS = 8000;
const RECONCILE_PAGE = 100;
// 单次核对时间预算；超时后剩余记录留给续跑。客户端请求超时必须显著大于「预算 + 单次查询超时」。
const RECONCILE_DEADLINE_MS = 10_000;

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
    CREATE TABLE IF NOT EXISTS deleted_checksum_revs (
      user_id TEXT PRIMARY KEY,
      rev INTEGER NOT NULL
    );
  `);
}

// 每个用户的黑名单修订号：任何写入、恢复撤销或显式清除都单调递增，备份端据此判断本地跳过标记是否仍可信。
function bumpRev(db, uid) {
  db.prepare(
    'INSERT INTO deleted_checksum_revs (user_id, rev) VALUES (?, 1) ON CONFLICT(user_id) DO UPDATE SET rev = rev + 1'
  ).run(uid);
}

function getRev(db, userId) {
  const row = db.prepare('SELECT rev FROM deleted_checksum_revs WHERE user_id = ?').get(String(userId || '').trim());
  return row ? Number(row.rev) : 0;
}

function inTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }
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
     ON CONFLICT(user_id, checksum_sha1) DO UPDATE SET asset_id = excluded.asset_id,
       deleted_at = MAX(excluded.deleted_at, deleted_checksums.deleted_at + 1)`
  );
  return inTransaction(db, () => {
    for (const e of rows) stmt.run(uid, e.checksum, String(e.assetId || ''), now);
    bumpRev(db, uid);
    return rows.length;
  });
}

function forgetAssets(db, userId, assetIds) {
  const uid = String(userId || '').trim();
  const ids = cleanAssetIds(assetIds);
  if (!uid || ids.length === 0) return 0;
  return inTransaction(db, () => {
    let removed = 0;
    for (const part of chunks(ids, SQL_CHUNK)) {
      const r = db
        .prepare(`DELETE FROM deleted_checksums WHERE user_id = ? AND asset_id IN (${part.map(() => '?').join(',')})`)
        .run(uid, ...part);
      removed += Number(r.changes || 0);
    }
    if (removed > 0) bumpRev(db, uid);
    return removed;
  });
}

function forgetChecksums(db, userId, checksums) {
  const uid = String(userId || '').trim();
  const list = [...new Set((checksums || []).filter((c) => SHA1_HEX_RE.test(c)))];
  if (!uid || list.length === 0) return 0;
  return inTransaction(db, () => {
    let removed = 0;
    for (const part of chunks(list, SQL_CHUNK)) {
      const r = db
        .prepare(`DELETE FROM deleted_checksums WHERE user_id = ? AND checksum_sha1 IN (${part.map(() => '?').join(',')})`)
        .run(uid, ...part);
      removed += Number(r.changes || 0);
    }
    if (removed > 0) bumpRev(db, uid);
    return removed;
  });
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

// 只撤销核对时读到的那一版记录：核对期间同一内容被重新删除（deleted_at 前移或 asset_id 变化）的新记录绝不误删。
function forgetSnapshots(db, userId, snapshots) {
  const uid = String(userId || '').trim();
  const rows = Array.isArray(snapshots) ? snapshots : [];
  if (!uid || rows.length === 0) return 0;
  const stmt = db.prepare('DELETE FROM deleted_checksums WHERE rowid = ? AND user_id = ? AND asset_id = ? AND deleted_at = ?');
  return inTransaction(db, () => {
    let removed = 0;
    for (const r of rows) removed += Number(stmt.run(r.rid, uid, r.assetId, r.deletedAt).changes || 0);
    if (removed > 0) bumpRev(db, uid);
    return removed;
  });
}

// 全部恢复时 Immich 不回传资产清单：按 rowid 游标分页遍历本人全部记录（无条数上限），仍存在且未在回收站的即按行快照撤销。
// 查询失败的记录保留并计入 unresolved；返回的 cursor 绝不越过最早的失败项，只要还有失败项或未遍历完就不会 complete。
async function reconcileRestored({ db, userId, owner, lookup, afterRowId = 0, concurrency = LOOKUP_CONCURRENCY, deadlineMs = RECONCILE_DEADLINE_MS }) {
  const uid = String(userId || '').trim();
  const out = { checked: 0, removed: 0, unresolved: 0, remaining: 0, complete: true, cursor: Number(afterRowId) || 0 };
  if (!uid) return out;
  const deadline = Date.now() + deadlineMs;
  const pageStmt = db.prepare(
    "SELECT rowid AS rid, asset_id, deleted_at FROM deleted_checksums WHERE user_id = ? AND asset_id != '' AND rowid > ? ORDER BY rowid LIMIT ?"
  );
  let scanned = out.cursor;
  let firstUnresolved = Infinity;
  for (;;) {
    const page = pageStmt.all(uid, scanned, RECONCILE_PAGE);
    if (page.length === 0) break;
    if (Date.now() > deadline) {
      out.complete = false;
      break;
    }
    const restored = [];
    let next = 0;
    async function worker() {
      while (next < page.length) {
        const row = page[next++];
        if (Date.now() > deadline) {
          // 预算用尽：本页未查询的记录同样留给续跑，游标不越过它们。
          out.complete = false;
          firstUnresolved = Math.min(firstUnresolved, Number(row.rid));
          continue;
        }
        const id = String(row.asset_id || '').trim().toLowerCase();
        if (!UUID_RE.test(id)) continue;
        out.checked += 1;
        let meta = null;
        try {
          meta = await lookup(id);
        } catch {
          out.unresolved += 1;
          firstUnresolved = Math.min(firstUnresolved, Number(row.rid));
          continue;
        }
        if (!meta || typeof meta !== 'object') continue;
        const sameAsset = String(meta.id || '').trim().toLowerCase() === id;
        const sameOwner = !owner || String(meta.ownerId || '').trim() === owner;
        const live = meta.isTrashed === false && meta.deletedAt == null;
        if (sameAsset && sameOwner && live) restored.push({ rid: Number(row.rid), assetId: row.asset_id, deletedAt: row.deleted_at });
      }
    }
    await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, page.length)) }, worker));
    out.removed += forgetSnapshots(db, uid, restored);
    scanned = Number(page[page.length - 1].rid);
  }
  // 续跑位置停在最早失败项之前（或未遍历部分的起点），保证失败项与剩余记录都会被再次核对。
  out.cursor = Number.isFinite(firstUnresolved) ? Math.min(firstUnresolved - 1, scanned) : scanned;
  out.complete = out.complete && out.unresolved === 0;
  if (!out.complete) {
    out.remaining = Number(
      db.prepare("SELECT COUNT(*) AS n FROM deleted_checksums WHERE user_id = ? AND asset_id != '' AND rowid > ?").get(uid, out.cursor).n || 0
    );
  }
  return out;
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
    const db = deps.db();
    return res.json({ ok: true, checked: parsed.list.length, deleted: check(db, user.id, parsed.list), tombstoneRev: getRev(db, user.id) });
  });

  // 显式清除：用户主动重新上传或要求恢复自动备份时，仅撤销本人提交的指纹。
  app.post('/api/family/photos/deleted-checksums/clear', (req, res) => {
    const user = guard(req, res);
    if (!user) return;
    const parsed = parseChecksumList(req.body);
    if (!parsed.ok) return reject(res, parsed);
    const db = deps.db();
    const cleared = forgetChecksums(db, user.id, parsed.list);
    return res.json({ ok: true, cleared, tombstoneRev: getRev(db, user.id) });
  });

  // 续跑「全部恢复」后的自愈核对：afterRowId 为上次返回的 cursor；省略则从头重跑（幂等）。
  app.post('/api/family/photos/deleted-checksums/reconcile', async (req, res, next) => {
    try {
      const user = guard(req, res);
      if (!user) return;
      const raw = req.body && req.body.afterRowId;
      const afterRowId = raw === undefined ? 0 : Number(raw);
      if (!Number.isSafeInteger(afterRowId) || afterRowId < 0) {
        return res.status(400).json({ statusCode: 400, error: 'invalid_cursor', message: '无效的续跑位置' });
      }
      const out = await deps.reconcile(user, afterRowId);
      if (!out) return res.status(412).json({ statusCode: 412, error: 'immich_not_linked', message: '当前账号尚未绑定云相册' });
      return res.json({ ok: true, ...out, tombstoneRev: getRev(deps.db(), user.id) });
    } catch (err) {
      return next(err);
    }
  });
}

module.exports = {
  RECONCILE_DEADLINE_MS,
  init,
  getRev,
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
