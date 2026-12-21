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

console.log("=== SW thumbnail cache: session TTL, zero-rewrite hits, in-memory LRU & precise eviction ===");

function uuid(n) {
  return `33333333-3333-4333-8333-${String(n).padStart(12, "0")}`;
}
function thumbUrl(n) {
  return `${ORIGIN}/api/family/photos/assets/${uuid(n)}/thumbnail`;
}
function viewUrl(n) {
  return `${ORIGIN}/api/family/photos/assets/${uuid(n)}/view?type=image`;
}

function makeCaches() {
  const store = new Map();
  let failDelete = null;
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
    api: {
      async keys() {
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
  const state = { meUser, thumbStatus, bytesFor, thumbGate: null };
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
    const r = new Response(new Uint8Array(state.bytesFor(u)).fill(7), {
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

console.log("SW thumbnail cache tests passed!\n");
