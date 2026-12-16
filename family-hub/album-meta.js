// 相册整理元信息（置顶与自定义标签）：按登录账号隔离的轻量 JSON 存储。
// 每次修改都在同一同步调用内「读取 → 修改 → 临时文件写入 → rename」，单进程内不会交错覆盖；
// 文件损坏时保留副本并从空数据继续，不影响相册列表本身。
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const MAX_TAGS_PER_ALBUM = 8;
const MAX_TAG_LENGTH = 20;
const MAX_ALBUMS_PER_USER = 5000;
const META_FIELDS = new Set(["pinned", "tags", "addTags", "removeTags"]);
const UNSAFE_TAG_CHARS = /[<>"'`\\&]/;
const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isValidMetaKey(k) {
  return typeof k === "string" && ID_RE.test(k) && !RESERVED_KEYS.has(k);
}

function tagKey(tag) {
  return tag.toLowerCase();
}

// 返回规范化后的标签；不合法时返回 { error }。
function normalizeTag(raw) {
  if (typeof raw !== "string") return { error: "标签必须是文字" };
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.normalize("NFC").replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return { error: "标签不能为空" };
  if (UNSAFE_TAG_CHARS.test(cleaned)) return { error: "标签不能包含 < > \" ' ` \\ & 等符号" };
  if (Array.from(cleaned).length > MAX_TAG_LENGTH) return { error: `单个标签最多 ${MAX_TAG_LENGTH} 个字` };
  return { tag: cleaned };
}

function normalizeTagList(raw) {
  if (!Array.isArray(raw)) return { error: "标签格式无效" };
  if (raw.length > MAX_TAGS_PER_ALBUM * 4) return { error: `每本相册最多 ${MAX_TAGS_PER_ALBUM} 个标签` };
  const seen = new Set();
  const tags = [];
  for (const item of raw) {
    const r = normalizeTag(item);
    if (r.error) return r;
    const k = tagKey(r.tag);
    if (seen.has(k)) continue;
    seen.add(k);
    tags.push(r.tag);
  }
  if (tags.length > MAX_TAGS_PER_ALBUM) return { error: `每本相册最多 ${MAX_TAGS_PER_ALBUM} 个标签` };
  return { tags };
}

// 校验 PATCH 请求体：接受 pinned(boolean)、tags(string[])，或增删增量 addTags/removeTags（不可与 tags 混用）。
function parseMetaPatch(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "请求格式无效" };
  const keys = Object.keys(body);
  if (keys.length === 0) return { error: "请提供要修改的内容" };
  for (const k of keys) {
    if (!META_FIELDS.has(k)) return { error: "包含不支持的字段" };
  }
  const hasTags = Object.prototype.hasOwnProperty.call(body, "tags");
  const hasAddTags = Object.prototype.hasOwnProperty.call(body, "addTags");
  const hasRemoveTags = Object.prototype.hasOwnProperty.call(body, "removeTags");
  if (hasTags && (hasAddTags || hasRemoveTags)) {
    return { error: "不能同时传全量标签和增量标签" };
  }
  const patch = {};
  if (Object.prototype.hasOwnProperty.call(body, "pinned")) {
    if (typeof body.pinned !== "boolean") return { error: "置顶状态无效" };
    patch.pinned = body.pinned;
  }
  if (hasTags) {
    const r = normalizeTagList(body.tags);
    if (r.error) return r;
    patch.tags = r.tags;
  }
  if (hasAddTags) {
    const r = normalizeTagList(body.addTags);
    if (r.error) return r;
    patch.addTags = r.tags;
  }
  if (hasRemoveTags) {
    const r = normalizeTagList(body.removeTags);
    if (r.error) return r;
    patch.removeTags = r.tags;
  }
  return { patch };
}

function sanitizeEntry(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const pinned = raw.pinned === true;
  const r = normalizeTagList(Array.isArray(raw.tags) ? raw.tags.filter((t) => typeof t === "string") : []);
  const tags = r.tags ? r.tags : [];
  if (!pinned && tags.length === 0) return null;
  const updatedAt = Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : 0;
  return { pinned, tags, updatedAt };
}

function emptyStoreData() {
  return { version: 1, users: Object.create(null) };
}

function sanitizeData(raw) {
  const out = emptyStoreData();
  const users = raw && typeof raw === "object" && raw.users && typeof raw.users === "object" && !Array.isArray(raw.users) ? raw.users : {};
  for (const [uid, rec] of Object.entries(users)) {
    if (!isValidMetaKey(uid) || !rec || typeof rec !== "object") continue;
    const albums = rec.albums && typeof rec.albums === "object" && !Array.isArray(rec.albums) ? rec.albums : {};
    const clean = Object.create(null);
    for (const [albumId, entry] of Object.entries(albums)) {
      if (!isValidMetaKey(albumId)) continue;
      const e = sanitizeEntry(entry);
      if (e) clean[albumId] = e;
    }
    if (Object.keys(clean).length > 0) out.users[uid] = { albums: clean };
  }
  return out;
}

function writeAllSync(fd, buf) {
  let offset = 0;
  while (offset < buf.length) {
    const written = fs.writeSync(fd, buf, offset, buf.length - offset);
    if (!Number.isFinite(written) || written <= 0) {
      const err = new Error("short_write");
      err.code = "ESHORTWRITE";
      throw err;
    }
    offset += written;
  }
}

function createAlbumMetaStore(filePath, opts) {
  const file = path.resolve(filePath);
  const log = (opts && opts.log) || ((msg) => console.warn(msg));
  let memo = null; // { stamp, data }

  function stampOf() {
    try {
      const st = fs.statSync(file);
      return `${st.mtimeMs}:${st.size}:${st.ino}`;
    } catch (err) {
      if (err && err.code === "ENOENT") return "missing";
      throw err;
    }
  }

  function load() {
    const stamp = stampOf();
    if (memo && memo.stamp === stamp) return memo.data;
    if (stamp === "missing") {
      const data = emptyStoreData();
      memo = { stamp, data };
      return data;
    }
    // 仅把 JSON 解析错误视为文件损坏；文件系统 I/O 错误直接抛出，防止空库覆盖既有数据。
    const text = fs.readFileSync(file, "utf8");
    let parsed;
    try {
      parsed = text.trim() ? JSON.parse(text) : {};
    } catch (err) {
      // 损坏的文件必须先成功改名保留，改名失败时绝不以空库继续或允许写入覆盖原件。
      const backup = `${file}.corrupt-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
      try {
        fs.renameSync(file, backup);
      } catch (renameErr) {
        memo = null;
        const qErr = new Error("corrupt_quarantine_failed");
        qErr.code = "ALBUM_META_QUARANTINE_FAILED";
        qErr.cause = renameErr;
        throw qErr;
      }
      log(`[album-meta] unreadable store moved aside (${err && err.message ? err.message : "parse error"})`);
      const empty = emptyStoreData();
      memo = { stamp: stampOf(), data: empty };
      return empty;
    }
    const data = sanitizeData(parsed);
    memo = { stamp, data };
    return data;
  }

  function save(data) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    const buf = Buffer.from(JSON.stringify(data), "utf8");
    let fd = null;
    try {
      fd = fs.openSync(tmp, "w", 0o600);
      writeAllSync(fd, buf);
      try {
        fs.fsyncSync(fd);
      } catch (fsyncErr) {
        const ignorable = fsyncErr && (fsyncErr.code === "EINVAL" || fsyncErr.code === "EROFS" || fsyncErr.code === "ENOTSUP");
        if (!ignorable) throw fsyncErr;
      }
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(tmp, file);
    } catch (err) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
      try {
        fs.unlinkSync(tmp);
      } catch {}
      memo = null;
      throw err;
    }
    memo = { stamp: stampOf(), data };
  }

  // 同步完成整个读改写，期间不会让出事件循环。
  function mutate(fn) {
    const data = sanitizeData(load());
    const result = fn(data);
    save(data);
    return result;
  }

  function userAlbums(data, userId) {
    const uid = String(userId || "");
    if (!Object.prototype.hasOwnProperty.call(data.users, uid)) {
      data.users[uid] = { albums: Object.create(null) };
    }
    return data.users[uid].albums;
  }

  function dropEmptyUser(data, userId) {
    const uid = String(userId || "");
    if (Object.prototype.hasOwnProperty.call(data.users, uid) && Object.keys(data.users[uid].albums).length === 0) {
      delete data.users[uid];
    }
  }

  function forUser(userId) {
    const uid = String(userId || "");
    if (!isValidMetaKey(uid)) return new Map();
    const users = load().users;
    const rec = Object.prototype.hasOwnProperty.call(users, uid) ? users[uid] : null;
    const map = new Map();
    if (!rec) return map;
    for (const [albumId, e] of Object.entries(rec.albums)) {
      map.set(albumId, { pinned: e.pinned, tags: e.tags.slice() });
    }
    return map;
  }

  function update(userId, albumId, patch) {
    const uid = String(userId || "");
    const aid = String(albumId || "");
    if (!isValidMetaKey(uid) || !isValidMetaKey(aid)) throw new Error("invalid_meta_key");
    return mutate((data) => {
      const albums = userAlbums(data, uid);
      const exists = Object.prototype.hasOwnProperty.call(albums, aid);
      const prev = exists ? albums[aid] : { pinned: false, tags: [], updatedAt: 0 };
      if (!exists && Object.keys(albums).length >= MAX_ALBUMS_PER_USER) {
        const err = new Error("too_many_albums");
        err.code = "ALBUM_META_LIMIT";
        throw err;
      }
      let nextTags;
      if (Object.prototype.hasOwnProperty.call(patch, "tags")) {
        nextTags = patch.tags.slice();
      } else if (Object.prototype.hasOwnProperty.call(patch, "addTags") || Object.prototype.hasOwnProperty.call(patch, "removeTags")) {
        const removeSet = new Set((patch.removeTags || []).map(tagKey));
        const seen = new Set();
        nextTags = [];
        for (const t of prev.tags) {
          const k = tagKey(t);
          if (removeSet.has(k) || seen.has(k)) continue;
          seen.add(k);
          nextTags.push(t);
        }
        for (const t of patch.addTags || []) {
          const k = tagKey(t);
          if (seen.has(k)) continue;
          seen.add(k);
          nextTags.push(t);
        }
        if (nextTags.length > MAX_TAGS_PER_ALBUM) {
          const err = new Error(`每本相册最多 ${MAX_TAGS_PER_ALBUM} 个标签`);
          err.code = "ALBUM_TAG_LIMIT";
          throw err;
        }
      } else {
        nextTags = prev.tags.slice();
      }
      const next = {
        pinned: Object.prototype.hasOwnProperty.call(patch, "pinned") ? patch.pinned === true : prev.pinned,
        tags: nextTags,
        updatedAt: Date.now(),
      };
      if (!next.pinned && next.tags.length === 0) delete albums[aid];
      else albums[aid] = next;
      dropEmptyUser(data, uid);
      return { pinned: next.pinned, tags: next.tags.slice() };
    });
  }

  // 在当前账号的全部相册中重命名（to 为字符串）或删除（to 为 null）一个标签。
  function renameTag(userId, from, to) {
    const uid = String(userId || "");
    if (!isValidMetaKey(uid)) throw new Error("invalid_meta_key");
    const fromKey = tagKey(from);
    return mutate((data) => {
      const albums = userAlbums(data, uid);
      let changed = 0;
      for (const [aid, e] of Object.entries(albums)) {
        if (!e.tags.some((t) => tagKey(t) === fromKey)) continue;
        changed++;
        const seen = new Set();
        const tags = [];
        for (const t of e.tags) {
          const v = tagKey(t) === fromKey ? to : t;
          if (v == null) continue;
          if (seen.has(tagKey(v))) continue;
          seen.add(tagKey(v));
          tags.push(v);
        }
        if (!e.pinned && tags.length === 0) delete albums[aid];
        else albums[aid] = { pinned: e.pinned, tags: tags.slice(0, MAX_TAGS_PER_ALBUM), updatedAt: Date.now() };
      }
      dropEmptyUser(data, uid);
      return { changed };
    });
  }

  // 清理当前账号已不可见（已删除或已退出共享）的相册记录；opts.beforeTs 可保护查询期间并发写入的记录。
  function prune(userId, visibleAlbumIds, opts) {
    const uid = String(userId || "");
    if (!isValidMetaKey(uid)) return 0;
    const users = load().users;
    const rec = Object.prototype.hasOwnProperty.call(users, uid) ? users[uid] : null;
    if (!rec) return 0;
    const keep = new Set(visibleAlbumIds || []);
    const beforeTs = opts && Number.isFinite(opts.beforeTs) ? Number(opts.beforeTs) : Infinity;
    const isStale = (id, entry) => !keep.has(id) && (!entry || Number(entry.updatedAt || 0) < beforeTs);
    const stale = Object.entries(rec.albums)
      .filter(([id, entry]) => isStale(id, entry))
      .map(([id]) => id);
    if (stale.length === 0) return 0;
    return mutate((data) => {
      const albums = userAlbums(data, uid);
      let removed = 0;
      for (const id of stale) {
        if (Object.prototype.hasOwnProperty.call(albums, id) && isStale(id, albums[id])) {
          delete albums[id];
          removed++;
        }
      }
      dropEmptyUser(data, uid);
      return removed;
    });
  }

  function remove(userId, albumId) {
    const uid = String(userId || "");
    const aid = String(albumId || "");
    if (!isValidMetaKey(uid) || !isValidMetaKey(aid)) return false;
    const users = load().users;
    const rec = Object.prototype.hasOwnProperty.call(users, uid) ? users[uid] : null;
    if (!rec || !Object.prototype.hasOwnProperty.call(rec.albums, aid)) return false;
    return mutate((data) => {
      delete userAlbums(data, uid)[aid];
      dropEmptyUser(data, uid);
      return true;
    });
  }

  return { file, forUser, update, renameTag, prune, remove };
}

module.exports = {
  createAlbumMetaStore,
  normalizeTag,
  normalizeTagList,
  parseMetaPatch,
  MAX_TAGS_PER_ALBUM,
  MAX_TAG_LENGTH,
};
