/**
 * 删除防回传（deleted_checksums 指纹黑名单）：
 *  - 模块单元：Immich base64 / hex 指纹规范化、归属过滤、缺失原因、按用户隔离写入/查询/撤销、批量上限
 *  - 真实 Hub + 模拟 Immich：单删 / 批量软删与硬删写入、失败不写、超时保守写入、mediaRev 不再因删除轮转、
 *    跨用户隔离、查重接口鉴权（登录态 / 已绑定备份密钥 / 越权 / 超限 / 格式）、回收站按 ID 与全部恢复自愈、显式清除
 *  - Android 备份端契约：上传查重前先查本人删除黑名单，命中跳过并本地标记，服务端不可达时显式告警且不阻塞新图
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { startFixtureServer } from "./fixture-server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);
const tomb = require("../family-hub/delete-tombstones.js");

console.log("=== Delete tombstones: per-user SHA-1 blacklist against re-upload of deleted photos ===");

async function step(name, fn) {
  await fn();
  console.log(`  [PASS] ${name}`);
}

const sha1 = (value, enc) => crypto.createHash("sha1").update(String(value)).digest(enc);
const id = (n) => `11111111-1111-4111-8111-1111111111${String(n).padStart(2, "0")}`;

// ---------- Module units ----------
await step("normalizeSha1 accepts Immich base64 / url-safe base64 / hex / bytea hex and rejects everything else", () => {
  const hex = sha1("photo-1", "hex");
  assert.equal(tomb.normalizeSha1(sha1("photo-1", "base64")), hex);
  assert.equal(tomb.normalizeSha1(sha1("photo-1", "base64").replace(/=+$/, "")), hex);
  assert.equal(tomb.normalizeSha1(sha1("photo-1", "base64url")), hex);
  assert.equal(tomb.normalizeSha1(hex.toUpperCase()), hex);
  assert.equal(tomb.normalizeSha1(` ${hex} `), hex);
  assert.equal(tomb.normalizeSha1(`\\x${hex}`), hex);
  for (const bad of ["", null, undefined, 42, "abc", hex.slice(1), `${hex}0`, crypto.createHash("sha256").update("x").digest("base64"), "!".repeat(28)]) {
    assert.equal(tomb.normalizeSha1(bad), "", `must reject ${String(bad)}`);
  }
});

await step("lookupChecksums keeps only owned assets with a checksum and reports every miss with a reason", async () => {
  const metas = {
    [id(1)]: { id: id(1), ownerId: "immich-u-1", checksum: sha1(id(1), "base64") },
    [id(2)]: { id: id(2), ownerId: "immich-u-other", checksum: sha1(id(2), "base64") },
    [id(3)]: { id: id(3), ownerId: "immich-u-1" },
    [id(4)]: { id: id(9), ownerId: "immich-u-1", checksum: sha1(id(4), "base64") },
  };
  const out = await tomb.lookupChecksums({
    ids: [id(1), id(2), id(3), id(4), id(5), "not-a-uuid", id(1)],
    owner: "immich-u-1",
    lookup: async (x) => {
      if (x === id(5)) throw new Error("upstream down");
      return metas[x];
    },
  });
  assert.deepEqual(out.entries, [{ assetId: id(1), checksum: sha1(id(1), "hex") }]);
  assert.deepEqual(
    Object.fromEntries(out.missing.map((m) => [m.assetId, m.reason])),
    { [id(2)]: "not_owned", [id(3)]: "no_checksum", [id(4)]: "not_found", [id(5)]: "lookup_failed" }
  );
  const late = await tomb.lookupChecksums({ ids: [id(1), id(2)], owner: "", deadlineMs: -1, lookup: async (x) => metas[x] });
  assert.equal(late.entries.length, 0);
  assert.deepEqual(late.missing.map((m) => m.reason), ["deadline", "deadline"]);
});

await step("record / check / forget are strictly isolated per user and idempotent on (user_id, checksum_sha1)", () => {
  const db = new DatabaseSync(":memory:");
  tomb.init(db);
  tomb.init(db);
  const a = sha1("a", "hex");
  const b = sha1("b", "hex");
  assert.equal(tomb.record(db, "user-1", [{ assetId: id(1), checksum: a }, { assetId: id(2), checksum: b }, { assetId: id(3), checksum: "bogus" }], 10), 2);
  assert.equal(tomb.record(db, "user-1", [{ assetId: id(7), checksum: a }], 20), 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM deleted_checksums").get().n, 2, "UNIQUE(user_id, checksum_sha1) upserts");
  assert.deepEqual({ ...db.prepare("SELECT asset_id, deleted_at FROM deleted_checksums WHERE checksum_sha1 = ?").get(a) }, { asset_id: id(7), deleted_at: 20 });
  assert.deepEqual(tomb.check(db, "user-1", [a, b, sha1("c", "hex")]).sort(), [a, b].sort());
  assert.deepEqual(tomb.check(db, "user-2", [a, b]), [], "Another family member never sees this blacklist");
  assert.equal(tomb.forgetAssets(db, "user-2", [id(7)]), 0, "Another user cannot clear these records");
  assert.equal(tomb.forgetAssets(db, "user-1", [id(7).toUpperCase()]), 1);
  assert.equal(tomb.forgetChecksums(db, "user-1", [b]), 1);
  assert.deepEqual(tomb.check(db, "user-1", [a, b]), []);
  const many = Array.from({ length: 450 }, (_, i) => ({ assetId: "", checksum: sha1(`n${i}`, "hex") }));
  tomb.record(db, "user-3", many);
  assert.equal(tomb.check(db, "user-3", many.map((m) => m.checksum)).length, 450, "Chunked IN queries cover > 200 items");
});

await step("[P1-03] tombstoneRev increases monotonically on every write, restore-forget and explicit clear (per user only)", () => {
  const db = new DatabaseSync(":memory:");
  tomb.init(db);
  assert.equal(tomb.getRev(db, "user-1"), 0);
  tomb.record(db, "user-1", [{ assetId: id(1), checksum: sha1("r1", "hex") }]);
  assert.equal(tomb.getRev(db, "user-1"), 1);
  tomb.record(db, "user-1", [{ assetId: id(2), checksum: sha1("r2", "hex") }]);
  assert.equal(tomb.getRev(db, "user-1"), 2);
  assert.equal(tomb.forgetAssets(db, "user-1", [id(9)]), 0);
  assert.equal(tomb.getRev(db, "user-1"), 2, "A no-op restore does not invalidate device markers");
  tomb.forgetAssets(db, "user-1", [id(1)]);
  assert.equal(tomb.getRev(db, "user-1"), 3);
  tomb.forgetChecksums(db, "user-1", [sha1("r2", "hex")]);
  assert.equal(tomb.getRev(db, "user-1"), 4);
  assert.equal(tomb.getRev(db, "user-2"), 0, "Revisions are per user");
});

await step("[P1-04] Restore-all reconcile pages through every record (2,001 rows, no hard cap) and reports resumable progress", async () => {
  const db = new DatabaseSync(":memory:");
  tomb.init(db);
  const many = Array.from({ length: 2001 }, (_, i) => {
    const assetId = `55555555-5555-4555-8555-${String(i).padStart(12, "0")}`;
    return { assetId, checksum: sha1(assetId, "hex") };
  });
  tomb.record(db, "user-1", many);
  tomb.record(db, "user-2", [many[0]]);
  const live = async (assetId) => ({ id: assetId, ownerId: "immich-u-1", isTrashed: false, deletedAt: null });
  const full = await tomb.reconcileRestored({ db, userId: "user-1", owner: "immich-u-1", lookup: live });
  assert.deepEqual({ removed: full.removed, checked: full.checked, unresolved: full.unresolved, remaining: full.remaining, complete: full.complete },
    { removed: 2001, checked: 2001, unresolved: 0, remaining: 0, complete: true });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM deleted_checksums WHERE user_id = 'user-1'").get().n, 0, "Row 2,001+ must not survive");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM deleted_checksums WHERE user_id = 'user-2'").get().n, 1, "Other users untouched");

  // Deadline hit mid-way -> explicit cursor/remaining, then a resumed run finishes the job.
  tomb.record(db, "user-1", many);
  const slow = async (assetId) => { await new Promise((r) => setTimeout(r, 2)); return live(assetId); };
  const partial = await tomb.reconcileRestored({ db, userId: "user-1", owner: "immich-u-1", lookup: slow, deadlineMs: 30 });
  assert.equal(partial.complete, false);
  assert.ok(partial.remaining > 0 && partial.cursor > 0, `expected resumable progress, got ${JSON.stringify(partial)}`);
  const resumed = await tomb.reconcileRestored({ db, userId: "user-1", owner: "immich-u-1", lookup: live, afterRowId: partial.cursor });
  assert.equal(resumed.complete, true);
  assert.equal(partial.removed + resumed.removed, 2001);

  // Upstream lookup failures keep the rows, are counted, and make the run explicitly incomplete.
  tomb.record(db, "user-1", many.slice(0, 3));
  const flaky = async (assetId) => { if (assetId === many[1].assetId) throw new Error("immich down"); return live(assetId); };
  const failed = await tomb.reconcileRestored({ db, userId: "user-1", owner: "immich-u-1", lookup: flaky });
  assert.deepEqual({ removed: failed.removed, unresolved: failed.unresolved, complete: failed.complete }, { removed: 2, unresolved: 1, complete: false });
  assert.equal(tomb.check(db, "user-1", [many[1].checksum]).length, 1);
});

await step("[P1-06] Checksum prefetch for a full 500-photo batch finishes inside the deadline even with slow upstream lookups", async () => {
  const ids = Array.from({ length: 500 }, (_, i) => `66666666-6666-4666-8666-${String(i).padStart(12, "0")}`);
  const started = Date.now();
  const out = await tomb.lookupChecksums({
    ids,
    owner: "immich-u-1",
    lookup: async (assetId) => {
      await new Promise((r) => setTimeout(r, 100));
      return { id: assetId, ownerId: "immich-u-1", checksum: sha1(assetId, "base64") };
    },
  });
  assert.equal(out.missing.length, 0, `Slow (100ms) lookups must not be dropped by the prefetch deadline (missing ${out.missing.length})`);
  assert.equal(out.entries.length, 500);
  assert.ok(Date.now() - started < 8000);
});

await step("[P1-06] Web surfaces tombstone gaps (missing/failed) in the delete toasts instead of swallowing them", () => {
  const appSrc = fs.readFileSync(path.join(ROOT, "family-hub/public/app.js"), "utf8");
  const start = appSrc.indexOf("function countTombstoneGaps(");
  const end = appSrc.indexOf("// 已确认删除的照片只从缩略图缓存中精准移除", start);
  assert.ok(start > 0 && end > start, "app.js must define the tombstone gap helpers");
  const { tombstoneGapNote } = vm.runInNewContext(`${appSrc.slice(start, end)}; ({ tombstoneGapNote })`, { Array, Math, Number });
  assert.equal(tombstoneGapNote({ recorded: 3, missing: 0, failed: 0 }), "");
  assert.equal(tombstoneGapNote(null), "");
  assert.equal(tombstoneGapNote([{ recorded: 1, missing: 2, failed: 0 }, { recorded: 0, missing: 0, failed: 1 }]), "；3 张未记录删除，手机备份可能重新上传");
  for (const needle of [
    'showToast((isTrashed ? "已永久删除" : "已移入回收站") + gapNote)',
    'const gapNote = typeof tombstoneGapNote === "function" ? tombstoneGapNote(data && data.tombstones) : "";',
    'const gapNote = typeof tombstoneGapNote === "function" ? tombstoneGapNote(tombstoneStatuses) : "";',
    "const showGapToast = (msg) => showToast(msg + gapNote);",
    "张移入回收站${tombstoneGapNote(receipt.tombstones)}",
    "+ tombstoneGapNote(tombstoneStatuses);",
  ]) {
    assert.ok(appSrc.includes(needle), `Delete flow must append the tombstone gap note: ${needle}`);
  }
});

await step("[R3-1] Restore reconcile only revokes the row version it verified; a re-delete during the check survives", async () => {
  const db = new DatabaseSync(":memory:");
  tomb.init(db);
  const a = { assetId: id(21), checksum: sha1("r3-a", "hex") };
  const b = { assetId: id(22), checksum: sha1("r3-b", "hex") };
  tomb.record(db, "user-1", [a, b], 1000);
  const live = (assetId) => ({ id: assetId, ownerId: "immich-u-1", isTrashed: false, deletedAt: null });
  const out = await tomb.reconcileRestored({
    db,
    userId: "user-1",
    owner: "immich-u-1",
    lookup: async (assetId) => {
      // While the restore check for A is in flight, the same photo is deleted again (same clock tick on purpose).
      if (assetId === a.assetId) tomb.record(db, "user-1", [a], 1000);
      return live(assetId);
    },
  });
  assert.equal(out.removed, 1, "Only B (unchanged since it was read) is revoked");
  assert.deepEqual(tomb.check(db, "user-1", [a.checksum, b.checksum]), [a.checksum], "The newer tombstone for A must not be cleared by the stale check");
  const row = db.prepare("SELECT deleted_at FROM deleted_checksums WHERE checksum_sha1 = ?").get(a.checksum);
  assert.ok(row.deleted_at > 1000, "A re-delete always advances deleted_at so row versions are unambiguous");
});

await step("[R3-2] Resume cursor never skips an unresolved record; complete only when nothing is left unverified", async () => {
  const db = new DatabaseSync(":memory:");
  tomb.init(db);
  const rows = [31, 32, 33, 34, 35].map((n) => ({ assetId: id(n), checksum: sha1(`r3-${n}`, "hex") }));
  tomb.record(db, "user-1", rows);
  let failing = new Set([id(32)]);
  const lookup = async (assetId) => {
    if (failing.has(assetId)) throw new Error("immich down");
    return { id: assetId, ownerId: "immich-u-1", isTrashed: false, deletedAt: null };
  };
  const first = await tomb.reconcileRestored({ db, userId: "user-1", owner: "immich-u-1", lookup });
  assert.deepEqual({ removed: first.removed, unresolved: first.unresolved, complete: first.complete, remaining: first.remaining },
    { removed: 4, unresolved: 1, complete: false, remaining: 1 });
  const stillDown = await tomb.reconcileRestored({ db, userId: "user-1", owner: "immich-u-1", lookup, afterRowId: first.cursor });
  assert.equal(stillDown.checked, 1, "Resuming from the returned cursor re-checks the unresolved record");
  assert.equal(stillDown.complete, false, "Still-unverified records never report complete");
  failing = new Set();
  const healed = await tomb.reconcileRestored({ db, userId: "user-1", owner: "immich-u-1", lookup, afterRowId: stillDown.cursor });
  assert.deepEqual({ removed: healed.removed, complete: healed.complete }, { removed: 1, complete: true });
  assert.equal(tomb.check(db, "user-1", rows.map((r) => r.checksum)).length, 0);
});

await step("[R3-2] Web restore-all resumes an incomplete reconcile (bounded) and reports what is still unverified", async () => {
  const appSrc = fs.readFileSync(path.join(ROOT, "family-hub/public/app.js"), "utf8");
  const start = appSrc.indexOf("const PHOTO_TOMBSTONE_RECONCILE_TIMEOUT_MS");
  const end = appSrc.indexOf("async function emptyPhotoTrash(", start);
  assert.ok(start > 0 && end > start && appSrc.slice(start, end).includes("async function finishTombstoneReconcile("), "app.js must resume incomplete restore reconciles");
  const run = async (reconcileReplies) => {
    const toasts = [];
    const calls = [];
    const sandbox = {
      state: {},
      showToast: (msg) => toasts.push(msg),
      apiFetch: async (url, opts) => {
        calls.push({ url, body: opts && opts.body ? JSON.parse(opts.body) : null });
        if (url === "/api/family/photos/trash/restore") {
          return new Response(JSON.stringify({ ok: true, tombstones: { cleared: 3, unresolved: 1, remaining: 2, complete: false, cursor: 7 } }), { status: 200 });
        }
        const next = reconcileReplies.shift() || { ok: true, complete: false, unresolved: 1, remaining: 2, cursor: 7 };
        return new Response(JSON.stringify(next), { status: 200 });
      },
      JSON,
      Number,
      Math,
    };
    const { restoreTrashPhotos } = vm.runInNewContext(`${appSrc.slice(start, end)}; ({ restoreTrashPhotos })`, sandbox);
    const ok = await restoreTrashPhotos(null);
    return { ok, toasts, calls };
  };
  const healed = await run([{ ok: true, complete: false, unresolved: 1, remaining: 1, cursor: 9 }, { ok: true, complete: true, unresolved: 0, remaining: 0, cursor: 12 }]);
  assert.equal(healed.ok, true);
  assert.deepEqual(healed.calls.slice(1).map((c) => c.body), [{ afterRowId: 7 }, { afterRowId: 9 }], "Each resume continues from the server cursor");
  assert.equal(healed.toasts.at(-1), "已恢复全部照片");
  const stuck = await run([]);
  assert.equal(stuck.calls.filter((c) => c.url.endsWith("/reconcile")).length, 3, "Resume attempts are bounded");
  assert.equal(stuck.toasts.at(-1), "已恢复全部照片；另有 2 项删除记录暂未核对完成，可稍后重试", "Unfinished reconcile must be reported, never shown as fully done");
});

await step("[R4] Client restore/reconcile timeouts exceed the server worst case; the reconcile budget is enforced mid-page", async () => {
  const appSrc = fs.readFileSync(path.join(ROOT, "family-hub/public/app.js"), "utf8").replace(/\r\n/g, "\n");
  const serverSrc = fs.readFileSync(path.join(ROOT, "family-hub/server.js"), "utf8").replace(/\r\n/g, "\n");
  const num = (src, re, label) => {
    const m = src.match(re);
    assert.ok(m, `missing ${label}`);
    return Number(m[1].replace(/_/g, ""));
  };
  const budget = tomb.RECONCILE_DEADLINE_MS;
  assert.equal(budget, 10_000);
  const lookupTimeout = num(serverSrc, /async function reconcileUserTombstones[\s\S]*?\/api\/assets\/\$\{id\}`, row\.api_key, undefined, (\d+)\)/, "reconcile lookup timeout");
  const restoreUpstream = num(serverSrc, /\/api\/trash\/restore`, row\.api_key, \{\s*method: "POST",\s*timeoutMs: ([\d_]+)/, "Immich restore-all timeout");
  const reconcileClient = num(appSrc, /const PHOTO_TOMBSTONE_RECONCILE_TIMEOUT_MS = ([\d_]+);/, "client reconcile timeout");
  const restoreClient = num(appSrc, /const PHOTO_TRASH_RESTORE_TIMEOUT_MS = ([\d_]+);/, "client restore timeout");
  assert.ok(reconcileClient > budget + lookupTimeout, `reconcile client ${reconcileClient}ms must exceed ${budget + lookupTimeout}ms`);
  assert.ok(restoreClient > restoreUpstream + budget + lookupTimeout, `restore client ${restoreClient}ms must exceed ${restoreUpstream + budget + lookupTimeout}ms`);
  const finish = appSrc.slice(appSrc.indexOf("async function finishTombstoneReconcile("), appSrc.indexOf("async function emptyPhotoTrash("));
  assert.ok(finish.includes('apiFetch("/api/family/photos/deleted-checksums/reconcile", {\n          method: "POST",\n          timeoutMs: PHOTO_TOMBSTONE_RECONCILE_TIMEOUT_MS,'), "reconcile call must pass the explicit timeout");
  assert.ok(finish.includes('apiFetch("/api/family/photos/trash/restore", {\n        method: "POST",\n        timeoutMs: PHOTO_TRASH_RESTORE_TIMEOUT_MS,'), "restore call must pass the explicit timeout");

  // Budget is checked before every lookup, not only between pages: one slow page cannot overrun it by a page of lookups.
  const db = new DatabaseSync(":memory:");
  tomb.init(db);
  const rows = Array.from({ length: 40 }, (_, i) => ({ assetId: `88888888-8888-4888-8888-${String(i).padStart(12, "0")}`, checksum: sha1(`r4-${i}`, "hex") }));
  tomb.record(db, "user-1", rows);
  const started = Date.now();
  const out = await tomb.reconcileRestored({
    db,
    userId: "user-1",
    owner: "immich-u-1",
    concurrency: 1,
    deadlineMs: 50,
    lookup: async (assetId) => {
      await new Promise((r) => setTimeout(r, 20));
      return { id: assetId, ownerId: "immich-u-1", isTrashed: false, deletedAt: null };
    },
  });
  assert.ok(Date.now() - started < 400, "Mid-page budget stops further lookups");
  assert.equal(out.complete, false);
  assert.ok(out.checked < 40 && out.remaining === 40 - out.removed, `unchecked rows stay for resume: ${JSON.stringify(out)}`);
  const resumed = await tomb.reconcileRestored({ db, userId: "user-1", owner: "immich-u-1", afterRowId: out.cursor,
    lookup: async (assetId) => ({ id: assetId, ownerId: "immich-u-1", isTrashed: false, deletedAt: null }) });
  assert.equal(resumed.complete, true);
  assert.equal(out.removed + resumed.removed, 40);
});

await step("[R3-3] Partial-success and exception paths keep the tombstone gap note (bulk delete + single duplicate group)", async () => {
  const appSrc = fs.readFileSync(path.join(ROOT, "family-hub/public/app.js"), "utf8");
  const helpers = appSrc.slice(appSrc.indexOf("function countTombstoneGaps("), appSrc.indexOf("// 已确认删除的照片只从缩略图缓存中精准移除"));
  const bulkStart = appSrc.indexOf("const PHOTO_BULK_DELETE_BATCH_SIZE = 500;");
  const bulk = appSrc.slice(bulkStart, appSrc.indexOf("async function restoreTrashPhotos(", bulkStart));
  const toasts = [];
  let batchNo = 0;
  const sandbox = {
    state: { photoBatchBusy: false },
    showToast: (msg) => toasts.push(msg),
    apiFetch: async (_url, opts) => {
      batchNo += 1;
      const ids = JSON.parse(opts.body).ids;
      if (batchNo === 2) throw new Error("network dropped after the first batch");
      return new Response(JSON.stringify({ ok: true, count: ids.length, deletedIds: ids, tombstones: { recorded: ids.length - 2, missing: 2, failed: 0 } }), { status: 200 });
    },
    Set, Array, Boolean, String, Number, Math, JSON,
  };
  const bulkDeletePhotos = vm.runInNewContext(`${helpers}\n${bulk}\nbulkDeletePhotos;`, sandbox);
  const ids = Array.from({ length: 501 }, (_, i) => `77777777-7777-4777-8777-${String(i).padStart(12, "0")}`);
  const res = await bulkDeletePhotos(ids, false);
  assert.equal(res.uncertain, true);
  assert.equal(res.deletedIds.length, 500);
  assert.ok(toasts.at(-1).endsWith("；2 张未记录删除，手机备份可能重新上传"), `Exception after a partial success must keep the gap note, got: ${toasts.at(-1)}`);
  const resolveFn = appSrc.slice(appSrc.indexOf("async function resolveDuplicateGroup("), appSrc.indexOf("function reviewBatchPlan("));
  const earlyReturn = resolveFn.slice(resolveFn.indexOf("if (!complete) {"), resolveFn.indexOf("return;", resolveFn.indexOf("if (!complete) {")));
  assert.ok(earlyReturn.includes("dup.notice += tombstoneGapNote(receipt.tombstones);"), "Single-group partial/unconfirmed cleanup must keep the gap note");
});

await step("parseChecksumList enforces array shape, 40-hex format and the per-request cap", () => {
  assert.equal(tomb.parseChecksumList({}).error, "invalid_checksums");
  assert.equal(tomb.parseChecksumList({ checksums: "x" }).error, "invalid_checksums");
  assert.equal(tomb.parseChecksumList({ checksums: ["zz"] }).error, "invalid_checksum");
  assert.equal(tomb.parseChecksumList({ checksums: Array(tomb.CHECK_MAX + 1).fill(sha1("x", "hex")) }).error, "too_many_checksums");
  const ok = tomb.parseChecksumList({ checksums: [sha1("x", "hex").toUpperCase(), sha1("x", "hex")] });
  assert.deepEqual(ok, { ok: true, list: [sha1("x", "hex")] });
});

// ---------- Real hub + mock Immich ----------
const ctx = await startFixtureServer();
const hub = ctx.baseUrl;
const owner = ctx.owner.id;
const expectHex = (assetId) => Buffer.from(ctx.mockImmich.assetChecksum(assetId), "base64").toString("hex");
const stones = (userId) => {
  const db = new DatabaseSync(ctx.hubDbPath);
  try {
    return db.prepare("SELECT checksum_sha1, asset_id FROM deleted_checksums WHERE user_id = ? ORDER BY asset_id").all(userId).map((r) => ({ ...r }));
  } finally {
    db.close();
  }
};
const seed = (userId, rows) => {
  const db = new DatabaseSync(ctx.hubDbPath);
  try {
    tomb.record(db, userId, rows);
  } finally {
    db.close();
  }
};
const json = { "Content-Type": "application/json" };
const me = async () => (await (await fetch(`${hub}/api/family/me`, { headers: { Cookie: ctx.ownerCookie } })).json()).mediaRev;
const post = (p, body, headers = {}) =>
  fetch(`${hub}${p}`, { method: "POST", headers: { ...json, ...headers }, body: JSON.stringify(body) });
const check = (checksums, headers) => post("/api/family/photos/deleted-checksums/check", { checksums }, headers);

try {
  await step("Single delete and bulk soft/hard delete tombstone the owner's checksums without rotating mediaRev", async () => {
    const rev0 = await me();
    const single = await fetch(`${hub}/api/family/photos/assets/${id(1)}`, { method: "DELETE", headers: { Cookie: ctx.ownerCookie } });
    assert.equal(single.status, 200);
    assert.deepEqual((await single.json()).tombstones, { recorded: 1, missing: 0, failed: 0 });
    const soft = await post("/api/family/photos/assets/bulk-delete", { ids: [id(2), id(3)], force: false }, { Cookie: ctx.ownerCookie });
    assert.equal(soft.status, 200);
    assert.deepEqual((await soft.json()).tombstones, { recorded: 2, missing: 0, failed: 0 });
    const hard = await post("/api/family/photos/assets/bulk-delete", { ids: [id(4)], force: true }, { Cookie: ctx.ownerCookie });
    assert.equal(hard.status, 200);
    assert.deepEqual(stones(owner), [1, 2, 3, 4].map((n) => ({ checksum_sha1: expectHex(id(n)), asset_id: id(n) })));
    assert.equal(await me(), rev0, "Confirmed deletes must not rotate mediaRev (precise SW eviction instead of wiping all thumbnails)");
    for (const user of [ctx.familyUser.id, ctx.restrictedUser.id]) assert.deepEqual(stones(user), [], "Never shared across family members");
  });

  await step("Definite Immich failure writes nothing; uncertain timeout records conservatively and still rotates mediaRev", async () => {
    const before = stones(owner).length;
    ctx.mockImmich.setDeleteResponseOverride({ status: 500, body: { message: "boom" } });
    const failed = await post("/api/family/photos/assets/bulk-delete", { ids: [id(5)] }, { Cookie: ctx.ownerCookie });
    assert.equal(failed.status, 502);
    assert.equal(stones(owner).length, before, "A definite failure must not blacklist a photo that still exists");
    const rev = await me();
    ctx.mockImmich.setDeleteResponseOverride({ status: 504, body: { message: "slow" } });
    const timedOut = await post("/api/family/photos/assets/bulk-delete", { ids: [id(5)] }, { Cookie: ctx.ownerCookie });
    assert.equal(timedOut.status, 504);
    ctx.mockImmich.setDeleteResponseOverride(null);
    assert.ok(stones(owner).some((r) => r.asset_id === id(5)), "Uncertain outcome must be recorded (harmless if the photo survived)");
    assert.notEqual(await me(), rev, "Uncertain outcome keeps the global mediaRev reconciliation");
  });

  await step("[P1-05] Single delete: upstream 408/504 is the same unknown state as a timeout (504, conservative tombstone, mediaRev rotated); 500 writes nothing", async () => {
    const single = (assetId) => fetch(`${hub}/api/family/photos/assets/${assetId}`, { method: "DELETE", headers: { Cookie: ctx.ownerCookie } });
    for (const status of [408, 504]) {
      const target = status === 408 ? id(8) : id(9);
      const rev = await me();
      ctx.mockImmich.setDeleteResponseOverride({ status, body: { message: "slow" } });
      const r = await single(target);
      ctx.mockImmich.setDeleteResponseOverride(null);
      assert.equal(r.status, 504, `Upstream ${status} must surface as unknown (504)`);
      const body = await r.json();
      assert.equal(body.error, "immich_timeout");
      assert.deepEqual(body.tombstones, { recorded: 1, missing: 0, failed: 0 });
      assert.ok(stones(owner).some((x) => x.asset_id === target));
      assert.notEqual(await me(), rev, "Unknown single delete must invalidate caches like bulk delete");
    }
    const before = stones(owner).length;
    ctx.mockImmich.setDeleteResponseOverride({ status: 500, body: { message: "boom" } });
    const failed = await single(id(10));
    ctx.mockImmich.setDeleteResponseOverride(null);
    assert.equal(failed.status, 502);
    assert.equal(stones(owner).length, before, "Definite single-delete failure must not blacklist");
  });

  await step("[P1-06] Tombstone write failures are reported as failed (never silently swallowed)", async () => {
    const db = new DatabaseSync(ctx.hubDbPath);
    try {
      db.exec("CREATE TRIGGER fail_tomb_write BEFORE INSERT ON deleted_checksums BEGIN SELECT RAISE(ABORT, 'simulated disk failure'); END;");
    } finally {
      db.close();
    }
    try {
      const r = await post("/api/family/photos/assets/bulk-delete", { ids: [id(6), id(7)] }, { Cookie: ctx.ownerCookie });
      assert.equal(r.status, 200, "The delete itself still succeeds");
      assert.deepEqual((await r.json()).tombstones, { recorded: 0, missing: 0, failed: 2 });
    } finally {
      const db2 = new DatabaseSync(ctx.hubDbPath);
      try { db2.exec("DROP TRIGGER fail_tomb_write;"); } finally { db2.close(); }
    }
  });

  await step("Missing upstream checksum is counted and never silently dropped; delete itself still succeeds", async () => {
    ctx.mockImmich.setAssetMetaHook(({ id: assetId, res }) => {
      if (assetId !== id(6)) return false;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: assetId, ownerId: "immich-u-1", isTrashed: false, type: "IMAGE" }));
      return true;
    });
    try {
      const r = await post("/api/family/photos/assets/bulk-delete", { ids: [id(6), id(7)] }, { Cookie: ctx.ownerCookie });
      assert.equal(r.status, 200);
      assert.deepEqual((await r.json()).tombstones, { recorded: 1, missing: 1, failed: 0 });
    } finally {
      ctx.mockImmich.setAssetMetaHook(null);
    }
  });

  await step("Check API: session or bound backup key, intersection only, strict auth/limit/format negatives", async () => {
    const hits = [expectHex(id(1)), expectHex(id(2))];
    const probe = [...hits, sha1("never-deleted", "hex")];
    const viaCookie = await check(probe, { Cookie: ctx.ownerCookie });
    assert.equal(viaCookie.status, 200);
    assert.equal(viaCookie.headers.get("cache-control"), "private, no-store");
    const cookieBody = await viaCookie.json();
    assert.deepEqual(cookieBody.deleted.sort(), hits.sort());
    assert.ok(Number.isSafeInteger(cookieBody.tombstoneRev) && cookieBody.tombstoneRev > 0, "check must expose the owner's tombstoneRev");
    const revOnly = await (await check([], { "x-api-key": ctx.mockImmich.ownerKey })).json();
    assert.deepEqual({ deleted: revOnly.deleted, rev: revOnly.tombstoneRev }, { deleted: [], rev: cookieBody.tombstoneRev }, "Empty probe returns just the revision");
    const viaKey = await check(probe.map((c) => c.toUpperCase()), { "x-api-key": ctx.mockImmich.ownerKey });
    assert.equal(viaKey.status, 200);
    assert.deepEqual((await viaKey.json()).deleted.sort(), hits.sort());
    // Another family member — by session or by their own key — sees nothing of the owner's blacklist.
    assert.deepEqual((await (await check(probe, { Cookie: ctx.familyCookie })).json()).deleted, []);
    assert.deepEqual((await (await check(probe, { "x-api-key": ctx.mockImmich.restrictedKey })).json()).deleted, []);
    assert.equal((await check(probe)).status, 401, "Unauthenticated");
    assert.equal((await check(probe, { "x-api-key": "not-a-bound-key" })).status, 401, "Unknown key");
    assert.equal((await check(probe, { "x-api-key": ctx.mockImmich.legacyKey })).status, 401, "Unverified legacy row");
    assert.equal((await check(probe, { "x-api-key": ctx.mockImmich.reusedOldKey })).status, 401, "Key of a deleted account");
    assert.equal((await check(probe, { Cookie: ctx.familyCookie, "x-api-key": ctx.mockImmich.ownerKey })).status, 403, "Session/key mismatch");
    assert.equal((await check(Array(501).fill(hits[0]), { Cookie: ctx.ownerCookie })).status, 400);
    assert.equal((await check(["../etc/passwd"], { Cookie: ctx.ownerCookie })).status, 400);
    assert.equal((await post("/api/family/photos/deleted-checksums/check", { checksums: "x" }, { Cookie: ctx.ownerCookie })).status, 400);
  });

  await step("Restore by IDs clears exactly those tombstones; restore-all self-heals restored assets and keeps hard-deleted ones", async () => {
    const revBefore = (await (await check([], { Cookie: ctx.ownerCookie })).json()).tombstoneRev;
    const r = await post("/api/family/photos/trash/restore", { ids: [id(2)] }, { Cookie: ctx.ownerCookie });
    assert.equal(r.status, 200);
    assert.deepEqual((await r.json()).tombstones, { cleared: 1, unresolved: 0, remaining: 0, complete: true });
    assert.ok(!stones(owner).some((x) => x.asset_id === id(2)));
    const revAfter = (await (await check([], { Cookie: ctx.ownerCookie })).json()).tombstoneRev;
    assert.ok(revAfter > revBefore, "[P1-03] Restore must bump tombstoneRev so devices re-check their skip markers");
    const goneId = "99999999-9999-4999-8999-999999999999";
    seed(owner, [{ assetId: goneId, checksum: sha1(goneId, "hex") }]);
    seed(ctx.familyUser.id, [{ assetId: id(3), checksum: expectHex(id(3)) }]);
    // One upstream lookup failure -> explicit incomplete status, then the resumable reconcile endpoint finishes the job.
    const flakyId = stones(owner).find((x) => x.asset_id !== goneId).asset_id;
    ctx.mockImmich.setAssetMetaHook(({ id: assetId, res }) => {
      if (assetId !== flakyId) return false;
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end("{}");
      return true;
    });
    let allBody;
    try {
      const all = await post("/api/family/photos/trash/restore", {}, { Cookie: ctx.ownerCookie });
      assert.equal(all.status, 200);
      allBody = await all.json();
    } finally {
      ctx.mockImmich.setAssetMetaHook(null);
    }
    assert.equal(allBody.tombstones.complete, false);
    assert.equal(allBody.tombstones.unresolved, 1);
    assert.deepEqual(stones(owner).map((x) => x.asset_id).sort(), [flakyId, goneId].sort(), "The unverified record is kept, never silently dropped");
    const retry = await post("/api/family/photos/deleted-checksums/reconcile", {}, { Cookie: ctx.ownerCookie });
    assert.equal(retry.status, 200);
    const retryBody = await retry.json();
    assert.deepEqual({ removed: retryBody.removed, complete: retryBody.complete }, { removed: 1, complete: true });
    const left = stones(owner).map((x) => x.asset_id);
    assert.deepEqual(left, [goneId], "Live restored assets are cleared; the permanently deleted one stays blacklisted");
    assert.equal((await post("/api/family/photos/deleted-checksums/reconcile", { afterRowId: -1 }, { Cookie: ctx.ownerCookie })).status, 400);
    assert.equal((await post("/api/family/photos/deleted-checksums/reconcile", {})).status, 401);
    assert.equal(stones(ctx.familyUser.id).length, 1, "Restore-all never touches another member's records");
  });

  await step("Explicit clear removes only the caller's own checksums", async () => {
    seed(owner, [{ assetId: id(8), checksum: expectHex(id(8)) }]);
    const other = await post("/api/family/photos/deleted-checksums/clear", { checksums: [expectHex(id(8)), expectHex(id(3))] }, { Cookie: ctx.familyCookie });
    assert.equal((await other.json()).cleared, 1, "Family member clears only their own record");
    assert.ok(stones(owner).some((x) => x.asset_id === id(8)));
    const mine = await post("/api/family/photos/deleted-checksums/clear", { checksums: [expectHex(id(8))] }, { "x-api-key": ctx.mockImmich.ownerKey });
    assert.equal((await mine.json()).cleared, 1);
    assert.equal((await post("/api/family/photos/deleted-checksums/clear", { checksums: [expectHex(id(8))] })).status, 401);
  });
} finally {
  await ctx.stop();
}

// ---------- Android backup contract ----------
await step("Android worker consults the delete blacklist before Immich dedup/upload, skips & marks hits, and degrades loudly", () => {
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
  const worker = read("android/app/src/main/java/org/orangehub/app/PhotoBackupWorker.kt");
  const gate = read("android/app/src/main/java/org/orangehub/app/DeletedChecksumGate.kt");
  const prefs = read("android/app/src/main/java/org/orangehub/app/PhotoBackupPrefs.kt");
  const unit = read("android/app/src/test/java/org/orangehub/app/DeletedChecksumGateTest.kt");
  const gateCall = worker.indexOf("queryDeletedChecksums(");
  const dedupCall = worker.indexOf("val toUpload = filterMissingAssets(");
  assert.ok(gateCall > 0 && dedupCall > gateCall, "Blacklist lookup must run before bulk-upload-check / upload");
  assert.ok(
    gate.includes('CHECK_PATH = "/api/family/photos/deleted-checksums/check"') && worker.includes("${OriginGuard.BASE_URL}${DeletedChecksumGate.CHECK_PATH}"),
    "Worker must call the hub check endpoint on the pinned hub origin"
  );
  assert.ok(worker.includes("validateTrustedHubUrl"), "Hub endpoint must be origin-pinned like the photos endpoint");
  assert.ok(worker.includes("PhotoBackupPrefs.putDeletedSkipMarkers(") && worker.includes("DeletedChecksumGate.encodeSkipMarker(rev,"), "Hits are marked locally with the server tombstoneRev");
  assert.ok(worker.includes("DeletedChecksumGate.shouldSkip(") && worker.includes("currentTombstoneRev"), "Local markers are honoured only while the server revision is unchanged");
  assert.ok(worker.indexOf("val revProbe = queryDeletedChecksums(") > 0 && worker.indexOf("val revProbe = queryDeletedChecksums(") < worker.indexOf("var batchStart = 0"), "Each run probes the current tombstoneRev before using local markers");
  assert.ok(!worker.includes("isDeletedSkipped(") && !prefs.includes("putBoolean(deletedSkipKey"), "No permanent boolean skip markers");
  assert.ok(/Log\.w\(TAG, "[^"]*删除记录/.test(worker), "Unreachable blacklist must be logged, never swallowed");
  assert.ok(worker.includes("deletedGateDegraded"), "Degraded runs must surface in the final status");
  assert.ok(gate.includes("MAX_BATCH = 500") && gate.includes("fun parseDeletedResponse") && gate.includes("fun normalizeSha1"), "Pure gate helpers");
  assert.ok(prefs.includes('"skipdel:'), "Local skip marker is namespaced per binding");
  for (const name of ["hitsAreSkippedAndOnlyRequestedChecksumsCount", "malformedResponseDegradesWithoutBlocking", "malformedArrayItemsDegradeInsteadOfBeingSkipped", "batchesNeverExceedServerCap", "normalizesAndDeduplicatesHex", "restoreOrClearRevisionRevalidatesAndAllowsUploadOnSecondRound", "skipMarkersExpireAndRejectGarbage"]) {
    assert.ok(unit.includes(`fun ${name}(`), `Missing Android unit test ${name}`);
  }
});

console.log("Delete tombstone tests passed!\n");
