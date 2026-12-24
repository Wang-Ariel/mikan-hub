const ASSET_VER = "__ASSET_VER__";
const CACHE_PREFIX = "family-hub-shell-";
const CACHE_NAME = `${CACHE_PREFIX}${ASSET_VER}`;
const THUMB_CACHE_PREFIX = "fh-thumbs-v1-u-";
const AVATAR_CACHE_PREFIX = "fh-avatars-v1-u-";
let THUMB_MAX_ENTRIES = 400;
let THUMB_MAX_BYTES = 40 * 1024 * 1024;
const THUMB_MAX_SINGLE_BYTES = 10 * 1024 * 1024;
const THUMB_FRESH_MAX_AGE_MS = 86400 * 1000;
// 连续滑图时复用最近一次 /api/family/me 校验结果的时长；任何认证边界都会立即作废。
const SESSION_VERIFY_TTL_MS = 20 * 1000;
const AUTH_SYNC_CHANNEL_NAME = "family-hub-auth-v1";
const AUTH_STATE_PATH_PREFIXES = ["/api/auth", "/api/oauth", "/api/family/auth", "/api/family/mobile", "/api/family/photos/binding"];
const AVATAR_MAX_ENTRIES = 64;
const AVATAR_MAX_SINGLE_BYTES = 2 * 1024 * 1024;
const AVATAR_FRESH_MAX_AGE_MS = 86400 * 1000;
const THUMB_USER_ID_RE = /^[A-Za-z0-9._-]{1,120}$/;
const THUMB_ASSET_PATH_RE = /^\/api\/family\/photos\/assets\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/thumbnail$/i;
const THUMB_PERSON_PATH_RE = /^\/api\/family\/photos\/people\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/thumbnail$/i;
const THUMB_VIEW_PATH_RE = /^\/api\/family\/photos\/assets\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/view$/i;
const AVATAR_PATH_RE = /^\/api\/avatars\/(?:me|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const SW_INSTANCE_ID = `sw_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
// 小橘传书 /drop 用同一脚本、独立作用域（scope=/drop）注册，只为锁屏通知拥有自己的推送订阅：
// 该实例不预缓存、不清理主应用缓存、不拦截任何请求，主应用的离线与缓存行为保持不变。
const IS_DROP_SCOPE = (() => {
  try {
    return new URL(self.registration.scope).pathname.replace(/\/+$/, "") === "/drop";
  } catch {
    return false;
  }
})();
const DROP_NOTIFY_KIND = "xiaoju-drop";
const DROP_PATH = "/drop";

let verifiedThumbUserId = "";
let verifiedMediaRev = "";
let thumbAuthEpoch = 0;
let thumbEntrySeq = 0;
let thumbOpChain = Promise.resolve();
let sessionVerifyInFlight = null;
let sessionVerifyInFlightEpoch = -1;
let sessionVerifySeq = 0;
// 破坏性认证边界计数：登出/清缓存/会话失效（整桶清空）、切号、媒体版本变更时递增；
// 冷启动首次建立身份不算边界。被 superseded 的媒体请求只有在边界未变时才可跟随最新一轮校验。
let authBoundarySeq = 0;
const SESSION_VERIFY_FOLLOW_MAX = 3;
let authSyncSeq = 0;
let sessionVerifiedAt = 0;
let sessionVerifiedEpoch = -1;
const activeThumbReaders = new Set();
// 缩略图 LRU 元数据只放内存：bucket -> { entries: Map(key -> { bytes, lastAccess }), totalBytes }。
// SW 重启后首次写入/淘汰时懒加载一次；命中只更新 lastAccess，不再读出重写 CacheStorage。
const thumbMetaByBucket = new Map();
const pendingThumbTouches = new Map();
const PENDING_THUMB_TOUCH_MAX = 2000;
let thumbAccessSeq = 0;

// 删除代际：精准清除时为资产记下序号；在此之前发起的读取/刷新完成后不得再把该资产写回缓存。
const assetEvictGens = new Map();
const ASSET_EVICT_GEN_MAX = 5000;
let thumbEvictSeq = 0;
let assetEvictFloor = 0;

function thumbAssetIdFromKey(key) {
  const m = /\/assets\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\//i.exec(String(key || ""));
  return m ? m[1].toLowerCase() : "";
}

function markAssetsEvicted(assetIds) {
  const seq = ++thumbEvictSeq;
  for (const id of assetIds) {
    assetEvictGens.delete(id);
    assetEvictGens.set(id, seq);
  }
  while (assetEvictGens.size > ASSET_EVICT_GEN_MAX) {
    const [oldestId, oldestSeq] = assetEvictGens.entries().next().value;
    assetEvictGens.delete(oldestId);
    assetEvictFloor = Math.max(assetEvictFloor, oldestSeq);
  }
  return seq;
}

// startSeq 为发起读取/刷新时的 thumbEvictSeq；缺失时一律拒写（fail closed）。
function isAssetWriteAllowed(cacheKeyUrl, startSeq) {
  const assetId = thumbAssetIdFromKey(cacheKeyUrl);
  if (!assetId) return true;
  if (typeof startSeq !== "number") return false;
  const gen = assetEvictGens.has(assetId) ? assetEvictGens.get(assetId) : assetEvictFloor;
  return startSeq >= gen;
}

function invalidateSessionVerifyTtl() {
  sessionVerifiedAt = 0;
  sessionVerifiedEpoch = -1;
}

function isSessionVerifyFresh() {
  return (
    Boolean(verifiedThumbUserId) &&
    Boolean(verifiedMediaRev) &&
    sessionVerifiedEpoch === thumbAuthEpoch &&
    sessionVerifiedAt > 0 &&
    Date.now() - sessionVerifiedAt < SESSION_VERIFY_TTL_MS
  );
}

function isAuthStatePath(pathname) {
  const p = String(pathname || "");
  return AUTH_STATE_PATH_PREFIXES.some((prefix) => p === prefix || p.startsWith(`${prefix}/`));
}

// 受保护媒体请求出现 401/403 时立即作废会话 TTL，下一次请求必须重新校验 /api/family/me。
async function fetchProtectedMedia(input, init) {
  const res = await fetch(input, init);
  if (res && (res.status === 401 || res.status === 403)) invalidateSessionVerifyTtl();
  return res;
}

function dropThumbMeta(bucketName) {
  if (bucketName) {
    thumbMetaByBucket.delete(bucketName);
    pendingThumbTouches.delete(bucketName);
  } else {
    thumbMetaByBucket.clear();
    pendingThumbTouches.clear();
  }
}

function setThumbMetaEntry(meta, key, bytes, lastAccess) {
  const prev = meta.entries.get(key);
  if (prev) meta.totalBytes = Math.max(0, meta.totalBytes - prev.bytes);
  const size = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  meta.entries.set(key, { bytes: size, lastAccess });
  meta.totalBytes += size;
}

function removeThumbMetaEntry(bucketName, key) {
  const meta = thumbMetaByBucket.get(bucketName);
  if (!meta) return;
  const prev = meta.entries.get(key);
  if (!prev) return;
  meta.entries.delete(key);
  meta.totalBytes = Math.max(0, meta.totalBytes - prev.bytes);
}

function touchThumbMeta(bucketName, key) {
  const seq = ++thumbAccessSeq;
  const meta = thumbMetaByBucket.get(bucketName);
  if (meta) {
    const entry = meta.entries.get(key);
    if (entry) entry.lastAccess = seq;
    return;
  }
  let pending = pendingThumbTouches.get(bucketName);
  if (!pending) {
    pending = new Map();
    pendingThumbTouches.set(bucketName, pending);
  }
  pending.delete(key);
  pending.set(key, seq);
  if (pending.size > PENDING_THUMB_TOUCH_MAX) pending.delete(pending.keys().next().value);
}

// 必须在 enqueueThumbOp 锁内调用。冷启动按 CacheStorage 插入顺序给出早于任何命中的访问序号。
async function loadThumbMetaLocked(cache, bucketName) {
  const existing = thumbMetaByBucket.get(bucketName);
  if (existing) return existing;
  const meta = { entries: new Map(), totalBytes: 0 };
  const keys = await cache.keys();
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i].url;
    setThumbMetaEntry(meta, key, await readEntryByteSize(cache, keys[i]), i - keys.length);
  }
  const pending = pendingThumbTouches.get(bucketName);
  if (pending) {
    for (const [key, seq] of pending) {
      const entry = meta.entries.get(key);
      if (entry) entry.lastAccess = seq;
    }
    pendingThumbTouches.delete(bucketName);
  }
  thumbMetaByBucket.set(bucketName, meta);
  return meta;
}

// 超限时用一次 keys() 对齐其它上下文（如页面侧整桶清理）造成的偏差；正常情况下不再读取任何条目。
async function reconcileThumbMetaLocked(cache, meta) {
  const keys = await cache.keys();
  const live = new Set();
  for (const reqKey of keys) {
    live.add(reqKey.url);
    if (!meta.entries.has(reqKey.url)) {
      setThumbMetaEntry(meta, reqKey.url, await readEntryByteSize(cache, reqKey), -Number.MAX_SAFE_INTEGER);
    }
  }
  for (const [key, entry] of Array.from(meta.entries)) {
    if (!live.has(key)) {
      meta.entries.delete(key);
      meta.totalBytes = Math.max(0, meta.totalBytes - entry.bytes);
    }
  }
}

function cancelActiveThumbReaders(opts) {
  const forceAll = Boolean(opts && opts.all);
  for (const entry of Array.from(activeThumbReaders)) {
    if (!forceAll && entry.epoch === thumbAuthEpoch) continue;
    activeThumbReaders.delete(entry);
    entry.canceled = true;
    try {
      if (entry.reader && typeof entry.reader.cancel === "function") {
        entry.reader.cancel().catch(() => {});
      }
    } catch {}
    try {
      if (entry.controller && typeof entry.controller.abort === "function") {
        entry.controller.abort();
      }
    } catch {}
  }
}

function cancelThumbResponseBody(res) {
  try {
    if (res && res.body && typeof res.body.cancel === "function") {
      res.body.cancel().catch(() => {});
    }
  } catch {}
}

function buildStaleAuthThumbResponse(reason) {
  return new Response(JSON.stringify({ statusCode: 401, error: String(reason || "stale_auth_epoch") }), {
    status: 401,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "private, no-store",
      "X-FH-SW-Stale-Auth": "1",
    },
  });
}

function buildOversizedThumbResponse() {
  return new Response(JSON.stringify({ statusCode: 413, error: "thumb_body_too_large" }), {
    status: 413,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "private, no-store",
      "X-FH-SW-Thumb-Oversized": "1",
    },
  });
}

function sanitizeThumbUserId(raw) {
  const s = String(raw || "").trim();
  return THUMB_USER_ID_RE.test(s) ? s : "";
}

function thumbBucketName(userId) {
  return `${THUMB_CACHE_PREFIX}${userId}`;
}

function avatarBucketName(userId) {
  return `${AVATAR_CACHE_PREFIX}${userId}`;
}

function enqueueThumbOp(fn) {
  const next = thumbOpChain.then(fn, fn);
  thumbOpChain = next.catch(() => {});
  return next;
}

function broadcastSwAuthInvalidated(reason, extra, expectedEpoch) {
  const guardEpoch = typeof expectedEpoch === "number" ? expectedEpoch : thumbAuthEpoch;
  if (guardEpoch !== thumbAuthEpoch) return Promise.resolve(false);
  return self.clients
    .matchAll({ type: "window", includeUncontrolled: true })
    .then((clients) => {
      // R2-M02: Recheck authorizing epoch IMMEDIATELY before posting after awaiting clients.matchAll()
      if (guardEpoch !== thumbAuthEpoch) return false;
      const payload = Object.assign(
        {
          type: "FAMILY_HUB_SW_AUTH_INVALIDATED",
          reason: String(reason || "auth_invalidated"),
          epoch: guardEpoch,
          swInstanceId: SW_INSTANCE_ID,
        },
        extra || {}
      );
      let sent = false;
      for (const client of clients) {
        if (guardEpoch !== thumbAuthEpoch) return false;
        try {
          client.postMessage(payload);
          sent = true;
        } catch {}
      }
      return sent;
    })
    .catch(() => false);
}

function purgeThumbBucketsExcept(keepUserId) {
  const keepName = keepUserId ? thumbBucketName(keepUserId) : "";
  return enqueueThumbOp(async () => {
    const keys = await caches.keys();
    const targets = keys.filter((k) => k.startsWith(THUMB_CACHE_PREFIX) && k !== keepName);
    await Promise.all(targets.map((k) => caches.delete(k).catch(() => false)));
    for (const k of targets) dropThumbMeta(k);
    return targets.length;
  });
}

function purgeAvatarBucketsExcept(keepUserId) {
  const keepName = keepUserId ? avatarBucketName(keepUserId) : "";
  return enqueueThumbOp(async () => {
    const keys = await caches.keys();
    const targets = keys.filter((k) => k.startsWith(AVATAR_CACHE_PREFIX) && k !== keepName);
    await Promise.all(targets.map((k) => caches.delete(k).catch(() => false)));
    return targets.length;
  });
}

function purgeAllThumbBuckets() {
  invalidateSessionVerifyTtl();
  thumbAuthEpoch += 1;
  authBoundarySeq += 1;
  sessionVerifySeq += 1;
  sessionVerifyInFlight = null;
  sessionVerifyInFlightEpoch = -1;
  verifiedThumbUserId = "";
  verifiedMediaRev = "";
  cancelActiveThumbReaders({ all: true });
  return Promise.all([purgeThumbBucketsExcept(""), purgeAvatarBucketsExcept("")]).then(
    ([thumbs, avatars]) => thumbs + avatars
  );
}

function advanceThumbMediaRev(uid, nextMediaRev, expectedEpoch) {
  const cleanRev = String(nextMediaRev || "").trim();
  if (!uid || !cleanRev) return { advanced: false, epoch: thumbAuthEpoch, purgePromise: Promise.resolve(0) };
  if (typeof expectedEpoch === "number" && expectedEpoch !== thumbAuthEpoch) {
    return { advanced: false, epoch: thumbAuthEpoch, purgePromise: Promise.resolve(0) };
  }
  if (verifiedThumbUserId !== uid || verifiedMediaRev === cleanRev) {
    return { advanced: false, epoch: thumbAuthEpoch, purgePromise: Promise.resolve(0) };
  }
  invalidateSessionVerifyTtl();
  thumbAuthEpoch += 1;
  authBoundarySeq += 1;
  const nextEpoch = thumbAuthEpoch;
  sessionVerifySeq += 1;
  sessionVerifyInFlight = null;
  sessionVerifyInFlightEpoch = -1;
  verifiedMediaRev = cleanRev;
  cancelActiveThumbReaders();
  return { advanced: true, epoch: nextEpoch, purgePromise: purgeThumbBucketsExcept("") };
}

function purgeStaleMediaRevEntries(uid, expectedMediaRev, expectedEpoch) {
  if (!uid) return Promise.resolve(0);
  const bucket = thumbBucketName(uid);
  return enqueueThumbOp(async () => {
    if (expectedEpoch !== thumbAuthEpoch || verifiedThumbUserId !== uid) return 0;
    if (!expectedMediaRev) {
      await caches.delete(bucket).catch(() => false);
      dropThumbMeta(bucket);
      return 1;
    }
    const hasBucket = await caches.has(bucket).catch(() => false);
    if (!hasBucket) return 0;
    const cache = await caches.open(bucket);
    const keys = await cache.keys();
    let removed = 0;
    for (const reqKey of keys) {
      if (expectedEpoch !== thumbAuthEpoch || verifiedThumbUserId !== uid) return removed;
      const resp = await cache.match(reqKey).catch(() => null);
      if (!resp) continue;
      const hitOwner = sanitizeThumbUserId(resp.headers.get("x-fh-thumb-owner"));
      const hitMediaRev = String(resp.headers.get("x-fh-thumb-media-rev") || "").trim();
      if (hitOwner !== uid || !hitMediaRev || hitMediaRev !== expectedMediaRev) {
        await cache.delete(reqKey).catch(() => false);
        removeThumbMetaEntry(bucket, reqKey.url);
        removed += 1;
      }
    }
    return removed;
  });
}

function purgeThumbBucketsIfEpoch(expectedEpoch, reason, expectedOwner) {
  if (typeof expectedEpoch === "number" && expectedEpoch !== thumbAuthEpoch) {
    return Promise.resolve(0);
  }
  const cleanExpectedOwner = sanitizeThumbUserId(expectedOwner);
  if (cleanExpectedOwner && verifiedThumbUserId && verifiedThumbUserId !== cleanExpectedOwner) {
    return Promise.resolve(0);
  }
  const prevOwner = verifiedThumbUserId || cleanExpectedOwner;
  const work = purgeAllThumbBuckets();
  const purgedEpoch = thumbAuthEpoch;
  return work.then((count) => {
    // R2-M02: Recheck post-purge epoch after awaiting cache deletion before broadcasting invalidation
    if (purgedEpoch !== thumbAuthEpoch || !prevOwner) return count;
    return broadcastSwAuthInvalidated(
      reason || "http_401",
      { invalidatedUserId: prevOwner, epoch: purgedEpoch },
      purgedEpoch
    ).then(() => count);
  });
}

function ensureVerifiedSession(opts) {
  const force = Boolean(opts && opts.force);
  const detailed = Boolean(opts && opts.detailed);
  const unwrap = (res) => {
    if (detailed) return res;
    return res && res.status === "ok" ? { uid: res.uid, epoch: res.epoch, mediaRev: res.mediaRev } : null;
  };
  if (!force && isSessionVerifyFresh()) {
    return Promise.resolve(
      unwrap({ status: "ok", uid: verifiedThumbUserId, epoch: thumbAuthEpoch, mediaRev: verifiedMediaRev })
    );
  }
  if (!force && sessionVerifyInFlight && sessionVerifyInFlightEpoch === thumbAuthEpoch) {
    return sessionVerifyInFlight.then(unwrap);
  }
  const startEpoch = thumbAuthEpoch;
  const mySeq = ++sessionVerifySeq;
  const isStillCurrent = () => startEpoch === thumbAuthEpoch && mySeq === sessionVerifySeq;

  const run = (async () => {
    let res;
    try {
      res = await fetch("/api/family/me", { credentials: "same-origin", cache: "no-store" });
    } catch {
      return isStillCurrent() ? { status: "invalid", epoch: thumbAuthEpoch } : { status: "superseded" };
    }
    if (!isStillCurrent()) return { status: "superseded" };
    if (!res || res.status === 401) {
      invalidateSessionVerifyTtl();
      if (!isStillCurrent()) return { status: "superseded" };
      const prevOwner = verifiedThumbUserId;
      const purgeWork = purgeAllThumbBuckets();
      const purgedEpoch = thumbAuthEpoch;
      await purgeWork;
      if (purgedEpoch !== thumbAuthEpoch) return { status: "superseded" };
      if (prevOwner) {
        await broadcastSwAuthInvalidated(
          "session_401",
          { invalidatedUserId: prevOwner, epoch: purgedEpoch },
          purgedEpoch
        );
      }
      if (purgedEpoch !== thumbAuthEpoch) return { status: "superseded" };
      return { status: "invalid", epoch: purgedEpoch };
    }
    if (!res.ok) {
      return isStillCurrent() ? { status: "invalid", epoch: thumbAuthEpoch } : { status: "superseded" };
    }
    let data = null;
    try {
      data = await res.json();
    } catch {
      return isStillCurrent() ? { status: "invalid", epoch: thumbAuthEpoch } : { status: "superseded" };
    }
    if (!isStillCurrent()) return { status: "superseded" };
    if (!data || data.authenticated !== true || !data.user) {
      if (!isStillCurrent()) return { status: "superseded" };
      const prevOwner = verifiedThumbUserId;
      const purgeWork = purgeAllThumbBuckets();
      const purgedEpoch = thumbAuthEpoch;
      await purgeWork;
      if (purgedEpoch !== thumbAuthEpoch) return { status: "superseded" };
      if (prevOwner) {
        await broadcastSwAuthInvalidated(
          "session_unauthenticated",
          { invalidatedUserId: prevOwner, epoch: purgedEpoch },
          purgedEpoch
        );
      }
      if (purgedEpoch !== thumbAuthEpoch) return { status: "superseded" };
      return { status: "invalid", epoch: purgedEpoch };
    }
    const uid = sanitizeThumbUserId(data.user.id);
    const nextMediaRev = typeof data.mediaRev === "string" ? data.mediaRev.trim() : "";
    if (!uid || !nextMediaRev) {
      if (!isStillCurrent()) return { status: "superseded" };
      const purgeWork = purgeAllThumbBuckets();
      const purgedEpoch = thumbAuthEpoch;
      await purgeWork;
      if (purgedEpoch !== thumbAuthEpoch) return { status: "superseded" };
      return { status: "invalid", epoch: purgedEpoch };
    }
    if (!isStillCurrent()) return { status: "superseded" };

    if (verifiedThumbUserId && verifiedThumbUserId !== uid) {
      const prevOwner = verifiedThumbUserId;
      thumbAuthEpoch += 1;
      authBoundarySeq += 1;
      const activeEpoch = thumbAuthEpoch;
      verifiedThumbUserId = uid;
      verifiedMediaRev = nextMediaRev;
      cancelActiveThumbReaders();
      await Promise.all([purgeThumbBucketsExcept(uid), purgeAvatarBucketsExcept(uid)]);
      if (activeEpoch !== thumbAuthEpoch) return { status: "superseded" };
      await purgeStaleMediaRevEntries(uid, nextMediaRev, activeEpoch);
      if (activeEpoch !== thumbAuthEpoch) return { status: "superseded" };
      await broadcastSwAuthInvalidated(
        "account_switch",
        { userId: uid, invalidatedUserId: prevOwner, epoch: activeEpoch },
        activeEpoch
      );
      if (activeEpoch !== thumbAuthEpoch) return { status: "superseded" };
      return { status: "ok", uid, epoch: activeEpoch, mediaRev: nextMediaRev };
    }
    if (verifiedThumbUserId === uid && verifiedMediaRev !== nextMediaRev) {
      thumbAuthEpoch += 1;
      authBoundarySeq += 1;
      const activeEpoch = thumbAuthEpoch;
      verifiedMediaRev = nextMediaRev;
      cancelActiveThumbReaders();
      await purgeThumbBucketsExcept("");
      if (activeEpoch !== thumbAuthEpoch) return { status: "superseded" };
      return { status: "ok", uid, epoch: activeEpoch, mediaRev: nextMediaRev };
    }
    if (!verifiedThumbUserId) {
      thumbAuthEpoch += 1;
      const activeEpoch = thumbAuthEpoch;
      verifiedThumbUserId = uid;
      verifiedMediaRev = nextMediaRev;
      cancelActiveThumbReaders();
      await Promise.all([purgeThumbBucketsExcept(uid), purgeAvatarBucketsExcept(uid)]);
      if (activeEpoch !== thumbAuthEpoch) return { status: "superseded" };
      await purgeStaleMediaRevEntries(uid, nextMediaRev, activeEpoch);
      if (activeEpoch !== thumbAuthEpoch) return { status: "superseded" };
      return { status: "ok", uid, epoch: activeEpoch, mediaRev: nextMediaRev };
    }
    return { status: "ok", uid: verifiedThumbUserId, epoch: thumbAuthEpoch, mediaRev: verifiedMediaRev };
  })()
    .then((res) => {
      // 身份建立/切号/媒体版本分支会等待异步清理；期间若已有更新一轮校验（如另一条 AUTH_SYNC）开始，
      // 本轮结果即被取代：不得写 TTL、不得向等待者返回 ok，交由最新一轮校验决定。
      if (res && res.status === "ok" && mySeq !== sessionVerifySeq) return { status: "superseded" };
      if (
        res &&
        res.status === "ok" &&
        res.epoch === thumbAuthEpoch &&
        res.uid === verifiedThumbUserId &&
        res.mediaRev === verifiedMediaRev
      ) {
        sessionVerifiedAt = Date.now();
        sessionVerifiedEpoch = res.epoch;
      }
      return res;
    })
    .finally(() => {
    if (sessionVerifyInFlight === run) {
      sessionVerifyInFlight = null;
      sessionVerifyInFlightEpoch = -1;
    }
  });
  sessionVerifyInFlight = run;
  sessionVerifyInFlightEpoch = startEpoch;
  return run.then(unwrap);
}

// 冷启动时 clients.claim() 触发的 FAMILY_HUB_AUTH_SYNC（以及其它标签页的同步）会强制发起新一轮校验，
// 令首批媒体请求所等待的校验变为 superseded。若期间未跨越任何破坏性认证边界，则有界地跟随最新一轮校验，
// 而不是把首批缩略图误判为 401；一旦跨越边界、跟随次数耗尽或最新一轮校验未通过，一律 fail closed。
// 校验或其异步缓存清理（如 caches.keys()）抛错时记录诊断并返回 status: "error"，由调用方受控地 fail closed。
async function verifySessionForMediaFetch() {
  const startBoundary = authBoundarySeq;
  try {
    let result = await ensureVerifiedSession({ detailed: true });
    let followed = false;
    for (let i = 0; i < SESSION_VERIFY_FOLLOW_MAX && result && result.status === "superseded"; i++) {
      if (authBoundarySeq !== startBoundary) return { status: "superseded" };
      followed = true;
      result = await (sessionVerifyInFlight || ensureVerifiedSession({ detailed: true }));
    }
    if (!result || result.status === "superseded") return { status: "superseded" };
    if (followed && (authBoundarySeq !== startBoundary || result.status !== "ok")) return { status: "superseded" };
    return result;
  } catch (err) {
    console.warn("[family-sw] 媒体请求的会话校验失败，按未授权处理", (err && err.message) || String(err));
    return { status: "error", reason: "verification_error" };
  }
}

function isStrictlyNetworkOnlyRequest(request, url) {
  const p = url.pathname || "/";
  if (p === "/api/auth" || p.startsWith("/api/auth/")) return true;
  if (p === "/api/family/auth" || p.startsWith("/api/family/auth/")) return true;
  if (p === "/api/family/mobile" || p.startsWith("/api/family/mobile/")) return true;
  if (p === "/api/family/me" || p === "/api/family/cache-rev") return true;
  if (p === "/api/family/notifications/stream") return true;
  if (p === "/api/shares" || p.startsWith("/api/shares/")) return true;
  if (p === "/api/family/shares" || p.startsWith("/api/family/shares/")) return true;
  if (p === "/api/family/photos/desktop-uploader.zip") return true;
  // 小橘传书（/drop PWA 与 /api/drop/*）与桌面端登录配对：条目、文件内容、SSE 与登录确认一律直连网络，绝不进入任何缓存。
  if (p === "/drop" || p.startsWith("/drop/") || p === "/api/drop" || p.startsWith("/api/drop/")) return true;
  if (p === "/api/desktop" || p.startsWith("/api/desktop/") || p === "/desktop-auth") return true;
  if (/^\/api\/family\/photos\/assets\/[^/]+\/download$/i.test(p)) return true;
  const accept = (request.headers && request.headers.get("accept")) || "";
  if (accept.toLowerCase().includes("text/event-stream")) return true;
  if (request.headers && request.headers.has("range")) return true;
  return false;
}

function isCacheablePhotoThumbnailRequest(request, url) {
  if (isStrictlyNetworkOnlyRequest(request, url)) return false;
  const p = url.pathname || "";
  if (THUMB_ASSET_PATH_RE.test(p)) return true;
  if (THUMB_PERSON_PATH_RE.test(p)) return true;
  if (THUMB_VIEW_PATH_RE.test(p) && url.searchParams.get("type") === "image") return true;
  return false;
}

function isCacheableAvatarRequest(request, url) {
  if (isStrictlyNetworkOnlyRequest(request, url)) return false;
  const p = url.pathname || "";
  return AVATAR_PATH_RE.test(p);
}

function isCacheableAvatarResponse(res) {
  if (!res || res.status !== 200) return false;
  if (res.type !== "basic") return false;
  const cc = (res.headers.get("cache-control") || "").toLowerCase();
  if (cc.includes("no-store")) return false;
  const ct = (res.headers.get("content-type") || "").toLowerCase();
  if (!ct.startsWith("image/")) return false;
  return true;
}

function isRevocableThumbRequest(url, cachedResp) {
  if (url && url.searchParams && url.searchParams.has("albumId")) return true;
  if (cachedResp && cachedResp.headers) {
    if (cachedResp.headers.get("x-fh-thumb-revocable") === "1") return true;
    const cc = (cachedResp.headers.get("cache-control") || "").toLowerCase();
    if (cc.includes("no-cache") || cc.includes("must-revalidate")) return true;
  }
  return false;
}

function isCacheableShellResponse(res) {
  if (!res || res.status !== 200) return false;
  if (res.type !== "basic") return false;
  const cc = (res.headers.get("cache-control") || "").toLowerCase();
  if (cc.includes("no-store")) return false;
  return true;
}

function isCacheableThumbResponse(res, expectedUid, expectedMediaRev) {
  if (!res || res.status !== 200) return false;
  if (res.type !== "basic") return false;
  const cc = (res.headers.get("cache-control") || "").toLowerCase();
  if (cc.includes("no-store")) return false;
  const ct = (res.headers.get("content-type") || "").toLowerCase();
  if (!ct.startsWith("image/")) return false;
  if (expectedUid) {
    const respOwner = sanitizeThumbUserId(res.headers.get("x-fh-thumb-owner"));
    if (respOwner !== expectedUid) return false;
  }
  if (!expectedMediaRev) return false;
  const respMediaRev = String(res.headers.get("x-fh-thumb-media-rev") || "").trim();
  if (respMediaRev !== expectedMediaRev) return false;
  return true;
}

async function readEntryByteSize(cache, reqKey) {
  try {
    const resp = await cache.match(reqKey);
    if (!resp) return 0;
    const hBytes = parseInt(resp.headers.get("x-fh-thumb-bytes") || "", 10);
    if (Number.isFinite(hBytes) && hBytes > 0) return hBytes;
    const cl = parseInt(resp.headers.get("content-length") || "", 10);
    if (Number.isFinite(cl) && cl > 0) return cl;
    return 0;
  } catch {
    return 0;
  }
}

async function evictThumbBucketLruLocked(bucketName, maxEntries, maxBytes, isFenceValid) {
  if (isFenceValid && !isFenceValid()) return;
  const cache = await caches.open(bucketName);
  if (isFenceValid && !isFenceValid()) return;
  const meta = await loadThumbMetaLocked(cache, bucketName);
  if (meta.entries.size <= maxEntries && meta.totalBytes <= maxBytes) return;
  if (isFenceValid && !isFenceValid()) return;
  await reconcileThumbMetaLocked(cache, meta);
  const victims = Array.from(meta.entries).sort((a, b) => a[1].lastAccess - b[1].lastAccess);
  for (let i = 0; i < victims.length && (meta.entries.size > maxEntries || meta.totalBytes > maxBytes); i++) {
    if (isFenceValid && !isFenceValid()) return;
    try {
      // true = 已删除，false = 条目已不在缓存（如被页面侧清理）；两者都说明它已不占容量。
      await cache.delete(victims[i][0]);
    } catch (err) {
      console.warn("[family-sw] 缩略图淘汰失败，保留统计", err && err.message);
      continue;
    }
    removeThumbMetaEntry(bucketName, victims[i][0]);
  }
}

function evictSingleThumbEntry(bucketName, cacheKeyUrl, expectedUid, expectedEpoch) {
  return enqueueThumbOp(async () => {
    if (expectedEpoch !== thumbAuthEpoch || verifiedThumbUserId !== expectedUid) return;
    const cache = await caches.open(bucketName);
    if (expectedEpoch !== thumbAuthEpoch || verifiedThumbUserId !== expectedUid) return;
    try {
      await cache.delete(cacheKeyUrl);
    } catch (err) {
      console.warn("[family-sw] 缩略图清除失败", err && err.message);
      return;
    }
    removeThumbMetaEntry(bucketName, cacheKeyUrl);
  });
}

async function storeThumbBuffer(bucketName, cacheKeyUrl, buf, headersSource, statusText, expectedUid, expectedEpoch, expectedMediaRev, startEvictSeq) {
  if (!expectedMediaRev) return;
  if (!buf || buf.byteLength === 0 || buf.byteLength > THUMB_MAX_SINGLE_BYTES) return;
  const isFenceValid = () =>
    expectedEpoch === thumbAuthEpoch &&
    verifiedThumbUserId === expectedUid &&
    verifiedMediaRev === expectedMediaRev &&
    isAssetWriteAllowed(cacheKeyUrl, startEvictSeq);
  if (!isFenceValid()) return;

  const headers = new Headers(headersSource);
  headers.set("x-fh-thumb-bytes", String(buf.byteLength));
  headers.set("x-fh-thumb-at", String(Date.now()));
  headers.set("x-fh-thumb-rev", String(++thumbEntrySeq));
  headers.set("x-fh-thumb-owner", expectedUid);
  headers.set("x-fh-thumb-media-rev", expectedMediaRev);
  const wrapped = new Response(buf, {
    status: 200,
    statusText: statusText || "OK",
    headers,
  });

  await enqueueThumbOp(async () => {
    if (!isFenceValid()) return;
    const cache = await caches.open(bucketName);
    if (!isFenceValid()) return;
    await cache.delete(cacheKeyUrl).catch(() => false);
    // R2-B02: Re-verify owner / epoch / mediaRev IMMEDIATELY before cache.put() after async open/delete
    if (!isFenceValid()) return;
    await cache.put(cacheKeyUrl, wrapped);
    const meta = await loadThumbMetaLocked(cache, bucketName);
    setThumbMetaEntry(meta, cacheKeyUrl, buf.byteLength, ++thumbAccessSeq);
    if (!isFenceValid()) return;
    await evictThumbBucketLruLocked(bucketName, THUMB_MAX_ENTRIES, THUMB_MAX_BYTES, isFenceValid);
  });
}

async function storeThumbResponse(bucketName, cacheKeyUrl, res, expectedUid, expectedEpoch, expectedMediaRev, controller, startEvictSeq) {
  if (!expectedMediaRev) {
    cancelThumbResponseBody(res);
    return;
  }
  const isFenceValid = () =>
    expectedEpoch === thumbAuthEpoch &&
    verifiedThumbUserId === expectedUid &&
    verifiedMediaRev === expectedMediaRev;
  let readRes;
  try {
    readRes = await readBoundedThumbBody(res, isFenceValid, { epoch: expectedEpoch, controller: controller || null });
  } catch {
    cancelThumbResponseBody(res);
    return;
  }
  if (!readRes || readRes.aborted || readRes.oversized || !readRes.buffer || !isFenceValid()) return;
  await storeThumbBuffer(
    bucketName,
    cacheKeyUrl,
    readRes.buffer,
    res.headers,
    res.statusText,
    expectedUid,
    expectedEpoch,
    expectedMediaRev,
    startEvictSeq
  );
}

async function readBoundedThumbBody(res, isStillValid, opts) {
  const epoch = opts && typeof opts.epoch === "number" ? opts.epoch : thumbAuthEpoch;
  const controller = opts && opts.controller ? opts.controller : null;
  const maxBytes =
    opts && typeof opts.maxBytes === "number" && opts.maxBytes > 0 ? opts.maxBytes : THUMB_MAX_SINGLE_BYTES;
  if (!isStillValid()) {
    try {
      if (res && res.body && typeof res.body.cancel === "function") res.body.cancel().catch(() => {});
    } catch {}
    return { aborted: true };
  }
  // R2-B02: Reject known >maxBytes payloads before buffering or exposing any prefix bytes
  const clHeader = res && res.headers ? parseInt(res.headers.get("content-length") || "", 10) : NaN;
  if (Number.isFinite(clHeader) && clHeader > maxBytes) {
    try {
      if (res && res.body && typeof res.body.cancel === "function") await res.body.cancel().catch(() => {});
    } catch {}
    return { aborted: false, oversized: true };
  }
  if (res && res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const entry = { reader, epoch, controller, canceled: false };
    activeThumbReaders.add(entry);
    const chunks = [];
    let totalBytes = 0;
    try {
      // R4-THUMB-BACKGROUND-CANCEL (R5 fix): Re-check validity immediately after registration to avoid any TOCTOU gap
      if (!isStillValid()) {
        if (!entry.canceled) {
          entry.canceled = true;
          await reader.cancel().catch(() => {});
        }
        return { aborted: true };
      }
      while (true) {
        const step = await reader.read();
        if (!isStillValid() || entry.canceled) {
          if (!entry.canceled) {
            entry.canceled = true;
            await reader.cancel().catch(() => {});
          }
          return { aborted: true };
        }
        if (step.done) break;
        const val = step.value;
        if (!val || !val.byteLength) continue;
        const view = val instanceof Uint8Array ? val : new Uint8Array(val.buffer, val.byteOffset || 0, val.byteLength);
        if (totalBytes + view.byteLength > maxBytes) {
          // R2-B02: Never stream prefix bytes for >maxBytes bodies — cancel upstream and return controlled error
          try {
            if (!entry.canceled) {
              entry.canceled = true;
              await reader.cancel().catch(() => {});
            }
          } catch {}
          return { aborted: false, oversized: true };
        }
        chunks.push(view);
        totalBytes += view.byteLength;
      }
    } catch (err) {
      const wasCanceled = entry.canceled;
      if (!entry.canceled) {
        entry.canceled = true;
        reader.cancel().catch(() => {});
      }
      if (wasCanceled || !isStillValid()) return { aborted: true };
      throw err;
    } finally {
      activeThumbReaders.delete(entry);
    }
    if (!isStillValid() || entry.canceled) return { aborted: true };
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    if (!isStillValid() || entry.canceled) return { aborted: true };
    return { aborted: false, oversized: false, buffer: merged.buffer };
  }
  let buf;
  try {
    buf = await res.arrayBuffer();
  } catch (err) {
    if (!isStillValid()) return { aborted: true };
    throw err;
  }
  if (!isStillValid()) return { aborted: true };
  if (buf.byteLength > maxBytes) {
    return { aborted: false, oversized: true };
  }
  return {
    aborted: false,
    oversized: false,
    buffer: buf,
  };
}

async function deliverVerifiedThumbNetworkResponse(event, res, opts) {
  const uid = opts.uid || "";
  const epoch = opts.epoch;
  const mediaRev = opts.mediaRev || "";
  const isStillValid = () =>
    epoch === thumbAuthEpoch &&
    verifiedThumbUserId === uid &&
    (uid ? verifiedMediaRev === mediaRev : true);

  if (res.status !== 200 && res.status !== 206) {
    if (!isStillValid()) return buildStaleAuthThumbResponse("stale_auth_epoch");
    return res;
  }

  // R2-B02: Read bounded thumbnail body bytes to EOF BEFORE delivering to the page OR writing to CacheStorage,
  // then re-verify initiating owner & epoch against live SW state so a switch during body transfer aborts BOTH!
  // Bodies exceeding the 10 MiB cap are aborted with a controlled 413 error without exposing ANY prefix bytes.
  const readRes = await readBoundedThumbBody(res, isStillValid, { epoch, controller: opts.controller || null });
  if (!readRes || readRes.aborted || !isStillValid()) {
    return buildStaleAuthThumbResponse("stale_auth_epoch");
  }
  if (readRes.oversized) {
    return buildOversizedThumbResponse();
  }
  const buf = readRes.buffer;
  if (!buf || buf.byteLength > THUMB_MAX_SINGLE_BYTES) {
    return buildOversizedThumbResponse();
  }
  if (!isStillValid()) {
    return buildStaleAuthThumbResponse("stale_auth_epoch");
  }
  const respHeaders = new Headers(res.headers);
  if (
    opts.cacheable &&
    opts.bucketName &&
    opts.cacheKeyUrl &&
    uid &&
    mediaRev &&
    buf.byteLength > 0 &&
    buf.byteLength <= THUMB_MAX_SINGLE_BYTES
  ) {
    const cacheBuf = buf.slice(0);
    const cacheHeaders = new Headers(res.headers);
    const cacheStatusText = res.statusText;
    const writeTask = () => {
      if (!isStillValid()) return undefined;
      return storeThumbBuffer(
        opts.bucketName,
        opts.cacheKeyUrl,
        cacheBuf,
        cacheHeaders,
        cacheStatusText,
        uid,
        epoch,
        mediaRev,
        opts.evictSeq
      );
    };
    event.waitUntil(opts.preStorePromise ? opts.preStorePromise.then(writeTask) : writeTask());
  }
  return new Response(buf, {
    status: res.status,
    statusText: res.statusText,
    headers: respHeaders,
  });
}

function applyThumb304Update(
  bucketName,
  cacheKeyUrl,
  sentEtag,
  expectedEntryRev,
  freshEtag,
  expectedUid,
  expectedEpoch,
  expectedMediaRev,
  startEvictSeq
) {
  const isFenceValid = () =>
    expectedEpoch === thumbAuthEpoch &&
    verifiedThumbUserId === expectedUid &&
    verifiedMediaRev === expectedMediaRev &&
    isAssetWriteAllowed(cacheKeyUrl, startEvictSeq);
  return enqueueThumbOp(async () => {
    if (!isFenceValid()) return false;
    const cache = await caches.open(bucketName);
    if (!isFenceValid()) return false;
    const cur = await cache.match(cacheKeyUrl);
    if (!cur || !isFenceValid()) return false;
    const curRev = cur.headers.get("x-fh-thumb-rev") || "";
    const curEtag = cur.headers.get("etag") || "";
    const curMediaRev = String(cur.headers.get("x-fh-thumb-media-rev") || "").trim();
    if (!expectedMediaRev || curMediaRev !== expectedMediaRev) return false;
    if (expectedEntryRev && curRev !== expectedEntryRev) return false;
    if (sentEtag && curEtag !== sentEtag) return false;
    const buf = await cur.arrayBuffer().catch(() => null);
    if (!buf || !isFenceValid()) return false;
    const h = new Headers(cur.headers);
    h.set("x-fh-thumb-at", String(Date.now()));
    if (freshEtag) h.set("etag", freshEtag);
    await cache.delete(cacheKeyUrl).catch(() => false);
    // R2-B02: Re-verify owner / epoch / mediaRev IMMEDIATELY before cache.put()
    if (!isFenceValid()) return false;
    await cache.put(cacheKeyUrl, new Response(buf, { status: 200, statusText: cur.statusText, headers: h }));
    const meta = thumbMetaByBucket.get(bucketName);
    if (meta) setThumbMetaEntry(meta, cacheKeyUrl, buf.byteLength, ++thumbAccessSeq);
    return true;
  });
}

async function revalidateThumbInBackground(request, bucketName, cacheKeyUrl, cachedResp, expectedUid, expectedEpoch, expectedMediaRev) {
  const evictSeqAtStart = thumbEvictSeq;
  let netRes = null;
  let handedToStore = false;
  const bgController = typeof AbortController === "function" ? new AbortController() : null;
  const bgEntry = bgController
    ? { reader: null, epoch: expectedEpoch, controller: bgController, canceled: false }
    : null;
  if (bgEntry) {
    activeThumbReaders.add(bgEntry);
    if (
      expectedEpoch !== thumbAuthEpoch ||
      verifiedThumbUserId !== expectedUid ||
      verifiedMediaRev !== expectedMediaRev
    ) {
      activeThumbReaders.delete(bgEntry);
      bgEntry.canceled = true;
      try {
        bgController.abort();
      } catch {}
      return;
    }
  }
  try {
    const sentEtag = cachedResp.headers.get("etag") || "";
    const cachedRev = cachedResp.headers.get("x-fh-thumb-rev") || "";
    const fetchInit = { credentials: "same-origin", cache: "no-store" };
    if (bgController) fetchInit.signal = bgController.signal;
    if (sentEtag) fetchInit.headers = { "If-None-Match": sentEtag };
    netRes = await fetchProtectedMedia(request.url, fetchInit);
    if (netRes.status === 401) {
      cancelThumbResponseBody(netRes);
      await purgeThumbBucketsIfEpoch(expectedEpoch, "http_401", expectedUid);
      return;
    }
    if (expectedEpoch !== thumbAuthEpoch || verifiedThumbUserId !== expectedUid || verifiedMediaRev !== expectedMediaRev) {
      cancelThumbResponseBody(netRes);
      return;
    }
    if (netRes.status === 403 || netRes.status === 404 || netRes.status === 410) {
      cancelThumbResponseBody(netRes);
      await evictSingleThumbEntry(bucketName, cacheKeyUrl, expectedUid, expectedEpoch);
      return;
    }
    const respOwner = sanitizeThumbUserId(netRes.headers.get("x-fh-thumb-owner"));
    if (respOwner && respOwner !== expectedUid) {
      cancelThumbResponseBody(netRes);
      await purgeThumbBucketsIfEpoch(expectedEpoch, "owner_mismatch", expectedUid);
      return;
    }
    const respMediaRev = String(netRes.headers.get("x-fh-thumb-media-rev") || "").trim();
    if (respMediaRev && respMediaRev !== expectedMediaRev) {
      cancelThumbResponseBody(netRes);
      const adv = advanceThumbMediaRev(expectedUid, respMediaRev, expectedEpoch);
      await adv.purgePromise;
      return;
    }
    if (netRes.status === 304) {
      cancelThumbResponseBody(netRes);
      if (respOwner !== expectedUid || respMediaRev !== expectedMediaRev) return;
      await applyThumb304Update(
        bucketName,
        cacheKeyUrl,
        sentEtag,
        cachedRev,
        netRes.headers.get("etag") || "",
        expectedUid,
        expectedEpoch,
        expectedMediaRev,
        evictSeqAtStart
      );
      return;
    }
    if (isCacheableThumbResponse(netRes, expectedUid, expectedMediaRev)) {
      // R4-THUMB-BACKGROUND-CANCEL: Pass netRes directly (never netRes.clone()) so aborting on >10 MiB oversize
      // or mid-stream auth/epoch switch cancels the sole underlying fetch stream immediately without hanging.
      handedToStore = true;
      await storeThumbResponse(
        bucketName,
        cacheKeyUrl,
        netRes,
        expectedUid,
        expectedEpoch,
        expectedMediaRev,
        bgController,
        evictSeqAtStart
      );
    } else {
      cancelThumbResponseBody(netRes);
    }
  } catch {
    if (netRes && !handedToStore) cancelThumbResponseBody(netRes);
  } finally {
    if (bgEntry) activeThumbReaders.delete(bgEntry);
  }
}

async function handleThumbFetch(event, request, url) {
  const evictSeqAtStart = thumbEvictSeq;
  // R2-B02: Capture identity & epoch BEFORE session verification so superseded verification never falls back under a new account!
  const startUserId = verifiedThumbUserId;
  const verifyResult = await verifySessionForMediaFetch();
  if (!verifyResult || verifyResult.status === "superseded") {
    return buildStaleAuthThumbResponse("superseded_verification");
  }
  if (verifyResult.status === "error") {
    return buildStaleAuthThumbResponse(verifyResult.reason);
  }
  if (verifyResult.status !== "ok") {
    // Only allow unauthenticated pass-through when the request started unauthenticated AND no newer auth epoch took over.
    if (startUserId || verifyResult.epoch !== thumbAuthEpoch || verifiedThumbUserId) {
      return buildStaleAuthThumbResponse(startUserId ? "session_invalidated" : "stale_auth_epoch");
    }
    const fallbackEpoch = verifyResult.epoch;
    const res = await fetchProtectedMedia(request.url, { credentials: "same-origin", cache: "no-store" });
    if (res.status === 401) {
      event.waitUntil(purgeThumbBucketsIfEpoch(fallbackEpoch, "http_401", ""));
      return res;
    }
    const respOwner = sanitizeThumbUserId(res.headers.get("x-fh-thumb-owner"));
    if (
      (fallbackEpoch !== thumbAuthEpoch || verifiedThumbUserId) &&
      (res.status === 200 || res.status === 206 || res.status === 304)
    ) {
      return buildStaleAuthThumbResponse("stale_auth_epoch");
    }
    if (respOwner && (!verifiedThumbUserId || respOwner !== verifiedThumbUserId)) {
      event.waitUntil(purgeThumbBucketsIfEpoch(fallbackEpoch, "owner_mismatch", verifiedThumbUserId));
      return buildStaleAuthThumbResponse("owner_mismatch");
    }
    return deliverVerifiedThumbNetworkResponse(event, res, {
      evictSeq: evictSeqAtStart,
      uid: "",
      epoch: fallbackEpoch,
      mediaRev: "",
      cacheable: false,
    });
  }
  if (startUserId && verifyResult.uid !== startUserId) {
    return buildStaleAuthThumbResponse("account_switched");
  }
  if (
    verifyResult.epoch !== thumbAuthEpoch ||
    verifiedThumbUserId !== verifyResult.uid ||
    !verifyResult.mediaRev ||
    verifiedMediaRev !== verifyResult.mediaRev
  ) {
    return buildStaleAuthThumbResponse("stale_auth_epoch");
  }

  const { uid, epoch, mediaRev } = verifyResult;
  const bucketName = thumbBucketName(uid);
  const cacheKeyUrl = url.href;

  let cached = null;
  try {
    if (epoch === thumbAuthEpoch && verifiedThumbUserId === uid && verifiedMediaRev === mediaRev) {
      const cache = await caches.open(bucketName);
      const hit = await cache.match(cacheKeyUrl);
      if (hit && epoch === thumbAuthEpoch && verifiedThumbUserId === uid && verifiedMediaRev === mediaRev) {
        const hitOwner = sanitizeThumbUserId(hit.headers.get("x-fh-thumb-owner"));
        const hitMediaRev = String(hit.headers.get("x-fh-thumb-media-rev") || "").trim();
        if (hitOwner === uid && hitMediaRev === mediaRev) {
          cached = hit;
        } else {
          event.waitUntil(purgeStaleMediaRevEntries(uid, mediaRev, epoch));
        }
      }
    }
  } catch {}

  if (cached) {
    if (isRevocableThumbRequest(url, cached)) {
      const sentEtag = cached.headers.get("etag") || "";
      const cachedRev = cached.headers.get("x-fh-thumb-rev") || "";
      const fetchInit = { credentials: "same-origin", cache: "no-store" };
      if (sentEtag) fetchInit.headers = { "If-None-Match": sentEtag };
      const netRes = await fetchProtectedMedia(request.url, fetchInit);
      if (netRes.status === 401) {
        event.waitUntil(purgeThumbBucketsIfEpoch(epoch, "http_401", uid));
        return netRes;
      }
      // R2-B02: Cross-epoch or cross-account stale response must NEITHER be written NOR returned to the page!
      if (epoch !== thumbAuthEpoch || verifiedThumbUserId !== uid) {
        cancelThumbResponseBody(netRes);
        return buildStaleAuthThumbResponse("stale_auth_epoch");
      }
      if (netRes.status === 403 || netRes.status === 404 || netRes.status === 410) {
        event.waitUntil(evictSingleThumbEntry(bucketName, cacheKeyUrl, uid, epoch));
        return netRes;
      }
      const respOwner = sanitizeThumbUserId(netRes.headers.get("x-fh-thumb-owner"));
      if (respOwner && respOwner !== uid) {
        cancelThumbResponseBody(netRes);
        event.waitUntil(purgeThumbBucketsIfEpoch(epoch, "owner_mismatch", uid));
        return buildStaleAuthThumbResponse("owner_mismatch");
      }
      const respMediaRev = String(netRes.headers.get("x-fh-thumb-media-rev") || "").trim();
      if (respMediaRev && respMediaRev !== mediaRev) {
        if (verifiedMediaRev !== mediaRev) {
          return buildStaleAuthThumbResponse("stale_media_rev");
        }
        const adv = advanceThumbMediaRev(uid, respMediaRev, epoch);
        if (!adv.advanced) {
          return buildStaleAuthThumbResponse("stale_auth_epoch");
        }
        const nextEpoch = adv.epoch;
        if (netRes.status === 304) {
          await adv.purgePromise;
          if (nextEpoch !== thumbAuthEpoch || verifiedThumbUserId !== uid || verifiedMediaRev !== respMediaRev) {
            return buildStaleAuthThumbResponse("stale_auth_epoch");
          }
          const retryRes = await fetchProtectedMedia(request.url, { credentials: "same-origin", cache: "no-store" });
          if (retryRes.status === 401) {
            event.waitUntil(purgeThumbBucketsIfEpoch(nextEpoch, "http_401", uid));
            return retryRes;
          }
          if (nextEpoch !== thumbAuthEpoch || verifiedThumbUserId !== uid) {
            return buildStaleAuthThumbResponse("stale_auth_epoch");
          }
          const retryOwner = sanitizeThumbUserId(retryRes.headers.get("x-fh-thumb-owner"));
          if (retryOwner && retryOwner !== uid) {
            event.waitUntil(purgeThumbBucketsIfEpoch(nextEpoch, "owner_mismatch", uid));
            return buildStaleAuthThumbResponse("owner_mismatch");
          }
          return deliverVerifiedThumbNetworkResponse(event, retryRes, {
      evictSeq: evictSeqAtStart,
            bucketName,
            cacheKeyUrl,
            uid,
            epoch: nextEpoch,
            mediaRev: respMediaRev,
            cacheable: isCacheableThumbResponse(retryRes, uid, respMediaRev),
          });
        }
        return deliverVerifiedThumbNetworkResponse(event, netRes, {
      evictSeq: evictSeqAtStart,
          bucketName,
          cacheKeyUrl,
          uid,
          epoch: nextEpoch,
          mediaRev: respMediaRev,
          cacheable: isCacheableThumbResponse(netRes, uid, respMediaRev),
          preStorePromise: adv.purgePromise,
        });
      }
      if (netRes.status === 304) {
        if (
          respOwner === uid &&
          respMediaRev === mediaRev &&
          epoch === thumbAuthEpoch &&
          verifiedThumbUserId === uid &&
          verifiedMediaRev === mediaRev
        ) {
          event.waitUntil(
            applyThumb304Update(
              bucketName,
              cacheKeyUrl,
              sentEtag,
              cachedRev,
              netRes.headers.get("etag") || "",
              uid,
              epoch,
              mediaRev,
              evictSeqAtStart
            )
          );
          return cached;
        }
        return buildStaleAuthThumbResponse("stale_auth_epoch");
      }
      return deliverVerifiedThumbNetworkResponse(event, netRes, {
      evictSeq: evictSeqAtStart,
        bucketName,
        cacheKeyUrl,
        uid,
        epoch,
        mediaRev,
        cacheable: isCacheableThumbResponse(netRes, uid, mediaRev),
      });
    }

    if (epoch !== thumbAuthEpoch || verifiedThumbUserId !== uid || verifiedMediaRev !== mediaRev) {
      return buildStaleAuthThumbResponse("stale_auth_epoch");
    }
    const cachedAt = parseInt(cached.headers.get("x-fh-thumb-at") || "0", 10) || 0;
    const isStale = cachedAt > 0 && Date.now() - cachedAt > THUMB_FRESH_MAX_AGE_MS;
    touchThumbMeta(bucketName, cacheKeyUrl);
    if (isStale) {
      event.waitUntil(revalidateThumbInBackground(request, bucketName, cacheKeyUrl, cached, uid, epoch, mediaRev));
    }
    return cached;
  }

  // B-02: Always bypass browser HTTP cache on SW misses so purged or revoked bytes can never be restored from HTTP cache
  const res = await fetchProtectedMedia(request.url, { credentials: "same-origin", cache: "no-store" });
  if (res.status === 401) {
    event.waitUntil(purgeThumbBucketsIfEpoch(epoch, "http_401", uid));
    return res;
  }
  // R2-B02: Cross-epoch or cross-account stale response must NEITHER be written NOR returned to the page!
  if (epoch !== thumbAuthEpoch || verifiedThumbUserId !== uid) {
    cancelThumbResponseBody(res);
    return buildStaleAuthThumbResponse("stale_auth_epoch");
  }
  if (res.status === 403 || res.status === 404 || res.status === 410) {
    event.waitUntil(evictSingleThumbEntry(bucketName, cacheKeyUrl, uid, epoch));
    return res;
  }
  const respOwner = sanitizeThumbUserId(res.headers.get("x-fh-thumb-owner"));
  if (respOwner && respOwner !== uid) {
    cancelThumbResponseBody(res);
    event.waitUntil(purgeThumbBucketsIfEpoch(epoch, "owner_mismatch", uid));
    return buildStaleAuthThumbResponse("owner_mismatch");
  }
  const respMediaRev = String(res.headers.get("x-fh-thumb-media-rev") || "").trim();
  if (respMediaRev && respMediaRev !== mediaRev) {
    if (verifiedMediaRev !== mediaRev) {
      return buildStaleAuthThumbResponse("stale_media_rev");
    }
    const adv = advanceThumbMediaRev(uid, respMediaRev, epoch);
    if (!adv.advanced) {
      return buildStaleAuthThumbResponse("stale_auth_epoch");
    }
    // Pin the exact epoch transitioned by THIS response — NEVER borrow a newer thumbAuthEpoch after a same-account reset!
    const nextEpoch = adv.epoch;
    return deliverVerifiedThumbNetworkResponse(event, res, {
      evictSeq: evictSeqAtStart,
      bucketName,
      cacheKeyUrl,
      uid,
      epoch: nextEpoch,
      mediaRev: respMediaRev,
      cacheable: isCacheableThumbResponse(res, uid, respMediaRev),
      preStorePromise: adv.purgePromise,
    });
  }
  return deliverVerifiedThumbNetworkResponse(event, res, {
      evictSeq: evictSeqAtStart,
    bucketName,
    cacheKeyUrl,
    uid,
    epoch,
    mediaRev,
    cacheable: isCacheableThumbResponse(res, uid, mediaRev),
  });
}

function evictSingleAvatarEntry(bucketName, cacheKeyUrl, expectedUid, expectedEpoch) {
  return enqueueThumbOp(async () => {
    if (expectedEpoch !== thumbAuthEpoch || verifiedThumbUserId !== expectedUid) return;
    const hasBucket = await caches.has(bucketName).catch(() => false);
    if (!hasBucket) return;
    const cache = await caches.open(bucketName);
    if (expectedEpoch !== thumbAuthEpoch || verifiedThumbUserId !== expectedUid) return;
    await cache.delete(cacheKeyUrl).catch(() => false);
  });
}

async function storeAvatarBuffer(bucketName, cacheKeyUrl, pathname, buf, headersSource, statusText, expectedUid, expectedEpoch) {
  if (!buf || buf.byteLength === 0 || buf.byteLength > AVATAR_MAX_SINGLE_BYTES) return;
  const isFenceValid = () => expectedEpoch === thumbAuthEpoch && verifiedThumbUserId === expectedUid;
  if (!isFenceValid()) return;

  const headers = new Headers(headersSource);
  headers.set("x-fh-avatar-owner", expectedUid);
  headers.set("x-fh-avatar-at", String(Date.now()));
  headers.set("x-fh-avatar-bytes", String(buf.byteLength));
  const wrapped = new Response(buf, {
    status: 200,
    statusText: statusText || "OK",
    headers,
  });

  await enqueueThumbOp(async () => {
    if (!isFenceValid()) return;
    const cache = await caches.open(bucketName);
    if (!isFenceValid()) return;
    const existingKeys = await cache.keys();
    for (const reqKey of existingKeys) {
      if (!isFenceValid()) return;
      try {
        const keyUrl = new URL(reqKey.url);
        if (keyUrl.pathname === pathname) {
          await cache.delete(reqKey).catch(() => false);
        }
      } catch {}
    }
    if (!isFenceValid()) return;
    await cache.put(cacheKeyUrl, wrapped);
    if (!isFenceValid()) return;
    const afterKeys = await cache.keys();
    let excess = afterKeys.length - AVATAR_MAX_ENTRIES;
    for (let i = 0; i < afterKeys.length && excess > 0; i++) {
      if (!isFenceValid()) return;
      await cache.delete(afterKeys[i]).catch(() => false);
      excess -= 1;
    }
  });
}

function applyAvatar304Update(bucketName, cacheKeyUrl, freshEtag, expectedUid, expectedEpoch) {
  const isFenceValid = () => expectedEpoch === thumbAuthEpoch && verifiedThumbUserId === expectedUid;
  return enqueueThumbOp(async () => {
    if (!isFenceValid()) return false;
    const cache = await caches.open(bucketName);
    if (!isFenceValid()) return false;
    const cur = await cache.match(cacheKeyUrl);
    if (!cur || !isFenceValid()) return false;
    const curOwner = sanitizeThumbUserId(cur.headers.get("x-fh-avatar-owner"));
    if (curOwner !== expectedUid) return false;
    const buf = await cur.arrayBuffer().catch(() => null);
    if (!buf || !isFenceValid()) return false;
    const h = new Headers(cur.headers);
    h.set("x-fh-avatar-at", String(Date.now()));
    if (freshEtag) h.set("etag", freshEtag);
    await cache.delete(cacheKeyUrl).catch(() => false);
    if (!isFenceValid()) return false;
    await cache.put(cacheKeyUrl, new Response(buf, { status: 200, statusText: cur.statusText, headers: h }));
    return true;
  });
}

async function revalidateAvatarInBackground(request, bucketName, cacheKeyUrl, pathname, cachedResp, expectedUid, expectedEpoch) {
  let netRes = null;
  let handedToRead = false;
  const isFenceValid = () => expectedEpoch === thumbAuthEpoch && verifiedThumbUserId === expectedUid;
  const bgController = typeof AbortController === "function" ? new AbortController() : null;
  const bgEntry = bgController
    ? { reader: null, epoch: expectedEpoch, controller: bgController, canceled: false }
    : null;
  if (bgEntry) {
    activeThumbReaders.add(bgEntry);
    if (!isFenceValid()) {
      activeThumbReaders.delete(bgEntry);
      bgEntry.canceled = true;
      try {
        bgController.abort();
      } catch {}
      return;
    }
  }
  try {
    const sentEtag = cachedResp.headers.get("etag") || "";
    const fetchInit = { credentials: "same-origin", cache: "no-store" };
    if (bgController) fetchInit.signal = bgController.signal;
    if (sentEtag) fetchInit.headers = { "If-None-Match": sentEtag };
    netRes = await fetchProtectedMedia(request.url, fetchInit);
    if (netRes.status === 401) {
      cancelThumbResponseBody(netRes);
      await purgeThumbBucketsIfEpoch(expectedEpoch, "http_401", expectedUid);
      return;
    }
    if (!isFenceValid()) {
      cancelThumbResponseBody(netRes);
      return;
    }
    if (netRes.status === 403 || netRes.status === 404 || netRes.status === 410) {
      cancelThumbResponseBody(netRes);
      await evictSingleAvatarEntry(bucketName, cacheKeyUrl, expectedUid, expectedEpoch);
      return;
    }
    if (netRes.status === 304) {
      cancelThumbResponseBody(netRes);
      await applyAvatar304Update(bucketName, cacheKeyUrl, netRes.headers.get("etag") || "", expectedUid, expectedEpoch);
      return;
    }
    if (isCacheableAvatarResponse(netRes)) {
      handedToRead = true;
      const readRes = await readBoundedThumbBody(netRes, isFenceValid, {
        epoch: expectedEpoch,
        controller: bgController,
        maxBytes: AVATAR_MAX_SINGLE_BYTES,
      });
      if (!readRes || readRes.aborted || readRes.oversized || !readRes.buffer || !isFenceValid()) return;
      await storeAvatarBuffer(
        bucketName,
        cacheKeyUrl,
        pathname,
        readRes.buffer,
        netRes.headers,
        netRes.statusText,
        expectedUid,
        expectedEpoch
      );
    } else {
      cancelThumbResponseBody(netRes);
    }
  } catch {
    if (netRes && !handedToRead) cancelThumbResponseBody(netRes);
  } finally {
    if (bgEntry) activeThumbReaders.delete(bgEntry);
  }
}

async function handleAvatarFetch(event, request, url) {
  const startUserId = verifiedThumbUserId;
  const verifyResult = await verifySessionForMediaFetch();
  if (!verifyResult || verifyResult.status === "superseded") {
    return buildStaleAuthThumbResponse("superseded_verification");
  }
  if (verifyResult.status === "error") {
    return buildStaleAuthThumbResponse(verifyResult.reason);
  }
  if (verifyResult.status !== "ok") {
    if (startUserId || verifyResult.epoch !== thumbAuthEpoch || verifiedThumbUserId) {
      return buildStaleAuthThumbResponse(startUserId ? "session_invalidated" : "stale_auth_epoch");
    }
    const fallbackEpoch = verifyResult.epoch;
    const res = await fetchProtectedMedia(request.url, { credentials: "same-origin", cache: "no-store" });
    if (res.status === 401) {
      event.waitUntil(purgeThumbBucketsIfEpoch(fallbackEpoch, "http_401", ""));
      return res;
    }
    if (
      (fallbackEpoch !== thumbAuthEpoch || verifiedThumbUserId) &&
      (res.status === 200 || res.status === 206 || res.status === 304)
    ) {
      cancelThumbResponseBody(res);
      return buildStaleAuthThumbResponse("stale_auth_epoch");
    }
    return res;
  }
  if (startUserId && verifyResult.uid !== startUserId) {
    return buildStaleAuthThumbResponse("account_switched");
  }
  if (verifyResult.epoch !== thumbAuthEpoch || verifiedThumbUserId !== verifyResult.uid) {
    return buildStaleAuthThumbResponse("stale_auth_epoch");
  }

  const { uid, epoch } = verifyResult;
  const isFenceValid = () => epoch === thumbAuthEpoch && verifiedThumbUserId === uid;
  const bucketName = avatarBucketName(uid);
  const cacheKeyUrl = url.href;
  const pathname = url.pathname || "";
  const requestedVersion = (url.searchParams.get("v") || "").trim();
  const hasVersionParam = Boolean(requestedVersion);

  let cached = null;
  try {
    if (isFenceValid()) {
      const hasBucket = await caches.has(bucketName).catch(() => false);
      if (hasBucket && isFenceValid()) {
        const cache = await caches.open(bucketName);
        const hit = await cache.match(cacheKeyUrl);
        if (hit && isFenceValid()) {
          const hitOwner = sanitizeThumbUserId(hit.headers.get("x-fh-avatar-owner"));
          const hitCt = (hit.headers.get("content-type") || "").toLowerCase();
          if (hitOwner === uid && hit.status === 200 && hitCt.startsWith("image/")) {
            cached = hit;
          } else {
            event.waitUntil(evictSingleAvatarEntry(bucketName, cacheKeyUrl, uid, epoch));
          }
        }
      }
    }
  } catch {}

  if (cached) {
    if (!isFenceValid()) {
      return buildStaleAuthThumbResponse("stale_auth_epoch");
    }
    const cachedAt = parseInt(cached.headers.get("x-fh-avatar-at") || "0", 10) || 0;
    const cachedCc = (cached.headers.get("cache-control") || "").toLowerCase();
    const cachedEtag = (cached.headers.get("etag") || "").replace(/^W\//i, "").replace(/^"|"$/g, "").trim();
    const versionVerified =
      hasVersionParam &&
      !cachedCc.includes("no-cache") &&
      (!cachedEtag || cachedEtag === requestedVersion);
    const isStale = !versionVerified || !cachedAt || Date.now() - cachedAt > AVATAR_FRESH_MAX_AGE_MS;
    if (isStale) {
      event.waitUntil(
        revalidateAvatarInBackground(request, bucketName, cacheKeyUrl, pathname, cached, uid, epoch)
      );
    }
    return cached;
  }

  const res = await fetchProtectedMedia(request.url, { credentials: "same-origin", cache: "no-store" });
  if (res.status === 401) {
    event.waitUntil(purgeThumbBucketsIfEpoch(epoch, "http_401", uid));
    return res;
  }
  if (!isFenceValid()) {
    cancelThumbResponseBody(res);
    return buildStaleAuthThumbResponse("stale_auth_epoch");
  }
  if (!isCacheableAvatarResponse(res)) {
    return res;
  }
  const readRes = await readBoundedThumbBody(res, isFenceValid, {
    epoch,
    maxBytes: AVATAR_MAX_SINGLE_BYTES,
  });
  if (!readRes || readRes.aborted || !isFenceValid()) {
    return buildStaleAuthThumbResponse("stale_auth_epoch");
  }
  if (readRes.oversized) {
    return buildOversizedThumbResponse();
  }
  const buf = readRes.buffer;
  if (!buf || buf.byteLength > AVATAR_MAX_SINGLE_BYTES) {
    return buildOversizedThumbResponse();
  }
  if (buf.byteLength > 0) {
    const cacheBuf = buf.slice(0);
    const cacheHeaders = new Headers(res.headers);
    const cacheStatusText = res.statusText;
    event.waitUntil(
      storeAvatarBuffer(bucketName, cacheKeyUrl, pathname, cacheBuf, cacheHeaders, cacheStatusText, uid, epoch)
    );
  }
  return new Response(buf, {
    status: 200,
    statusText: res.statusText,
    headers: new Headers(res.headers),
  });
}

const SHELL_ASSETS = [
  `/assets/family/styles.css?v=${ASSET_VER}`,
  `/assets/family/app.js?v=${ASSET_VER}`,
  `/assets/family/jsQR.js?v=${ASSET_VER}`,
  `/assets/family/icons/icon-192.png?v=${ASSET_VER}`,
  `/assets/family/icons/icon-512.png?v=${ASSET_VER}`,
];

self.addEventListener("install", (event) => {
  if (IS_DROP_SCOPE) {
    self.skipWaiting();
    return;
  }
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        Promise.all(
          SHELL_ASSETS.map((assetUrl) =>
            fetch(assetUrl, { credentials: "same-origin" })
              .then((res) => {
                if (isCacheableShellResponse(res)) {
                  return cache.put(assetUrl, res);
                }
                return undefined;
              })
              .catch(() => {})
          )
        )
      )
      .catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  if (IS_DROP_SCOPE) {
    event.waitUntil(self.clients.claim());
    return;
  }
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k !== CACHE_NAME && (k.startsWith(CACHE_PREFIX) || k === "start-url"))
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  if (IS_DROP_SCOPE) return;
  const url = new URL(event.request.url);
  if (url.origin === self.location.origin && isAuthStatePath(url.pathname)) invalidateSessionVerifyTtl();
  if (event.request.method !== "GET") return;
  if (event.request.mode === "navigate") return;
  if (url.origin !== self.location.origin) return;
  // Never cache /, auth, one-time ?code= handoff pages, share pages, original downloads, APK streams, SSE, or Pingvin routes.
  if (url.searchParams.has("code")) return;
  if (isStrictlyNetworkOnlyRequest(event.request, url)) return;

  if (isCacheablePhotoThumbnailRequest(event.request, url)) {
    event.respondWith(handleThumbFetch(event, event.request, url));
    return;
  }

  if (isCacheableAvatarRequest(event.request, url)) {
    event.respondWith(handleAvatarFetch(event, event.request, url));
    return;
  }

  if (!url.pathname.startsWith("/assets/family/")) return;
  const lowerAssetPath = url.pathname.toLowerCase();
  if (lowerAssetPath === "/assets/family/family-sw.js" || lowerAssetPath === "/assets/family/manifest.webmanifest") return;

  const verParam = url.searchParams.get("v") || "";
  const isImmutable =
    verParam === ASSET_VER ||
    ((lowerAssetPath === "/assets/family/brand-icon" || lowerAssetPath.startsWith("/assets/family/icons/")) &&
      /^[a-f0-9]{10}$/.test(verParam));
  if (isImmutable) {
    event.respondWith(
      caches.match(event.request).then(
        (cached) =>
          cached ||
          fetch(event.request).then((res) => {
            const cc = (res.headers.get("cache-control") || "").toLowerCase();
            if (isCacheableShellResponse(res) && cc.includes("immutable")) {
              const copy = res.clone();
              caches.open(CACHE_NAME).then((c) => c.put(event.request, copy));
            }
            return res;
          })
      )
    );
    return;
  }

  // Unversioned or mismatched ?v= /assets/family/* files use network-first so updates are never stuck.
  event.respondWith(
    fetch(event.request)
      .then((res) => {
        if (isCacheableShellResponse(res)) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(event.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(event.request))
  );
});

const SW_SHARE_ID_RE = /^[A-Za-z0-9_-]{3,50}$/;
const SW_ARTIFACT_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const SW_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SW_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SW_ALLOWED_TABS = new Set(["store", "mine", "photos"]);
const SW_ALLOWED_CATS = new Set(["all", "web", "pet", "photo", "doc", "software", "other"]);
const SW_ALLOWED_MINE_FILTERS = new Set(["all", "family", "private", "public"]);
const SW_ALLOWED_PHOTO_SUBTABS = new Set(["timeline", "explore", "albums", "shared", "trash"]);
const SW_ALLOWED_PHOTO_FILTERS = new Set(["all", "favorites", "archive"]);
const SW_CONTROL_RE = /[\u0000-\u001f\u007f]/;
const SW_ENCODED_UNSAFE_RE = /%(?:00|0a|0d|5c)/i;
const SW_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const SW_DANGEROUS_SCHEME_RE = /(?:^|[\s/=?&#])(?:javascript|vbscript|data|file|blob):/i;

function sanitizeSwParamPairs(entries) {
  const pairs = [];
  let shareFromParam = "";
  for (const [k, rawVal] of entries) {
    const rawKeyStr = String(k || "");
    const rawValStr = String(rawVal || "");
    if (SW_CONTROL_RE.test(rawKeyStr) || SW_CONTROL_RE.test(rawValStr)) return null;
    const v = rawValStr.trim();
    if (!v || v.length > 120) return null;
    if (k === "tab") {
      if (!SW_ALLOWED_TABS.has(v)) return null;
      pairs.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
    } else if (k === "share") {
      if (!SW_SHARE_ID_RE.test(v)) return null;
      shareFromParam = v;
      pairs.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
    } else if (k === "cat") {
      if (!SW_ALLOWED_CATS.has(v)) return null;
      pairs.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
    } else if (k === "mf") {
      if (!SW_ALLOWED_MINE_FILTERS.has(v)) return null;
      pairs.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
    } else if (k === "sub") {
      if (!SW_ALLOWED_PHOTO_SUBTABS.has(v)) return null;
      pairs.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
    } else if (k === "pf") {
      if (!SW_ALLOWED_PHOTO_FILTERS.has(v)) return null;
      pairs.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
    } else if (k === "album" || k === "person") {
      if (!SW_UUID_RE.test(v)) return null;
      pairs.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
    } else if (k === "view") {
      if (v !== "duplicates") return null;
      pairs.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
    } else if (k === "from" || k === "to") {
      if (!SW_DATE_RE.test(v)) return null;
      pairs.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
    } else if (k === "city" || k === "q") {
      if (SW_DANGEROUS_SCHEME_RE.test(v)) return null;
      pairs.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
    } else {
      return null;
    }
  }
  return { queryString: pairs.join("&"), shareFromParam };
}

function sanitizeNotificationTarget(rawTarget) {
  if (typeof rawTarget !== "string") return "/";
  if (SW_CONTROL_RE.test(rawTarget)) return "/";
  const trimmed = rawTarget.trim();
  if (!trimmed || trimmed.length > 512) return "/";
  if (
    trimmed.includes("\\") ||
    SW_ENCODED_UNSAFE_RE.test(trimmed) ||
    SW_SCHEME_RE.test(trimmed) ||
    trimmed.startsWith("//") ||
    !trimmed.startsWith("/")
  ) {
    return "/";
  }

  let parsed;
  try {
    parsed = new URL(trimmed, self.location.origin);
  } catch {
    return "/";
  }
  if (
    parsed.origin !== self.location.origin ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    !parsed.pathname.startsWith("/") ||
    parsed.pathname.startsWith("//")
  ) {
    return "/";
  }

  let decodedPath;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    return "/";
  }
  if (
    SW_CONTROL_RE.test(decodedPath) ||
    decodedPath.includes("\\") ||
    decodedPath.includes("//") ||
    decodedPath.includes(":")
  ) {
    return "/";
  }
  const segs = decodedPath.split("/").filter(Boolean);
  if (segs.some((s) => s === "." || s === "..")) return "/";

  const shareMatch = decodedPath.match(/^\/(?:s|share)\/([^/]+)$/);
  if (shareMatch) {
    if (!SW_SHARE_ID_RE.test(shareMatch[1]) || parsed.search || parsed.hash) return "/";
    return `/s/${shareMatch[1]}`;
  }

  const artMatch = decodedPath.match(/^\/a\/([^/]+)\/?$/);
  if (artMatch) {
    const slug = artMatch[1];
    if (!SW_ARTIFACT_SLUG_RE.test(slug) || parsed.search || parsed.hash) return "/";
    return `/a/${slug}/`;
  }

  if (decodedPath === "/" || decodedPath === "/family" || decodedPath === "/store") {
    const qRes = sanitizeSwParamPairs(parsed.searchParams.entries());
    if (!qRes) return "/";
    let cleanHashStr = "";
    let shareFromHash = "";
    if (parsed.hash && parsed.hash !== "#") {
      const rawHash = parsed.hash.slice(1);
      if (
        rawHash.startsWith("/") ||
        rawHash.includes("\\") ||
        SW_SCHEME_RE.test(rawHash) ||
        SW_DANGEROUS_SCHEME_RE.test(rawHash)
      ) {
        return "/";
      }
      let hashParsed;
      try {
        hashParsed = new URL(`/?${rawHash}`, self.location.origin);
      } catch {
        return "/";
      }
      const hRes = sanitizeSwParamPairs(hashParsed.searchParams.entries());
      if (!hRes) return "/";
      cleanHashStr = hRes.queryString;
      shareFromHash = hRes.shareFromParam;
    }
    const shareTargetId = qRes.shareFromParam || shareFromHash;
    if (shareTargetId) return `/s/${shareTargetId}`;
    const qPart = qRes.queryString ? `?${qRes.queryString}` : "";
    const hPart = cleanHashStr ? `#${cleanHashStr}` : "";
    return `/${qPart}${hPart}`;
  }

  return "/";
}

// 跨标签页登出、切号、换绑广播：立即作废会话 TTL（缓存清理仍由页面消息驱动）。
try {
  if (typeof BroadcastChannel === "function") {
    const authChannel = new BroadcastChannel(AUTH_SYNC_CHANNEL_NAME);
    authChannel.onmessage = (event) => {
      const type = event && event.data && event.data.type;
      if (type === "auth_clear" || type === "auth_sync" || type === "photo_binding_changed") invalidateSessionVerifyTtl();
    };
  }
} catch {}

const SW_NAV_ACK_TIMEOUT_MS = 350;
const SW_NAV_QUEUED_ACK_TIMEOUT_MS = 20000;
const readyRouterClientIds = new Set();
const pendingNavAcks = new Map();

self.addEventListener("message", (event) => {
  const msg = event && event.data;
  if (!msg || typeof msg !== "object") return;
  const replyPort = event.ports && event.ports[0] ? event.ports[0] : null;
  if (msg.type === "FAMILY_HUB_AUTH_SYNC") {
    invalidateSessionVerifyTtl();
    const mySyncSeq = ++authSyncSeq;
    const requestedUid = sanitizeThumbUserId(msg.userId);
    const work = (async () => {
      if (!requestedUid) {
        const purged = await purgeAllThumbBuckets();
        return { ok: true, userId: "", epoch: thumbAuthEpoch, swInstanceId: SW_INSTANCE_ID, purged };
      }
      const result = await ensureVerifiedSession({ force: true, detailed: true });
      // R2-M02: An older superseded validation MUST NOT trigger a global bucket purge!
      if (mySyncSeq !== authSyncSeq || !result || result.status === "superseded") {
        return { ok: false, superseded: true, userId: verifiedThumbUserId, epoch: thumbAuthEpoch, swInstanceId: SW_INSTANCE_ID, purged: 0 };
      }
      if (result.status === "ok" && result.uid !== requestedUid) {
        // R2-M02: Live verification confirmed another account (e.g. Account B) is active;
        // treat a late Account A AUTH_SYNC from an older tab as a non-destructive stale ack without wiping Account B's bucket!
        return {
          ok: false,
          stale: true,
          mismatch: true,
          userId: result.uid,
          mediaRev: result.mediaRev,
          epoch: result.epoch,
          swInstanceId: SW_INSTANCE_ID,
          purged: 0,
        };
      }
      if (result.status === "ok" && result.epoch !== thumbAuthEpoch) {
        return {
          ok: false,
          superseded: true,
          userId: verifiedThumbUserId,
          epoch: thumbAuthEpoch,
          swInstanceId: SW_INSTANCE_ID,
          purged: 0,
        };
      }
      if (result.status !== "ok") {
        if (mySyncSeq !== authSyncSeq) {
          return { ok: false, superseded: true, userId: verifiedThumbUserId, epoch: thumbAuthEpoch, swInstanceId: SW_INSTANCE_ID, purged: 0 };
        }
        const purged = await purgeAllThumbBuckets();
        return { ok: false, userId: verifiedThumbUserId, epoch: thumbAuthEpoch, swInstanceId: SW_INSTANCE_ID, purged };
      }
      const [purgedThumbs, purgedAvatars] = await Promise.all([
        purgeThumbBucketsExcept(result.uid),
        purgeAvatarBucketsExcept(result.uid),
      ]);
      const purged = purgedThumbs + purgedAvatars;
      return { ok: true, userId: result.uid, mediaRev: result.mediaRev, epoch: result.epoch, swInstanceId: SW_INSTANCE_ID, purged };
    })();
    event.waitUntil(
      work.then(
        (res) => {
          if (replyPort) {
            try {
              replyPort.postMessage(res);
            } catch {}
          }
        },
        () => {
          if (replyPort) {
            try {
              replyPort.postMessage({ ok: false });
            } catch {}
          }
        }
      )
    );
    return;
  }
  if (msg.type === "FAMILY_HUB_AUTH_CLEAR") {
    invalidateSessionVerifyTtl();
    authSyncSeq += 1;
    const work = purgeAllThumbBuckets();
    const clearedEpoch = thumbAuthEpoch;
    event.waitUntil(
      work.then(
        (purged) => {
          if (replyPort) {
            try {
              replyPort.postMessage({ ok: true, cleared: true, epoch: clearedEpoch, swInstanceId: SW_INSTANCE_ID, purged });
            } catch {}
          }
        },
        () => {
          if (replyPort) {
            try {
              replyPort.postMessage({ ok: false, cleared: false });
            } catch {}
          }
        }
      )
    );
    return;
  }
  if (msg.type === "FAMILY_HUB_THUMB_EVICT") {
    const assetIds = Array.isArray(msg.assetIds)
      ? msg.assetIds.map((x) => String(x || "").trim().toLowerCase()).filter((x) => SW_UUID_RE.test(x))
      : [];
    // 先同步记下删除代际，再按资产清除；不依赖已校验身份（SW 冷启动时内存为空），遍历现存全部缩略图桶。
    if (assetIds.length > 0) markAssetsEvicted(assetIds);
    const wanted = new Set(assetIds);
    const work =
      assetIds.length > 0
        ? enqueueThumbOp(async () => {
            const names = (await caches.keys()).filter((k) => k.startsWith(THUMB_CACHE_PREFIX));
            let removed = 0;
            let failed = 0;
            for (const name of names) {
              const cache = await caches.open(name);
              for (const reqKey of await cache.keys()) {
                if (!wanted.has(thumbAssetIdFromKey(reqKey.url))) continue;
                let deleted = false;
                try {
                  deleted = await cache.delete(reqKey);
                } catch (err) {
                  failed += 1;
                  console.warn("[family-sw] 已删除照片的缩略图清除失败", err && err.message);
                  continue;
                }
                removeThumbMetaEntry(name, reqKey.url);
                if (deleted) removed += 1;
              }
            }
            return { removed, failed };
          })
        : Promise.resolve({ removed: 0, failed: 0 });
    event.waitUntil(
      work.then(
        (res) => {
          if (replyPort) {
            try {
              replyPort.postMessage({ ok: res.failed === 0, removed: res.removed, failed: res.failed });
            } catch {}
          }
        },
        () => {
          if (replyPort) {
            try {
              replyPort.postMessage({ ok: false });
            } catch {}
          }
        }
      )
    );
    return;
  }
  if (msg.type === "FAMILY_HUB_THUMB_CACHE_CONFIG") {
    const nextMaxEntries = Number(msg.maxEntries);
    const nextMaxBytes = Number(msg.maxBytes);
    if (Number.isInteger(nextMaxEntries) && nextMaxEntries >= 1 && nextMaxEntries <= 1000) {
      THUMB_MAX_ENTRIES = nextMaxEntries;
    }
    if (Number.isFinite(nextMaxBytes) && nextMaxBytes >= 1024 && nextMaxBytes <= 100 * 1024 * 1024) {
      THUMB_MAX_BYTES = Math.floor(nextMaxBytes);
    }
    const uid = verifiedThumbUserId;
    const epoch = thumbAuthEpoch;
    const work = uid
      ? enqueueThumbOp(async () => {
          if (epoch !== thumbAuthEpoch || verifiedThumbUserId !== uid) return;
          await evictThumbBucketLruLocked(thumbBucketName(uid), THUMB_MAX_ENTRIES, THUMB_MAX_BYTES);
        })
      : Promise.resolve();
    event.waitUntil(
      work.then(
        () => {
          if (replyPort) {
            try {
              replyPort.postMessage({ ok: true, maxEntries: THUMB_MAX_ENTRIES, maxBytes: THUMB_MAX_BYTES });
            } catch {}
          }
        },
        () => {
          if (replyPort) {
            try {
              replyPort.postMessage({ ok: false });
            } catch {}
          }
        }
      )
    );
    return;
  }
  if (msg.type === "FAMILY_HUB_ROUTER_READY") {
    if (event.source && event.source.id) {
      readyRouterClientIds.add(event.source.id);
    }
    return;
  }
  if (msg.type === "FAMILY_HUB_NAVIGATE_QUEUED" && typeof msg.navId === "string") {
    if (event.source && event.source.id) {
      readyRouterClientIds.add(event.source.id);
    }
    const entry = pendingNavAcks.get(msg.navId);
    if (entry && typeof entry.extend === "function") {
      entry.extend();
    }
    return;
  }
  if (msg.type === "FAMILY_HUB_NAVIGATE_ACK" && typeof msg.navId === "string") {
    if (event.source && event.source.id) {
      readyRouterClientIds.add(event.source.id);
    }
    const entry = pendingNavAcks.get(msg.navId);
    if (entry && typeof entry.ack === "function") {
      entry.ack();
    }
  }
});

function isHubUiClient(client) {
  try {
    const u = new URL(client.url);
    if (u.origin !== self.location.origin) return false;
    const p = u.pathname || "/";
    if (p === "/" || p === "/family" || p.startsWith("/family/") || p === "/store" || p.startsWith("/store/")) {
      return true;
    }
    if (/^\/(?:s|share)\/[^/]+$/.test(p)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function sendNavigateWithAck(client, target, timeoutMs) {
  if (!client || typeof client.postMessage !== "function") {
    return Promise.resolve(false);
  }
  const navId = `nav-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const effectiveTimeout = typeof timeoutMs === "number" && timeoutMs > 0 ? timeoutMs : SW_NAV_ACK_TIMEOUT_MS;
  return new Promise((resolve) => {
    let settled = false;
    let extended = false;
    let port1 = null;
    let timer = null;
    const finish = (acked) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      pendingNavAcks.delete(navId);
      if (port1) {
        try {
          port1.onmessage = null;
          port1.close();
        } catch {}
      }
      resolve(Boolean(acked));
    };
    const extendTimeout = () => {
      if (settled || extended) return;
      extended = true;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => finish(false), SW_NAV_QUEUED_ACK_TIMEOUT_MS);
    };
    timer = setTimeout(() => finish(false), effectiveTimeout);
    pendingNavAcks.set(navId, { ack: () => finish(true), extend: extendTimeout });

    let transfer;
    if (typeof MessageChannel === "function") {
      try {
        const mc = new MessageChannel();
        port1 = mc.port1;
        port1.onmessage = (ev) => {
          const d = ev && ev.data;
          if (!d || d.navId !== navId) return;
          if (d.type === "FAMILY_HUB_NAVIGATE_QUEUED") {
            if (client.id) readyRouterClientIds.add(client.id);
            extendTimeout();
            return;
          }
          if (d.type === "FAMILY_HUB_NAVIGATE_ACK") {
            if (client.id) readyRouterClientIds.add(client.id);
            finish(true);
          }
        };
        transfer = [mc.port2];
      } catch {}
    }

    try {
      const msg = { type: "FAMILY_HUB_NAVIGATE", target, navId };
      if (transfer) {
        client.postMessage(msg, transfer);
      } else {
        client.postMessage(msg);
      }
    } catch {
      finish(false);
    }
  });
}

function openCanonicalTargetWindow(targetUrl) {
  if (self.clients && typeof self.clients.openWindow === "function") {
    return self.clients.openWindow(targetUrl).catch(() => undefined);
  }
  return Promise.resolve(undefined);
}

// 小橘传书收件通知：标题与跳转固定（只打开 /drop），正文限长，按条目 tag 去重
function showDropNotification(parsed) {
  const body = typeof parsed.body === "string" ? parsed.body.slice(0, 200) : "";
  const tag = typeof parsed.tag === "string" && /^xiaoju-drop-[a-f0-9]{32}$/.test(parsed.tag) ? parsed.tag : "xiaoju-drop";
  return self.registration.showNotification("小橘传书", {
    body,
    icon: `/assets/family/icons/icon-192.png?v=${ASSET_VER}`,
    badge: `/assets/family/icons/icon-192.png?v=${ASSET_VER}`,
    tag,
    renotify: true,
    data: { drop: true, target: DROP_PATH, url: DROP_PATH },
  });
}

function focusOrOpenDrop() {
  const dropUrl = new URL(DROP_PATH, self.location.origin).href;
  return self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (windowClients) => {
    const dropClients = windowClients
      .filter((c) => {
        try {
          const u = new URL(c.url);
          return u.origin === self.location.origin && (u.pathname === DROP_PATH || u.pathname.startsWith(`${DROP_PATH}/`));
        } catch {
          return false;
        }
      })
      .sort((a, b) => (b.focused ? 2 : 0) + (b.visibilityState === "visible" ? 1 : 0) - ((a.focused ? 2 : 0) + (a.visibilityState === "visible" ? 1 : 0)));
    for (const c of dropClients) {
      if (typeof c.focus === "function") {
        try {
          await c.focus();
          return undefined;
        } catch {}
      }
    }
    return openCanonicalTargetWindow(dropUrl);
  });
}

self.addEventListener("push", (event) => {
  let payload = { title: "Orange Hub 新分享", body: "点击查看详情", target: "", url: "", tag: "family-hub" };
  try {
    if (event.data) {
      const parsed = event.data.json();
      if (parsed && typeof parsed === "object" && parsed.kind === DROP_NOTIFY_KIND) {
        event.waitUntil(showDropNotification(parsed));
        return;
      }
      if (parsed && typeof parsed === "object") {
        payload = Object.assign(payload, parsed);
      }
    }
  } catch {
    try {
      const txt = event.data && event.data.text();
      if (txt) payload.body = txt;
    } catch {}
  }
  const safeTarget = sanitizeNotificationTarget(payload.target || payload.url || "/");
  event.waitUntil(
    self.registration.showNotification(payload.title || "Orange Hub", {
      body: payload.body || "",
      icon: `/assets/family/icons/icon-192.png?v=${ASSET_VER}`,
      badge: `/assets/family/icons/icon-192.png?v=${ASSET_VER}`,
      tag: payload.tag || "family-hub",
      renotify: true,
      data: { target: safeTarget, url: safeTarget },
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const notifData = (event.notification && event.notification.data) || {};
  if (notifData.drop === true) {
    event.waitUntil(focusOrOpenDrop());
    return;
  }
  const safeTarget = sanitizeNotificationTarget(notifData.target || notifData.url || "/");
  const targetUrl = new URL(safeTarget, self.location.origin).href;
  const isArtifactTarget = safeTarget.startsWith("/a/");

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (windowClients) => {
      if (isArtifactTarget) {
        for (const client of windowClients) {
          if (client.url === targetUrl && typeof client.focus === "function") {
            try {
              await client.focus();
              return undefined;
            } catch {}
          }
        }
        return openCanonicalTargetWindow(targetUrl);
      }

      const hubClients = windowClients
        .filter((c) => isHubUiClient(c))
        .slice()
        .sort((a, b) => {
          const score = (c) =>
            (c.id && readyRouterClientIds.has(c.id) ? 8 : 0) +
            (c.focused ? 4 : 0) +
            (c.visibilityState === "visible" ? 2 : 0);
          return score(b) - score(a);
        });

      for (const candidate of hubClients) {
        let recipient = candidate;
        if (typeof candidate.focus === "function") {
          try {
            const focusedClient = await candidate.focus();
            recipient = focusedClient || candidate;
          } catch {
            continue;
          }
        }
        const acked = await sendNavigateWithAck(recipient, safeTarget, SW_NAV_ACK_TIMEOUT_MS);
        if (acked) {
          return undefined;
        }
        if (recipient && typeof recipient.navigate === "function") {
          try {
            const navigated = await recipient.navigate(targetUrl);
            if (navigated && typeof navigated === "object") {
              return undefined;
            }
          } catch {}
        }
      }

      return openCanonicalTargetWindow(targetUrl);
    })
  );
});
