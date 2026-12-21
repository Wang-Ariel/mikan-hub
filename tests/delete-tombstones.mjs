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
    assert.deepEqual((await single.json()).tombstones, { recorded: 1, missing: 0 });
    const soft = await post("/api/family/photos/assets/bulk-delete", { ids: [id(2), id(3)], force: false }, { Cookie: ctx.ownerCookie });
    assert.equal(soft.status, 200);
    assert.deepEqual((await soft.json()).tombstones, { recorded: 2, missing: 0 });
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
      assert.deepEqual((await r.json()).tombstones, { recorded: 1, missing: 1 });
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
    assert.deepEqual((await viaCookie.json()).deleted.sort(), hits.sort());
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
    const r = await post("/api/family/photos/trash/restore", { ids: [id(2)] }, { Cookie: ctx.ownerCookie });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).tombstonesCleared, 1);
    assert.ok(!stones(owner).some((x) => x.asset_id === id(2)));
    const goneId = "99999999-9999-4999-8999-999999999999";
    seed(owner, [{ assetId: goneId, checksum: sha1(goneId, "hex") }]);
    seed(ctx.familyUser.id, [{ assetId: id(3), checksum: expectHex(id(3)) }]);
    const all = await post("/api/family/photos/trash/restore", {}, { Cookie: ctx.ownerCookie });
    assert.equal(all.status, 200);
    const left = stones(owner).map((x) => x.asset_id);
    assert.deepEqual(left, [goneId], "Live restored assets are cleared; the permanently deleted one stays blacklisted");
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
    gate.includes('CHECK_PATH = "/api/family/photos/deleted-checksums/check"') && worker.includes("${NativeBridgeSecurity.BASE_URL}${DeletedChecksumGate.CHECK_PATH}"),
    "Worker must call the hub check endpoint on the pinned hub origin"
  );
  assert.ok(worker.includes("validateTrustedHubUrl"), "Hub endpoint must be origin-pinned like the photos endpoint");
  assert.ok(worker.includes("PhotoBackupPrefs.markDeletedSkippedBatch("), "Hits must be marked locally to avoid re-asking every run");
  assert.ok(worker.includes("PhotoBackupPrefs.isDeletedSkipped("), "Marked hits must be skipped before hashing/dedup next time");
  assert.ok(/Log\.w\(TAG, "[^"]*删除记录/.test(worker), "Unreachable blacklist must be logged, never swallowed");
  assert.ok(worker.includes("deletedGateDegraded"), "Degraded runs must surface in the final status");
  assert.ok(gate.includes("MAX_BATCH = 500") && gate.includes("fun parseDeletedResponse") && gate.includes("fun normalizeSha1"), "Pure gate helpers");
  assert.ok(prefs.includes('"skipdel:'), "Local skip marker is namespaced per binding");
  for (const name of ["hitsAreSkippedAndOnlyRequestedChecksumsCount", "malformedResponseDegradesWithoutBlocking", "batchesNeverExceedServerCap", "normalizesAndDeduplicatesHex"]) {
    assert.ok(unit.includes(`fun ${name}(`), `Missing Android unit test ${name}`);
  }
});

console.log("Delete tombstone tests passed!\n");
