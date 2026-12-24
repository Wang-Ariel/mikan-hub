/**
 * Service Worker 缩略图缓存性能与安全边界（VM 内加载真实 family-sw.js，零浏览器依赖）：
 *  - 会话校验短 TTL：连续命中不重复请求 /api/family/me；登出、切号/同步、跨标签广播、认证请求、401/403、超时立即失效
 *  - 命中零重写：缓存命中只更新内存 lastAccess，不再读出、删除、重写 CacheStorage
 *  - LRU 淘汰：内存元数据增量统计，超限按最久未访问批量淘汰，不再逐条 cache.match()；冷启动只懒加载一次
 *  - 精准清除：删除成功后只移除对应资产的缩略图，其余缓存与容量统计保持准确
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SW_SRC = fs.readFileSync(path.join(__dirname, "../family-hub/public/family-sw.js"), "utf8");
const ORIGIN = "https://hub.example.test";
const OWNER = "user-A";
const MEDIA_REV = "inc1:revA-1";
// 假图片字节的填充值：0x07 / 0x08 不会出现在任何 JSON 文本里，可用来识别响应体中的图片泄漏。
// 预置进缓存的图片默认用 0x07；用例可把上游网络改成 0x08，以区分「缓存命中」与「网络回源」的字节。
const FAKE_IMAGE_BYTE = 7;
const NETWORK_IMAGE_BYTE = 8;
const IMAGE_FILL_BYTES = [FAKE_IMAGE_BYTE, NETWORK_IMAGE_BYTE];

console.log("=== SW thumbnail cache: session TTL, zero-rewrite hits, in-memory LRU & precise eviction ===");

function uuid(n) {
  return `33333333-3333-4333-8333-${String(n).padStart(12, "0")}`;
}
function thumbUrl(n) {
  return `${ORIGIN}/api/family/photos/assets/${uuid(n)}/thumbnail`;
}
function avatarUrl(n) {
  return n === 0 ? `${ORIGIN}/api/avatars/me` : `${ORIGIN}/api/avatars/${uuid(900 + n)}`;
}
function viewUrl(n) {
  return `${ORIGIN}/api/family/photos/assets/${uuid(n)}/view?type=image`;
}

function makeCaches() {
  const store = new Map();
  let failDelete = null;
  let keysHold = null;
  let keysFailure = null;
  const stats = { open: 0, keys: 0, match: 0, put: 0, delete: 0 };
  const bucket = (name) => {
    if (!store.has(name)) store.set(name, new Map());
    const m = store.get(name);
    const keyOf = (req) => (typeof req === "string" ? req : req.url);
    return {
      async keys() {
        stats.keys += 1;
        return Array.from(m.keys()).map((u) => ({ url: u }));
      },
      async match(req) {
        stats.match += 1;
        const v = m.get(keyOf(req));
        return v ? v.clone() : undefined;
      },
      async delete(req) {
        stats.delete += 1;
        if (failDelete && failDelete(keyOf(req))) throw new Error("simulated CacheStorage failure");
        return m.delete(keyOf(req));
      },
      async put(req, resp) {
        stats.put += 1;
        const k = keyOf(req);
        m.delete(k);
        m.set(k, resp.clone());
      },
    };
  };
  return {
    store,
    stats,
    reset() {
      for (const k of Object.keys(stats)) stats[k] = 0;
    },
    setFailDelete(fn) {
      failDelete = fn;
    },
    // 暂停下一次 caches.keys()，模拟异步清理被挂起；release() 后继续。
    holdNextKeys() {
      let reached;
      let release;
      const arrived = new Promise((r) => { reached = r; });
      const gate = new Promise((r) => { release = r; });
      keysHold = { reached, gate };
      return { arrived, release: () => release() };
    },
    setKeysFailure(fn) {
      keysFailure = fn;
    },
    api: {
      async keys() {
        if (keysHold) {
          const hold = keysHold;
          keysHold = null;
          hold.reached();
          await hold.gate;
        }
        const err = keysFailure ? keysFailure() : null;
        if (err) throw err;
        return Array.from(store.keys());
      },
      async has(name) {
        return store.has(name);
      },
      async delete(name) {
        return store.delete(name);
      },
      async open(name) {
        stats.open += 1;
        return bucket(name);
      },
    },
  };
}

function bootSw({ caches, clock, meUser = OWNER, thumbStatus = () => 200, bytesFor = () => 64 }) {
  const listeners = {};
  const channels = [];
  const counters = { me: 0, thumbs: 0 };
  const warnings = [];
  const state = { meUser, thumbStatus, bytesFor, thumbGate: null, meGate: null, imageByte: FAKE_IMAGE_BYTE };
  class FakeDate extends Date {
    static now() {
      return clock.now;
    }
  }
  class FakeBroadcastChannel {
    constructor(name) {
      this.name = name;
      this.onmessage = null;
      channels.push(this);
    }
    postMessage() {}
    close() {}
  }
  const fetchImpl = async (input) => {
    const u = typeof input === "string" ? input : input.url;
    if (u.endsWith("/api/family/me")) {
      counters.me += 1;
      if (state.meGate) await state.meGate(counters.me);
      const body = state.meUser
        ? { authenticated: true, user: { id: state.meUser }, mediaRev: MEDIA_REV }
        : { authenticated: false };
      return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    counters.thumbs += 1;
    if (state.thumbGate) await state.thumbGate(u);
    const status = state.thumbStatus(u);
    if (status !== 200) {
      const r = new Response(JSON.stringify({ statusCode: status }), { status, headers: { "Content-Type": "application/json" } });
      Object.defineProperty(r, "type", { value: "basic" });
      return r;
    }
    const r = new Response(new Uint8Array(state.bytesFor(u)).fill(state.imageByte), {
      status: 200,
      headers: {
        "Content-Type": "image/jpeg",
        "Cache-Control": "private, max-age=86400",
        "x-fh-thumb-owner": state.meUser || OWNER,
        "x-fh-thumb-media-rev": MEDIA_REV,
      },
    });
    Object.defineProperty(r, "type", { value: "basic" });
    return r;
  };
  vm.runInNewContext(SW_SRC, {
    self: {
      location: { origin: ORIGIN },
      addEventListener(type, fn) {
        listeners[type] = fn;
      },
      skipWaiting() {},
      clients: { claim: async () => {}, matchAll: async () => [] },
    },
    URL,
    Headers,
    Response,
    Request,
    ReadableStream,
    AbortController,
    BroadcastChannel: FakeBroadcastChannel,
    Date: FakeDate,
    caches: caches.api,
    fetch: fetchImpl,
    setTimeout,
    clearTimeout,
    Promise,
    console: { log() {}, info() {}, error: (...a) => warnings.push(a.join(" ")), warn: (...a) => warnings.push(a.join(" ")) },
  });

  async function message(data) {
    const pending = [];
    let reply = null;
    listeners.message({
      data,
      ports: [{ postMessage(v) { reply = v; } }],
      waitUntil(p) { pending.push(p); },
    });
    await Promise.all(pending);
    return reply;
  }
  async function get(url) {
    let respP = null;
    const pending = [];
    listeners.fetch({
      request: { method: "GET", mode: "cors", url, headers: new Headers() },
      respondWith(p) { respP = p; },
      waitUntil(p) { pending.push(p); },
    });
    const resp = respP ? await respP : null;
    await Promise.all(pending);
    return resp;
  }
  function request(method, url) {
    listeners.fetch({
      request: { method, mode: "cors", url, headers: new Headers() },
      respondWith() {},
      waitUntil() {},
    });
  }
  function getDeferred(url) {
    let respP = null;
    const pending = [];
    listeners.fetch({
      request: { method: "GET", mode: "cors", url, headers: new Headers() },
      respondWith(p) { respP = p; },
      waitUntil(p) { pending.push(p); },
    });
    return { response: () => respP, settled: () => Promise.all(pending) };
  }
  return { message, get, getDeferred, request, counters, channels, state, warnings };
}

function avatarKeys(caches, uid = OWNER) {
  const m = caches.store.get(`fh-avatars-v1-u-${uid}`);
  return m ? Array.from(m.keys()) : [];
}

function bucketKeys(caches, uid = OWNER) {
  const m = caches.store.get(`fh-thumbs-v1-u-${uid}`);
  return m ? Array.from(m.keys()) : [];
}

async function step(name, fn) {
  await fn();
  console.log(`  [PASS] ${name}`);
}

await step("Session TTL: consecutive hits/misses reuse one /api/family/me verification within TTL and re-verify after it expires", async () => {
  const caches = makeCaches();
  const clock = { now: 1_000_000 };
  const sw = bootSw({ caches, clock });
  const sync = await sw.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: OWNER });
  assert.equal(sync.ok, true);
  assert.equal(sw.counters.me, 1);
  for (let i = 1; i <= 12; i++) assert.equal((await sw.get(thumbUrl(i))).status, 200);
  for (let i = 1; i <= 12; i++) assert.equal((await sw.get(thumbUrl(i))).status, 200);
  assert.equal(sw.counters.me, 1, "24 thumbnail requests inside the TTL must reuse the single verified session");
  assert.equal(sw.counters.thumbs, 12, "Second wave must be served entirely from CacheStorage");
  clock.now += 19_000;
  await sw.get(thumbUrl(1));
  assert.equal(sw.counters.me, 1, "Still inside the 20s TTL");
  clock.now += 2_000;
  await sw.get(thumbUrl(1));
  assert.equal(sw.counters.me, 2, "Expired TTL must re-verify /api/family/me before serving");
});

await step("Session TTL is dropped immediately on logout, auth sync, cross-tab broadcast, auth-state requests and 401/403 media responses", async () => {
  const caches = makeCaches();
  const clock = { now: 2_000_000 };
  const sw = bootSw({ caches, clock });
  await sw.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: OWNER });
  await sw.get(thumbUrl(1));
  const base = sw.counters.me;

  // Logout: AUTH_CLEAR purges buckets and forces the next request to re-verify (now unauthenticated).
  sw.state.meUser = "";
  const cleared = await sw.message({ type: "FAMILY_HUB_AUTH_CLEAR" });
  assert.equal(cleared.ok, true);
  assert.equal(bucketKeys(caches).length, 0, "Logout must purge the thumbnail bucket");
  await sw.get(thumbUrl(1));
  assert.equal(sw.counters.me, base + 1, "First request after logout must hit /api/family/me again");

  // Re-login, then each boundary below must force exactly one fresh verification.
  sw.state.meUser = OWNER;
  await sw.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: OWNER });
  await sw.get(thumbUrl(1));
  const boundaries = [
    ["cross-tab auth_clear broadcast", () => sw.channels.find((c) => c.name === "family-hub-auth-v1").onmessage({ data: { type: "auth_clear" } })],
    ["cross-tab auth_sync broadcast", () => sw.channels.find((c) => c.name === "family-hub-auth-v1").onmessage({ data: { type: "auth_sync" } })],
    ["binding change broadcast", () => sw.channels.find((c) => c.name === "family-hub-auth-v1").onmessage({ data: { type: "photo_binding_changed" } })],
    ["POST /api/auth/signOut", () => sw.request("POST", `${ORIGIN}/api/auth/signOut`)],
    ["POST /api/family/auth/login", () => sw.request("POST", `${ORIGIN}/api/family/auth/login`)],
    ["OAuth callback navigation", () => sw.request("GET", `${ORIGIN}/api/oauth/callback/oidc?state=x`)],
  ];
  for (const [label, trigger] of boundaries) {
    await sw.get(thumbUrl(1));
    const before = sw.counters.me;
    await sw.get(thumbUrl(1));
    assert.equal(sw.counters.me, before, `${label}: control request inside TTL must not re-verify`);
    trigger();
    await sw.get(thumbUrl(1));
    assert.equal(sw.counters.me, before + 1, `${label}: must drop the session TTL immediately`);
  }

  for (const status of [401, 403]) {
    await sw.get(thumbUrl(1));
    const before = sw.counters.me;
    sw.state.thumbStatus = (u) => (u.includes(uuid(90 + status % 10)) ? status : 200);
    const denied = await sw.get(thumbUrl(90 + (status % 10)));
    assert.equal(denied.status, status);
    sw.state.thumbStatus = () => 200;
    await sw.get(thumbUrl(2));
    assert.ok(sw.counters.me > before, `HTTP ${status} on a protected thumbnail must drop the session TTL`);
  }
});

await step("Account switch observed after TTL expiry purges the old owner's bucket and never serves cross-account bytes", async () => {
  const caches = makeCaches();
  const clock = { now: 3_000_000 };
  const sw = bootSw({ caches, clock });
  await sw.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: OWNER });
  await sw.get(thumbUrl(1));
  assert.equal(bucketKeys(caches).length, 1);
  sw.state.meUser = "user-B";
  await sw.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: "user-B" });
  assert.equal(bucketKeys(caches, OWNER).length, 0, "Account switch must purge the previous owner's thumbnails");
  const resp = await sw.get(thumbUrl(1));
  assert.equal(resp.headers.get("x-fh-thumb-owner"), "user-B", "After the switch the thumbnail must come from the new owner's network response");
});

await step("Cache hits never rewrite CacheStorage (single open+match, zero delete/put) and only update in-memory lastAccess", async () => {
  const caches = makeCaches();
  const clock = { now: 4_000_000 };
  const sw = bootSw({ caches, clock });
  await sw.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: OWNER });
  for (let i = 1; i <= 5; i++) await sw.get(thumbUrl(i));
  caches.reset();
  for (let round = 0; round < 3; round++) {
    for (let i = 1; i <= 5; i++) assert.equal((await sw.get(thumbUrl(i))).status, 200);
  }
  assert.deepEqual(
    { put: caches.stats.put, delete: caches.stats.delete, match: caches.stats.match, keys: caches.stats.keys },
    { put: 0, delete: 0, match: 15, keys: 0 },
    "15 hits must cost exactly 15 reads and zero rewrites"
  );
});

await step("In-memory LRU evicts least-recently-accessed entries (not FIFO) without walking the bucket via cache.match()", async () => {
  const caches = makeCaches();
  const clock = { now: 5_000_000 };
  const sw = bootSw({ caches, clock });
  await sw.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: OWNER });
  const cfg = await sw.message({ type: "FAMILY_HUB_THUMB_CACHE_CONFIG", maxEntries: 3, maxBytes: 40 * 1024 * 1024 });
  assert.equal(cfg.ok, true);
  for (const n of [1, 2, 3]) await sw.get(thumbUrl(n));
  await sw.get(thumbUrl(1)); // touch #1 -> #2 becomes the oldest
  caches.reset();
  await sw.get(thumbUrl(4));
  const keys = bucketKeys(caches);
  assert.equal(keys.length, 3);
  assert.ok(keys.includes(thumbUrl(1)), "Touched entry must survive eviction (LRU, not FIFO)");
  assert.ok(!keys.includes(thumbUrl(2)), "Least-recently-accessed entry must be evicted");
  assert.equal(caches.stats.match, 1, "A store + eviction must not traverse entries with cache.match() (only the miss lookup reads)");

  // Byte budget: evict by total bytes, oldest first, in one batch.
  await sw.message({ type: "FAMILY_HUB_THUMB_CACHE_CONFIG", maxEntries: 100, maxBytes: 2048 });
  sw.state.bytesFor = () => 900;
  for (const n of [10, 11, 12]) await sw.get(thumbUrl(n));
  const after = bucketKeys(caches);
  assert.ok(after.includes(thumbUrl(11)) && after.includes(thumbUrl(12)), "Newest entries within the byte budget must remain");
  assert.ok(!after.includes(thumbUrl(10)) && !after.includes(thumbUrl(1)), "Byte overflow must evict the oldest entries");
});

await step("Cold start rebuilds LRU metadata exactly once (lazy), then 50 further stores cost zero cache.match() traversals", async () => {
  const caches = makeCaches();
  const clock = { now: 6_000_000 };
  const warm = bootSw({ caches, clock });
  await warm.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: OWNER });
  await warm.message({ type: "FAMILY_HUB_THUMB_CACHE_CONFIG", maxEntries: 400, maxBytes: 40 * 1024 * 1024 });
  for (let i = 1; i <= 400; i++) await warm.get(thumbUrl(i));
  assert.equal(bucketKeys(caches).length, 400);

  // A restarted worker over the persisted 400-entry bucket.
  const cold = bootSw({ caches, clock });
  await cold.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: OWNER });
  caches.reset();
  await cold.get(thumbUrl(401));
  assert.equal(caches.stats.keys >= 1, true);
  const firstStoreMatches = caches.stats.match;
  assert.ok(firstStoreMatches >= 400 && firstStoreMatches <= 402, `First store after restart loads metadata once (got ${firstStoreMatches} reads)`);
  caches.reset();
  for (let i = 402; i <= 451; i++) await cold.get(thumbUrl(i));
  assert.equal(caches.stats.match, 50, "Each of 50 new stores reads only its own miss lookup, never the other 400 entries");
  assert.equal(bucketKeys(caches).length, 400, "Entry cap must hold at 400");
  assert.ok(bucketKeys(caches).includes(thumbUrl(451)) && !bucketKeys(caches).includes(thumbUrl(1)), "Oldest persisted entries go first");
});

await step("Precise eviction removes only the deleted assets' thumbnails/views and keeps the rest of the bucket and byte accounting", async () => {
  const caches = makeCaches();
  const clock = { now: 7_000_000 };
  const sw = bootSw({ caches, clock });
  await sw.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: OWNER });
  await sw.message({ type: "FAMILY_HUB_THUMB_CACHE_CONFIG", maxEntries: 6, maxBytes: 40 * 1024 * 1024 });
  for (const n of [1, 2, 3, 4]) await sw.get(thumbUrl(n));
  await sw.get(viewUrl(2));
  assert.equal(bucketKeys(caches).length, 5);
  const ack = await sw.message({ type: "FAMILY_HUB_THUMB_EVICT", assetIds: [uuid(2), "not-a-uuid"] });
  assert.deepEqual({ ok: ack.ok, removed: ack.removed }, { ok: true, removed: 2 });
  const keys = bucketKeys(caches);
  assert.deepEqual(keys.sort(), [thumbUrl(1), thumbUrl(3), thumbUrl(4)].sort(), "Only asset #2 (thumbnail + view) may be removed");
  // Accounting stays exact: three more stores fit the cap of 6 without evicting survivors.
  for (const n of [5, 6, 7]) await sw.get(thumbUrl(n));
  assert.equal(bucketKeys(caches).length, 6);
  assert.ok([1, 3, 4].every((n) => bucketKeys(caches).includes(thumbUrl(n))), "Surviving thumbnails must not be evicted by stale size bookkeeping");
  const before = sw.counters.thumbs;
  await sw.get(thumbUrl(3));
  assert.equal(sw.counters.thumbs, before, "Unrelated thumbnails stay served from cache after a delete");
});

await step("[P1-01] Cold-started worker (empty memory, no AUTH_SYNC) still evicts the deleted asset from CacheStorage and acks real counts", async () => {
  const caches = makeCaches();
  const clock = { now: 8_000_000 };
  const warm = bootSw({ caches, clock });
  await warm.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: OWNER });
  for (const n of [1, 2, 3]) await warm.get(thumbUrl(n));
  await warm.get(viewUrl(2));
  assert.equal(bucketKeys(caches).length, 4);
  const cold = bootSw({ caches, clock });
  const ack = await cold.message({ type: "FAMILY_HUB_THUMB_EVICT", assetIds: [uuid(2)] });
  assert.deepEqual({ ok: ack.ok, removed: ack.removed, failed: ack.failed }, { ok: true, removed: 2, failed: 0 });
  assert.deepEqual(bucketKeys(caches).sort(), [thumbUrl(1), thumbUrl(3)].sort(), "Deleted thumbnail must not survive a SW restart");
});

await step("[P1-02] A thumbnail read already in flight when its asset is evicted never writes the old bytes back (miss + stale revalidation)", async () => {
  const caches = makeCaches();
  const clock = { now: 9_000_000 };
  const sw = bootSw({ caches, clock });
  await sw.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: OWNER });
  // Miss path: hold the network response, evict meanwhile, then release.
  let release;
  const gate = new Promise((r) => { release = r; });
  let reached;
  const arrived = new Promise((r) => { reached = r; });
  sw.state.thumbGate = async (u) => {
    if (u.includes(uuid(5))) {
      reached();
      await gate;
    }
  };
  const pending = sw.getDeferred(thumbUrl(5));
  await arrived;
  await sw.message({ type: "FAMILY_HUB_THUMB_EVICT", assetIds: [uuid(5)] });
  release();
  assert.equal((await pending.response()).status, 200, "The page still gets the bytes it asked for");
  await pending.settled();
  assert.ok(!bucketKeys(caches).includes(thumbUrl(5)), "In-flight miss must not repopulate an evicted asset");
  // Reads that start after the eviction may cache again.
  sw.state.thumbGate = null;
  await sw.get(thumbUrl(5));
  assert.ok(bucketKeys(caches).includes(thumbUrl(5)), "A fresh read after eviction caches normally");

  // Stale-hit background revalidation started before eviction must not rewrite the entry either.
  await sw.get(thumbUrl(6));
  clock.now += 25 * 3600 * 1000;
  let release2;
  const gate2 = new Promise((r) => { release2 = r; });
  let reached2;
  const arrived2 = new Promise((r) => { reached2 = r; });
  sw.state.thumbGate = async (u) => {
    if (u.includes(uuid(6))) {
      reached2();
      await gate2;
    }
  };
  const stale = sw.getDeferred(thumbUrl(6));
  assert.equal((await stale.response()).status, 200, "Stale entry is served immediately");
  await arrived2;
  await sw.message({ type: "FAMILY_HUB_THUMB_EVICT", assetIds: [uuid(6)] });
  release2();
  await stale.settled();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(!bucketKeys(caches).includes(thumbUrl(6)), "Background revalidation must not resurrect an evicted asset");
});

await step("[P2-03] Eviction and LRU bookkeeping follow cache.delete() results: failures are reported/warned, never counted as removed", async () => {
  const caches = makeCaches();
  const clock = { now: 10_000_000 };
  const sw = bootSw({ caches, clock });
  await sw.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: OWNER });
  for (const n of [1, 2, 3]) await sw.get(thumbUrl(n));
  caches.setFailDelete((key) => key.includes(uuid(2)));
  const ack = await sw.message({ type: "FAMILY_HUB_THUMB_EVICT", assetIds: [uuid(1), uuid(2)] });
  assert.deepEqual({ ok: ack.ok, removed: ack.removed, failed: ack.failed }, { ok: false, removed: 1, failed: 1 });
  assert.ok(sw.warnings.some((w) => w.includes("缩略图清除失败")), "Failed deletions must be warned");
  // LRU: the oldest entry (#2) cannot be deleted -> it stays accounted for and the next-oldest is evicted instead.
  await sw.message({ type: "FAMILY_HUB_THUMB_CACHE_CONFIG", maxEntries: 2, maxBytes: 40 * 1024 * 1024 });
  await sw.get(thumbUrl(4));
  const keys = bucketKeys(caches);
  assert.ok(keys.includes(thumbUrl(2)), "Undeletable entry remains in CacheStorage");
  assert.ok(!keys.includes(thumbUrl(3)), "Next least-recently-used entry is evicted instead");
  assert.ok(sw.warnings.some((w) => w.includes("缩略图淘汰失败")), "LRU delete failure must be warned");
  caches.setFailDelete(null);
  await sw.get(thumbUrl(5));
  assert.equal(bucketKeys(caches).length, 2, "Once deletable again the cap is enforced exactly");
});

await step("[P1-01] Page-side delete eviction verifies the SW ack and falls back (page CacheStorage, then full clear) instead of silently ignoring it", async () => {
  const appSrc = fs.readFileSync(path.join(__dirname, "../family-hub/public/app.js"), "utf8");
  const start = appSrc.indexOf("async function evictSwThumbsForAssets(");
  const end = appSrc.indexOf("function invalidateSwrScopes(", start);
  assert.ok(start > 0 && end > start, "app.js must define evictSwThumbsForAssets");
  const snippet = appSrc.slice(start, end);
  const id = (n) => uuid(n);
  const run = async ({ ack, windowCaches }) => {
    const calls = { sw: 0, clear: 0 };
    const fn = vm.runInNewContext(`${snippet}; evictSwThumbsForAssets`, {
      SW_THUMB_CACHE_PREFIX: "fh-thumbs-v1-u-",
      postSwMessageWithAckData: async () => {
        calls.sw += 1;
        if (ack instanceof Error) throw ack;
        return ack;
      },
      clearSwThumbCache: async () => {
        calls.clear += 1;
      },
      window: windowCaches ? { caches: windowCaches } : {},
      Set,
      String,
      Array,
    });
    const mode = await fn([id(1).toUpperCase(), "bogus", id(2)]);
    return { mode, calls };
  };
  const pageCaches = makeCaches();
  const seed = await pageCaches.api.open(`fh-thumbs-v1-u-${OWNER}`);
  for (const n of [1, 2, 3]) await seed.put(thumbUrl(n), new Response("x"));

  const ok = await run({ ack: { ok: true, removed: 2, failed: 0 }, windowCaches: pageCaches.api });
  assert.deepEqual({ mode: ok.mode, sw: ok.calls.sw, clear: ok.calls.clear }, { mode: "sw", sw: 1, clear: 0 });
  assert.equal(bucketKeys(pageCaches).length, 3, "Confirmed SW eviction needs no page-side fallback");

  for (const ack of [null, { ok: false, removed: 0, failed: 1 }, new Error("no controller")]) {
    const r = await run({ ack, windowCaches: pageCaches.api });
    assert.equal(r.mode, "window", `Unconfirmed ack (${ack && ack.message ? "throw" : JSON.stringify(ack)}) must fall back to page CacheStorage`);
    assert.equal(r.calls.clear, 0);
  }
  assert.deepEqual(bucketKeys(pageCaches), [thumbUrl(3)], "Fallback removes exactly the deleted assets");

  const broken = { keys: async () => { throw new Error("storage unavailable"); } };
  const last = await run({ ack: null, windowCaches: broken });
  assert.deepEqual({ mode: last.mode, clear: last.calls.clear }, { mode: "cleared", clear: 1 }, "Both paths failing must clear the whole thumbnail cache");
});

// 冷启动竞态：首批缩略图的 /api/family/me 校验在途时，clients.claim() 触发的 FAMILY_HUB_AUTH_SYNC（force）
// 发起新一轮校验，使首轮变为 superseded。以下用例逐个放行 /api/family/me 以确定性复现该时序。
function holdSessionVerifications(sw) {
  const held = new Map();
  sw.state.meGate = (n) =>
    new Promise((resolve, reject) => {
      held.set(n, { resolve, reject });
    });
  const tick = () => new Promise((r) => setTimeout(r, 0));
  return {
    async waitFor(n) {
      for (let i = 0; i < 500 && !held.has(n); i++) await tick();
      assert.ok(held.has(n), `/api/family/me call #${n} must be in flight`);
    },
    async release(n) {
      await this.waitFor(n);
      held.get(n).resolve();
      for (let i = 0; i < 5; i++) await tick();
    },
    async fail(n) {
      await this.waitFor(n);
      held.get(n).reject(new TypeError("Failed to fetch"));
      for (let i = 0; i < 5; i++) await tick();
    },
    highest: () => (held.size ? Math.max(...held.keys()) : 0),
    stop() {
      sw.state.meGate = null;
    },
  };
}

async function seedPersistedOwnerBucket(caches, clock, uid = OWNER) {
  const warm = bootSw({ caches, clock, meUser: uid });
  await warm.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: uid });
  for (let i = 1; i <= 5; i++) assert.equal((await warm.get(thumbUrl(i))).status, 200);
  assert.equal(bucketKeys(caches, uid).length, 5);
}

// 对任意状态码都真实读取响应体（含 401），不按状态码假设字节数。
async function settleMedia(pending) {
  const out = [];
  for (const p of pending) {
    const resp = await p.response();
    const body = new Uint8Array(await resp.clone().arrayBuffer());
    out.push({
      status: resp.status,
      staleAuth: resp.headers.get("X-FH-SW-Stale-Auth") === "1",
      contentType: resp.headers.get("content-type") || "",
      cacheControl: resp.headers.get("cache-control") || "",
      owner: resp.headers.get("x-fh-thumb-owner") || "",
      bytes: body.byteLength,
      body,
    });
    await p.settled();
  }
  return out;
}
const settleThumbs = settleMedia;

// fail closed 的响应体必须恰好是 SW 的 JSON 错误载荷 {statusCode:401,error}：不得混入任何图片字节或额外字节。
// 契约：MIME 恰为 application/json、Cache-Control 含 private 与 no-store、error 为预期的非空原因码。
function assertAllFailClosed(results, label, expectedReason = "superseded_verification") {
  for (const [i, r] of results.entries()) {
    const tag = `${label}: media #${i + 1}`;
    assert.equal(r.status, 401, `${tag} must fail closed with 401`);
    assert.equal(r.staleAuth, true, `${tag} must be the SW stale-auth response`);
    const mime = r.contentType.split(";")[0].trim().toLowerCase();
    assert.equal(mime, "application/json", `${tag} must be exactly application/json (got ${r.contentType})`);
    const ccTokens = r.cacheControl.toLowerCase().split(",").map((t) => t.trim());
    assert.ok(ccTokens.includes("private") && ccTokens.includes("no-store"), `${tag} must be private, no-store (got ${r.cacheControl})`);
    for (const b of IMAGE_FILL_BYTES) assert.ok(!r.body.includes(b), `${tag} must not leak any image bytes`);
    let payload = null;
    try {
      payload = JSON.parse(new TextDecoder().decode(r.body));
    } catch {}
    assert.ok(payload && typeof payload === "object", `${tag} body must be the JSON stale-auth payload`);
    assert.deepEqual(Object.keys(payload).sort(), ["error", "statusCode"], `${tag} payload must only carry statusCode/error`);
    assert.equal(payload.statusCode, 401);
    assert.ok(typeof payload.error === "string" && payload.error.length > 0, `${tag} must carry a reason code`);
    assert.equal(payload.error, expectedReason, `${tag} reason code`);
    assert.equal(r.bytes, new TextEncoder().encode(JSON.stringify(payload)).byteLength, `${tag} body must be exactly the JSON payload (${r.bytes} bytes measured)`);
  }
}

for (const order of [
  { name: "superseded first-wave verification resolves before the AUTH_SYNC rounds", releases: [1, 2, 3] },
  { name: "AUTH_SYNC rounds resolve before the superseded first-wave verification", releases: [3, 2, 1] },
]) {
  await step(`[cold-start 401] First-wave thumbnails follow the newer same-account AUTH_SYNC verification (${order.name}) -> 5x 200, 0x 401`, async () => {
    const caches = makeCaches();
    const clock = { now: 11_000_000 };
    await seedPersistedOwnerBucket(caches, clock);
    const cold = bootSw({ caches, clock });
    const gate = holdSessionVerifications(cold);
    const pending = [1, 2, 3, 4, 5].map((i) => cold.getDeferred(thumbUrl(i)));
    await gate.waitFor(1);
    // clients.claim() -> controllerchange + serviceWorker.ready: the page posts AUTH_SYNC twice.
    const syncA = cold.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: OWNER });
    await gate.waitFor(2);
    const syncB = cold.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: OWNER });
    await gate.waitFor(3);
    for (const n of order.releases) await gate.release(n);
    const results = await settleThumbs(pending);
    for (const [i, r] of results.entries()) {
      assert.equal(r.status, 200, `Cold-start thumbnail #${i + 1} must not be a stale-auth 401 (got ${r.status})`);
      assert.equal(r.staleAuth, false);
      assert.equal(r.owner, OWNER);
      assert.equal(r.bytes, 64);
    }
    assert.equal(cold.counters.thumbs, 0, "Same-account cold start may serve the persisted bucket without refetching");
    assert.equal(cold.counters.me, 3, "Followers must reuse the latest verification instead of issuing extra /api/family/me calls");
    const [ackA, ackB] = await Promise.all([syncA, syncB]);
    assert.ok([ackA, ackB].some((a) => a && a.ok === true && a.userId === OWNER), "The latest AUTH_SYNC must still ack ok");
    assert.equal(bucketKeys(caches).length, 5, "Same-account sync must keep the owner's bucket");
  });
}

await step("[cold-start 401] Warm worker: a concurrent same-account AUTH_SYNC from another tab no longer breaks in-flight thumbnails", async () => {
  const caches = makeCaches();
  const clock = { now: 12_000_000 };
  const sw = bootSw({ caches, clock });
  await sw.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: OWNER });
  for (let i = 1; i <= 5; i++) await sw.get(thumbUrl(i));
  clock.now += 21_000;
  const base = sw.counters.me;
  const gate = holdSessionVerifications(sw);
  const pending = [1, 2, 3, 4, 5].map((i) => sw.getDeferred(thumbUrl(i)));
  await gate.waitFor(base + 1);
  const sync = sw.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: OWNER });
  await gate.release(base + 1);
  await gate.release(base + 2);
  const results = await settleThumbs(pending);
  assert.deepEqual(results.map((r) => r.status), [200, 200, 200, 200, 200]);
  assert.equal((await sync).ok, true);
});

await step("[cold-start 401][fail-closed] Logout (AUTH_CLEAR) while first-wave verification is superseded -> 5x 401, bucket purged, 0 cached bytes", async () => {
  const caches = makeCaches();
  const clock = { now: 13_000_000 };
  await seedPersistedOwnerBucket(caches, clock);
  const cold = bootSw({ caches, clock });
  const gate = holdSessionVerifications(cold);
  const pending = [1, 2, 3, 4, 5].map((i) => cold.getDeferred(thumbUrl(i)));
  await gate.waitFor(1);
  const sync = cold.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: OWNER });
  await gate.waitFor(2);
  cold.state.meUser = "";
  const cleared = await cold.message({ type: "FAMILY_HUB_AUTH_CLEAR" });
  assert.equal(cleared.ok, true);
  await gate.release(1);
  await gate.release(2);
  for (let n = 3; n <= gate.highest(); n++) await gate.release(n);
  assertAllFailClosed(await settleThumbs(pending), "logout");
  await sync;
  assert.equal(bucketKeys(caches).length, 0, "Logout must purge the owner's bucket");
  assert.equal(cold.counters.thumbs, 0, "No protected media may be fetched across the logout boundary");
});

await step("[cold-start 401][fail-closed] Newer AUTH_SYNC verification reports unauthenticated -> 5x 401, bucket purged, 0 cached bytes", async () => {
  const caches = makeCaches();
  const clock = { now: 14_000_000 };
  await seedPersistedOwnerBucket(caches, clock);
  const cold = bootSw({ caches, clock });
  const gate = holdSessionVerifications(cold);
  const pending = [1, 2, 3, 4, 5].map((i) => cold.getDeferred(thumbUrl(i)));
  await gate.waitFor(1);
  const sync = cold.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: OWNER });
  await gate.waitFor(2);
  cold.state.meUser = "";
  await gate.release(1);
  await gate.release(2);
  for (let n = 3; n <= gate.highest(); n++) await gate.release(n);
  assertAllFailClosed(await settleThumbs(pending), "unauthenticated");
  await sync;
  assert.equal(bucketKeys(caches).length, 0, "An unauthenticated verification must purge the bucket");
  assert.equal(cold.counters.thumbs, 0);
});

await step("[cold-start 401][fail-closed] Newer AUTH_SYNC verification hits a network error -> 5x 401 without touching cache or network media", async () => {
  const caches = makeCaches();
  const clock = { now: 15_000_000 };
  await seedPersistedOwnerBucket(caches, clock);
  const cold = bootSw({ caches, clock });
  const gate = holdSessionVerifications(cold);
  const pending = [1, 2, 3, 4, 5].map((i) => cold.getDeferred(thumbUrl(i)));
  await gate.waitFor(1);
  const sync = cold.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: OWNER });
  await gate.waitFor(2);
  caches.reset();
  await gate.release(1);
  await gate.fail(2);
  for (let n = 3; n <= gate.highest(); n++) await gate.fail(n);
  assertAllFailClosed(await settleThumbs(pending), "network error");
  assert.equal(caches.stats.match, 0, "No cache lookup may happen without a verified session");
  assert.equal(cold.counters.thumbs, 0);
  assert.notEqual((await sync).ok, true);
});

await step("[cold-start 401][fail-closed] Account switch (A -> B) while A's in-flight thumbnails are superseded -> 5x 401, A's bucket purged", async () => {
  const caches = makeCaches();
  const clock = { now: 16_000_000 };
  const sw = bootSw({ caches, clock });
  await sw.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: OWNER });
  for (let i = 1; i <= 5; i++) await sw.get(thumbUrl(i));
  clock.now += 21_000;
  const base = sw.counters.me;
  const thumbsBefore = sw.counters.thumbs;
  const gate = holdSessionVerifications(sw);
  const pending = [1, 2, 3, 4, 5].map((i) => sw.getDeferred(thumbUrl(i)));
  await gate.waitFor(base + 1);
  const sync = sw.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: "user-B" });
  await gate.waitFor(base + 2);
  sw.state.meUser = "user-B";
  await gate.release(base + 1);
  await gate.release(base + 2);
  for (let n = base + 3; n <= gate.highest(); n++) await gate.release(n);
  assertAllFailClosed(await settleThumbs(pending), "account switch");
  assert.equal((await sync).userId, "user-B");
  assert.equal(bucketKeys(caches, OWNER).length, 0, "Account A's thumbnails must be purged on switch");
  assert.equal(sw.counters.thumbs, thumbsBefore, "No network media may be fetched for A's superseded requests");
});

await step("[cold-start 401][fail-closed] Cold start under a different account never serves the persisted bucket of the previous account", async () => {
  const caches = makeCaches();
  const clock = { now: 17_000_000 };
  await seedPersistedOwnerBucket(caches, clock);
  const cold = bootSw({ caches, clock, meUser: "user-B" });
  const gate = holdSessionVerifications(cold);
  const pending = [1, 2, 3, 4, 5].map((i) => cold.getDeferred(thumbUrl(i)));
  await gate.waitFor(1);
  const sync = cold.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: "user-B" });
  await gate.release(1);
  await gate.release(2);
  const results = await settleThumbs(pending);
  for (const r of results) {
    assert.notEqual(r.owner, OWNER, "Previous account's cached thumbnail must never be served");
    if (r.status === 200) assert.equal(r.owner, "user-B");
  }
  assert.equal(bucketKeys(caches, OWNER).length, 0, "Previous account's bucket must be purged");
  assert.equal((await sync).userId, "user-B");
});

await step("[cold-start 401][bounded] An endless stream of AUTH_SYNC rounds cannot keep thumbnails waiting forever -> bounded fail-closed 401", async () => {
  const caches = makeCaches();
  const clock = { now: 18_000_000 };
  await seedPersistedOwnerBucket(caches, clock);
  const cold = bootSw({ caches, clock });
  const gate = holdSessionVerifications(cold);
  const pending = [1, 2, 3, 4, 5].map((i) => cold.getDeferred(thumbUrl(i)));
  let settled = false;
  const all = Promise.all(pending.map((p) => p.response())).then((r) => {
    settled = true;
    return r;
  });
  const syncs = [];
  let rounds = 0;
  await gate.waitFor(1);
  for (let n = 1; n <= 12 && !settled; n++) {
    syncs.push(cold.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: OWNER }));
    await gate.waitFor(n + 1);
    await gate.release(n);
    rounds = n;
  }
  assert.equal(settled, true, "Followers must give up after a bounded number of superseded rounds");
  assert.ok(rounds <= 6, `Bounded follow must stop within a few rounds (took ${rounds})`);
  gate.stop();
  for (let k = rounds + 1; k <= gate.highest(); k++) await gate.release(k);
  await all;
  assertAllFailClosed(await settleMedia(pending), "exhausted follow budget");
  await Promise.all(syncs);
});

await step("[cold-start 401][fail-closed] Logout then same-account re-login while thumbnails are in flight -> requests from before the logout stay 401", async () => {
  const caches = makeCaches();
  const clock = { now: 19_000_000 };
  const sw = bootSw({ caches, clock });
  await sw.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: OWNER });
  for (let i = 1; i <= 5; i++) await sw.get(thumbUrl(i));
  clock.now += 21_000;
  const base = sw.counters.me;
  const thumbsBefore = sw.counters.thumbs;
  const gate = holdSessionVerifications(sw);
  const pending = [1, 2, 3, 4, 5].map((i) => sw.getDeferred(thumbUrl(i)));
  await gate.waitFor(base + 1);
  const cleared = await sw.message({ type: "FAMILY_HUB_AUTH_CLEAR" });
  assert.equal(cleared.ok, true);
  // The same account signs back in before the pre-logout verification returns.
  const sync = sw.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: OWNER });
  await gate.waitFor(base + 2);
  await gate.release(base + 1);
  await gate.release(base + 2);
  for (let n = base + 3; n <= gate.highest(); n++) await gate.release(n);
  assertAllFailClosed(await settleThumbs(pending), "logout + re-login");
  assert.equal((await sync).ok, true, "The re-login sync itself succeeds");
  assert.equal(sw.counters.thumbs, thumbsBefore, "Requests issued before the logout must not fetch protected media");
  gate.stop();
  assert.equal((await sw.get(thumbUrl(1))).status, 200, "Requests issued after the re-login are served normally");
});

// handleAvatarFetch 同样经 verifySessionForMediaFetch() 跟随最新一轮校验：头像的同边界正向用例与跨边界 fail-closed 用例。
const AVATARS = [0, 1, 2];

async function seedPersistedOwnerAvatars(caches, clock, uid = OWNER) {
  const warm = bootSw({ caches, clock, meUser: uid });
  await warm.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: uid });
  for (const n of AVATARS) assert.equal((await warm.get(avatarUrl(n))).status, 200);
  assert.equal(avatarKeys(caches, uid).length, AVATARS.length);
}

// expectedByte 区分来源：FAKE_IMAGE_BYTE = 预置缓存命中，NETWORK_IMAGE_BYTE = 上游网络回源。
function assertAllAvatarsServed(results, label, expectedByte = FAKE_IMAGE_BYTE) {
  for (const [i, r] of results.entries()) {
    assert.equal(r.status, 200, `${label}: avatar #${i + 1} must not be a stale-auth 401 (got ${r.status})`);
    assert.equal(r.staleAuth, false);
    assert.ok(r.contentType.startsWith("image/"), `${label}: avatar #${i + 1} must be an image`);
    assert.equal(r.bytes, 64, `${label}: avatar #${i + 1} must carry the full image body`);
    const source = expectedByte === FAKE_IMAGE_BYTE ? "the persisted cache" : "the network";
    assert.ok(r.body.every((b) => b === expectedByte), `${label}: avatar #${i + 1} bytes must come from ${source}`);
  }
}

for (const order of [
  { name: "superseded first-wave verification resolves first", releases: [1, 2, 3] },
  { name: "AUTH_SYNC rounds resolve first", releases: [3, 2, 1] },
]) {
  await step(`[cold-start 401][avatar] First-wave avatars follow the newer same-account AUTH_SYNC verification (${order.name}) -> 3x 200, 0x 401`, async () => {
    const caches = makeCaches();
    const clock = { now: 20_000_000 };
    await seedPersistedOwnerAvatars(caches, clock);
    const cold = bootSw({ caches, clock });
    cold.state.imageByte = NETWORK_IMAGE_BYTE;
    const gate = holdSessionVerifications(cold);
    const pending = AVATARS.map((n) => cold.getDeferred(avatarUrl(n)));
    await gate.waitFor(1);
    const syncA = cold.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: OWNER });
    await gate.waitFor(2);
    const syncB = cold.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: OWNER });
    await gate.waitFor(3);
    for (const n of order.releases) await gate.release(n);
    assertAllAvatarsServed(await settleMedia(pending), "cold-start avatar");
    assert.equal(cold.counters.me, 3, "Avatar followers must reuse the latest verification");
    const acks = await Promise.all([syncA, syncB]);
    assert.ok(acks.some((a) => a && a.ok === true && a.userId === OWNER));
    assert.equal(avatarKeys(caches).length, AVATARS.length, "Same-account sync must keep the owner's avatar bucket");
  });
}

await step("[cold-start 401][avatar][fail-closed] Logout (AUTH_CLEAR) while first-wave avatar verification is superseded -> 401 JSON only, avatar bucket purged", async () => {
  const caches = makeCaches();
  const clock = { now: 21_000_000 };
  await seedPersistedOwnerAvatars(caches, clock);
  const cold = bootSw({ caches, clock });
  const gate = holdSessionVerifications(cold);
  const pending = AVATARS.map((n) => cold.getDeferred(avatarUrl(n)));
  await gate.waitFor(1);
  const sync = cold.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: OWNER });
  await gate.waitFor(2);
  cold.state.meUser = "";
  assert.equal((await cold.message({ type: "FAMILY_HUB_AUTH_CLEAR" })).ok, true);
  await gate.release(1);
  await gate.release(2);
  for (let n = 3; n <= gate.highest(); n++) await gate.release(n);
  assertAllFailClosed(await settleMedia(pending), "avatar logout");
  await sync;
  assert.equal(avatarKeys(caches).length, 0, "Logout must purge the owner's avatar bucket");
  assert.equal(cold.counters.thumbs, 0, "No protected avatar may be fetched across the logout boundary");
});

await step("[cold-start 401][avatar][fail-closed] Account switch (A -> B) while A's in-flight avatars are superseded -> 401 JSON only, A's avatars purged", async () => {
  const caches = makeCaches();
  const clock = { now: 22_000_000 };
  const sw = bootSw({ caches, clock });
  await sw.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: OWNER });
  for (const n of AVATARS) await sw.get(avatarUrl(n));
  assert.equal(avatarKeys(caches).length, AVATARS.length);
  clock.now += 21_000;
  const base = sw.counters.me;
  const mediaBefore = sw.counters.thumbs;
  const gate = holdSessionVerifications(sw);
  const pending = AVATARS.map((n) => sw.getDeferred(avatarUrl(n)));
  await gate.waitFor(base + 1);
  const sync = sw.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: "user-B" });
  await gate.waitFor(base + 2);
  sw.state.meUser = "user-B";
  await gate.release(base + 1);
  await gate.release(base + 2);
  for (let n = base + 3; n <= gate.highest(); n++) await gate.release(n);
  assertAllFailClosed(await settleMedia(pending), "avatar account switch");
  assert.equal((await sync).userId, "user-B");
  assert.equal(avatarKeys(caches, OWNER).length, 0, "Account A's avatars must be purged on switch");
  assert.equal(sw.counters.thumbs, mediaBefore, "No avatar may be fetched for A's superseded requests");
});

await step("[cold-start 401][avatar][fail-closed] Logout then same-account re-login while avatars are in flight -> pre-logout requests stay 401", async () => {
  const caches = makeCaches();
  const clock = { now: 23_000_000 };
  const sw = bootSw({ caches, clock });
  await sw.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: OWNER });
  for (const n of AVATARS) await sw.get(avatarUrl(n));
  clock.now += 21_000;
  const base = sw.counters.me;
  const mediaBefore = sw.counters.thumbs;
  const gate = holdSessionVerifications(sw);
  const pending = AVATARS.map((n) => sw.getDeferred(avatarUrl(n)));
  await gate.waitFor(base + 1);
  assert.equal((await sw.message({ type: "FAMILY_HUB_AUTH_CLEAR" })).ok, true);
  const sync = sw.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: OWNER });
  await gate.waitFor(base + 2);
  await gate.release(base + 1);
  await gate.release(base + 2);
  for (let n = base + 3; n <= gate.highest(); n++) await gate.release(n);
  assertAllFailClosed(await settleMedia(pending), "avatar logout + re-login");
  assert.equal((await sync).ok, true);
  assert.equal(sw.counters.thumbs, mediaBefore, "Avatar requests issued before the logout must not fetch protected media");
  gate.stop();
  const after = await settleMedia([sw.getDeferred(avatarUrl(0))]);
  assert.equal(after[0].status, 200, "Avatar requests issued after the re-login are served normally");
});

await step("[cold-start 401][avatar] Versioned avatar (?v=) after a cold-start AUTH_SYNC race is a fresh cache hit: 200, cached bytes, 0 upstream fetches", async () => {
  const caches = makeCaches();
  const clock = { now: 24_000_000 };
  const versioned = `${avatarUrl(0)}?v=rev-7`;
  const warm = bootSw({ caches, clock });
  await warm.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: OWNER });
  assert.equal((await warm.get(versioned)).status, 200);
  assert.deepEqual(avatarKeys(caches), [versioned]);
  const cold = bootSw({ caches, clock });
  cold.state.imageByte = NETWORK_IMAGE_BYTE;
  const gate = holdSessionVerifications(cold);
  const pending = [cold.getDeferred(versioned)];
  await gate.waitFor(1);
  const sync = cold.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: OWNER });
  await gate.waitFor(2);
  caches.reset();
  await gate.release(1);
  await gate.release(2);
  assertAllAvatarsServed(await settleMedia(pending), "versioned avatar", FAKE_IMAGE_BYTE);
  assert.ok(caches.stats.match >= 1, "Versioned avatar must be read from CacheStorage");
  assert.equal(cold.counters.thumbs, 0, "A fresh versioned cache hit must not refetch upstream (not even in the background)");
  assert.equal((await sync).ok, true);
});

// [P1] 被取代的校验在异步清理恢复后不得写 TTL / 返回 ok：
// #1（首批）被 #2 AUTH_SYNC 取代 -> #2 冷启动建立身份后挂起在 caches.keys() 清理 -> #3 AUTH_SYNC 开始 -> #2 恢复。
// 首批媒体必须等待 #3 的结果，而不是沿用 #2 提前返回 200。
const MEDIA_KINDS = [
  {
    kind: "thumbnail",
    urls: [1, 2, 3, 4, 5].map((i) => thumbUrl(i)),
    seed: (caches, clock) => seedPersistedOwnerBucket(caches, clock),
    keys: (caches) => bucketKeys(caches),
    serve: (results, label) => {
      for (const [i, r] of results.entries()) {
        assert.equal(r.status, 200, `${label}: thumbnail #${i + 1} (got ${r.status})`);
        assert.equal(r.owner, OWNER);
        assert.ok(r.body.every((b) => b === FAKE_IMAGE_BYTE), `${label}: thumbnail #${i + 1} must come from the persisted cache`);
      }
    },
  },
  {
    kind: "avatar",
    urls: AVATARS.map((n) => avatarUrl(n)),
    seed: (caches, clock) => seedPersistedOwnerAvatars(caches, clock),
    keys: (caches) => avatarKeys(caches),
    serve: (results, label) => assertAllAvatarsServed(results, label, FAKE_IMAGE_BYTE),
  },
];

for (const media of MEDIA_KINDS) {
  for (const outcome of ["unauthenticated", "network error", "same-account ok"]) {
    await step(`[P1 superseded-after-cleanup][${media.kind}] #2 resumes after #3 AUTH_SYNC started; #3 ${outcome} decides the first wave`, async () => {
      const caches = makeCaches();
      const clock = { now: 25_000_000 };
      await media.seed(caches, clock);
      const cold = bootSw({ caches, clock });
      cold.state.imageByte = NETWORK_IMAGE_BYTE;
      const gate = holdSessionVerifications(cold);
      const pending = media.urls.map((u) => cold.getDeferred(u));
      let settledCount = 0;
      for (const p of pending) p.response().then(() => { settledCount += 1; });
      await gate.waitFor(1);
      const syncA = cold.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: OWNER });
      await gate.waitFor(2);
      await gate.release(1);
      const cleanup = caches.holdNextKeys();
      await gate.release(2);
      await cleanup.arrived;
      const syncB = cold.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: OWNER });
      await gate.waitFor(3);
      cleanup.release();
      for (let i = 0; i < 30; i++) await new Promise((r) => setTimeout(r, 0));
      assert.equal(settledCount, 0, "First-wave media must not be answered from the superseded #2 verification");
      if (outcome === "unauthenticated") {
        cold.state.meUser = "";
        await gate.release(3);
      } else if (outcome === "network error") {
        await gate.fail(3);
      } else {
        await gate.release(3);
      }
      const results = await settleMedia(pending);
      await Promise.all([syncA, syncB]);
      if (outcome === "same-account ok") {
        media.serve(results, `${media.kind} after #3 ok`);
        assert.equal(media.keys(caches).length, media.urls.length, "Same-account verification keeps the bucket");
      } else {
        assertAllFailClosed(results, `${media.kind} after #3 ${outcome}`);
        assert.equal(media.keys(caches).length, 0, `#3 ${outcome} must purge the bucket`);
      }
      const ttlProbe = cold.counters.me;
      cold.state.meGate = null;
      await cold.get(media.urls[0]);
      if (outcome === "same-account ok") {
        assert.equal(cold.counters.me, ttlProbe, "Only the winning #3 verification may establish the session TTL");
      } else {
        assert.equal(cold.counters.me, ttlProbe + 1, "No TTL may survive a failed #3 verification");
      }
    });
  }
}

// [P2] 校验/跟随期间异步缓存清理（caches.keys()）reject：受控 401 + 诊断日志，不得让 respondWith 拿到 rejected Promise。
for (const media of MEDIA_KINDS) {
  for (const phase of ["first verification", "followed AUTH_SYNC verification"]) {
    await step(`[P2 cleanup reject][${media.kind}] caches.keys() rejects during the ${phase} -> controlled 401 verification_error + diagnostic, then recovers`, async () => {
      const caches = makeCaches();
      const clock = { now: 26_000_000 };
      await media.seed(caches, clock);
      const cold = bootSw({ caches, clock });
      cold.state.imageByte = NETWORK_IMAGE_BYTE;
      let pending;
      let sync = null;
      if (phase === "first verification") {
        caches.setKeysFailure(() => new Error("simulated caches.keys() failure"));
        pending = media.urls.map((u) => cold.getDeferred(u));
      } else {
        const gate = holdSessionVerifications(cold);
        pending = media.urls.map((u) => cold.getDeferred(u));
        await gate.waitFor(1);
        sync = cold.message({ type: "FAMILY_HUB_AUTH_SYNC", userId: OWNER });
        await gate.waitFor(2);
        await gate.release(1);
        caches.setKeysFailure(() => new Error("simulated caches.keys() failure"));
        await gate.release(2);
        gate.stop();
      }
      const outcomes = await Promise.allSettled(pending.map((p) => p.response()));
      const rejected = outcomes.filter((o) => o.status === "rejected").length;
      assert.equal(rejected, 0, `${media.kind}: respondWith must never receive a rejected promise (${rejected} rejected)`);
      const results = await settleMedia(pending);
      assertAllFailClosed(results, `${media.kind} cleanup reject`, "verification_error");
      assert.ok(cold.warnings.some((w) => w.includes("会话校验失败") && w.includes("simulated caches.keys() failure")), "The failure must be logged with its cause");
      assert.equal(cold.counters.thumbs, 0, "No protected media may be fetched when verification failed");
      if (sync) await sync;
      caches.setKeysFailure(null);
      const recovered = await settleMedia([cold.getDeferred(media.urls[0])]);
      assert.equal(recovered[0].status, 200, `${media.kind}: the next request after the storage error recovers`);
    });
  }
}

console.log("SW thumbnail cache tests passed!\n");
