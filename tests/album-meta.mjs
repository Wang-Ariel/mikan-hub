// 相册置顶与自定义标签：账号隔离、越权与字段校验、并发原子写、损坏文件容错、自动分类标识透出。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { REPO_ROOT, startFixtureServer } from "./fixture-server.mjs";

const require = createRequire(import.meta.url);
const albumMeta = require(path.join(REPO_ROOT, "family-hub", "album-meta.js"));

console.log("=== Album meta: pin & custom tags ===");

async function test(name, fn) {
  await fn();
  console.log(`  [PASS] ${name}`);
}

// ---------- Unit: store module ----------
await test("normalizeTag trims, collapses whitespace, strips zero-width chars and rejects unsafe / oversized tags", () => {
  assert.deepEqual(albumMeta.normalizeTag("  海边   假期 "), { tag: "海边 假期" });
  assert.deepEqual(albumMeta.normalizeTag("ca\u200bt\u0007"), { tag: "ca t" });
  assert.deepEqual(albumMeta.normalizeTag("a\u202eb\u2066c"), { tag: "a b c" });
  for (const bad of ["", "   ", "<script>", "a\"b", "x'y", "`cmd`", "a&b", "back\\slash", 12, null, {}, ["x"]]) {
    assert.ok(albumMeta.normalizeTag(bad).error, `tag ${JSON.stringify(bad)} must be rejected`);
  }
  assert.ok(albumMeta.normalizeTag("一".repeat(20)).tag);
  assert.ok(albumMeta.normalizeTag("一".repeat(21)).error);
  // Astral characters count once each
  assert.ok(albumMeta.normalizeTag("\u{1F431}".repeat(20)).tag);
});

await test("parseMetaPatch accepts only pinned:boolean and tags:string[] (deduped case-insensitively, max 8)", () => {
  assert.deepEqual(albumMeta.parseMetaPatch({ pinned: true }), { patch: { pinned: true } });
  assert.deepEqual(albumMeta.parseMetaPatch({ tags: ["Cat", "cat", " CAT ", "Dog"] }), { patch: { tags: ["Cat", "Dog"] } });
  assert.deepEqual(albumMeta.parseMetaPatch({ addTags: ["新"], removeTags: ["旧"] }), { patch: { addTags: ["新"], removeTags: ["旧"] } });
  assert.deepEqual(albumMeta.parseMetaPatch({ tags: Array.from({ length: 8 }, (_, i) => `t${i}`) }).patch.tags.length, 8);
  for (const bad of [
    null,
    [],
    "x",
    {},
    { pinned: "yes" },
    { pinned: 1 },
    { tags: "a" },
    { tags: [1] },
    { tags: ["a"], addTags: ["b"] },
    { tags: ["a"], removeTags: ["b"] },
    { addTags: "b" },
    { removeTags: [1] },
    { tags: Array.from({ length: 9 }, (_, i) => `t${i}`) },
    { tags: ["ok"], owner: "someone-else" },
    { __proto__: null, userId: "x" },
  ]) {
    assert.ok(albumMeta.parseMetaPatch(bad).error, `patch ${JSON.stringify(bad)} must be rejected`);
  }
});

await test("store isolates users, supports partial patches, renames/deletes tags, prunes stale albums and writes atomically", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "album-meta-unit-"));
  try {
    const file = path.join(dir, "album-meta.json");
    const store = albumMeta.createAlbumMetaStore(file, { log: () => {} });
    assert.deepEqual([...store.forUser("user-a")], []);
    store.update("user-a", "album-1", { pinned: true });
    store.update("user-a", "album-1", { tags: ["海边", "家人"] });
    store.update("user-a", "album-2", { tags: ["家人"] });
    store.update("user-b", "album-1", { tags: ["私人"] });
    assert.deepEqual(store.forUser("user-a").get("album-1"), { pinned: true, tags: ["海边", "家人"] });
    assert.deepEqual(store.forUser("user-b").get("album-1"), { pinned: false, tags: ["私人"] });
    assert.equal(store.forUser("user-b").has("album-2"), false);

    assert.deepEqual(store.renameTag("user-a", "家人", "海边"), { changed: 2 });
    assert.deepEqual(store.forUser("user-a").get("album-1").tags, ["海边"], "rename into an existing tag must dedupe");
    assert.deepEqual(store.forUser("user-a").get("album-2").tags, ["海边"]);
    assert.deepEqual(store.forUser("user-b").get("album-1").tags, ["私人"], "rename never touches other accounts");

    store.renameTag("user-a", "海边", null);
    assert.equal(store.forUser("user-a").has("album-2"), false, "album without pin or tags is cleaned up");
    assert.deepEqual(store.forUser("user-a").get("album-1"), { pinned: true, tags: [] });

    store.update("user-a", "album-3", { pinned: true });
    assert.equal(store.prune("user-a", ["album-1"]), 1);
    assert.equal(store.forUser("user-a").has("album-3"), false);
    assert.equal(store.forUser("user-b").has("album-1"), true, "prune is scoped to one account");

    const leftovers = fs.readdirSync(dir).filter((f) => f !== "album-meta.json");
    assert.deepEqual(leftovers, [], "no temp files left behind");
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(raw.version, 1);
    assert.deepEqual(Object.keys(raw.users).sort(), ["user-a", "user-b"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test("store tolerates corrupt or malformed JSON and keeps the bad file aside", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "album-meta-corrupt-"));
  try {
    const file = path.join(dir, "album-meta.json");
    fs.writeFileSync(file, "{ not json");
    const logs = [];
    const store = albumMeta.createAlbumMetaStore(file, { log: (m) => logs.push(m) });
    assert.deepEqual([...store.forUser("user-a")], []);
    assert.ok(fs.readdirSync(dir).some((f) => f.startsWith("album-meta.json.corrupt-")), "corrupt file is preserved");
    assert.ok(logs.length === 1 && !logs[0].includes("not json"), "log never echoes file content");
    store.update("user-a", "album-1", { pinned: true });
    assert.equal(store.forUser("user-a").get("album-1").pinned, true);

    fs.writeFileSync(
      file,
      JSON.stringify({
        users: {
          "user-a": { albums: { "album-1": { pinned: "yes", tags: ["ok", 5, "<bad>"] }, "album-2": { pinned: true, tags: "x" } } },
          "../evil": { albums: { a: { pinned: true } } },
          "user-c": [],
        },
      })
    );
    const m = store.forUser("user-a");
    assert.equal(m.has("album-1"), false, "malformed entry without valid pin/tags is dropped");
    assert.deepEqual(m.get("album-2"), { pinned: true, tags: [] });
    assert.deepEqual([...store.forUser("../evil")], []);
    assert.deepEqual([...store.forUser("constructor")], []);
    assert.deepEqual([...store.forUser("__proto__")], []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test("store fails closed on I/O read failure, quarantine failure, short write and fsync error", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "album-meta-fault-"));
  const origRead = fs.readFileSync;
  const origRename = fs.renameSync;
  const origWrite = fs.writeSync;
  const origFsync = fs.fsyncSync;
  try {
    const file = path.join(dir, "album-meta.json");
    const store = albumMeta.createAlbumMetaStore(file, { log: () => {} });
    store.update("user-a", "album-1", { pinned: true, tags: ["原始"] });
    const snapshot = origRead.call(fs, file, "utf8");

    // 1. Transient read I/O error must throw and must NOT overwrite user-a with user-b only
    const store2 = albumMeta.createAlbumMetaStore(file, { log: () => {} });
    fs.readFileSync = (...args) => {
      if (String(args[0]) === file) {
        const e = new Error("simulated EIO");
        e.code = "EIO";
        throw e;
      }
      return origRead.apply(fs, args);
    };
    assert.throws(() => store2.update("user-b", "album-2", { pinned: true }), /EIO|simulated/);
    fs.readFileSync = origRead;
    assert.equal(origRead.call(fs, file, "utf8"), snapshot, "existing store untouched after read EIO");

    // 2. Corrupt file whose quarantine rename fails must throw and never overwrite original
    fs.writeFileSync(file, "{corrupt");
    const store3 = albumMeta.createAlbumMetaStore(file, { log: () => {} });
    fs.renameSync = (from, to) => {
      if (String(from) === file) {
        const e = new Error("simulated EACCES");
        e.code = "EACCES";
        throw e;
      }
      return origRename.call(fs, from, to);
    };
    assert.throws(() => store3.update("user-b", "album-2", { pinned: true }), /corrupt_quarantine_failed/);
    fs.renameSync = origRename;
    assert.equal(origRead.call(fs, file, "utf8"), "{corrupt", "corrupt original preserved when quarantine fails");

    // Restore clean store for write fault checks
    fs.writeFileSync(file, snapshot);
    const store4 = albumMeta.createAlbumMetaStore(file, { log: () => {} });

    // 3. Partial writeSync loop writes full UTF-8 buffer cleanly
    fs.writeSync = (fd, buf, off, len) => origWrite.call(fs, fd, buf, off, Math.min(len, 7));
    store4.update("user-b", "album-2", { tags: ["分段写入测试"] });
    fs.writeSync = origWrite;
    const afterPartial = JSON.parse(origRead.call(fs, file, "utf8"));
    assert.deepEqual(afterPartial.users["user-b"].albums["album-2"].tags, ["分段写入测试"]);
    assert.deepEqual(afterPartial.users["user-a"].albums["album-1"].tags, ["原始"]);

    // 4. Zero-byte short write aborts, leaves previous valid file intact and cleans up temp file
    const beforeZero = origRead.call(fs, file, "utf8");
    fs.writeSync = () => 0;
    assert.throws(() => store4.update("user-b", "album-2", { tags: ["坏数据"] }), /short_write/);
    fs.writeSync = origWrite;
    assert.equal(origRead.call(fs, file, "utf8"), beforeZero, "valid store intact after short write");
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp")), [], "no leftover temp file after short write");

    // 5. Real fsyncSync failure aborts and preserves previous valid file
    fs.fsyncSync = () => {
      const e = new Error("simulated ENOSPC");
      e.code = "ENOSPC";
      throw e;
    };
    assert.throws(() => store4.update("user-b", "album-2", { tags: ["失落"] }), /ENOSPC|simulated/);
    fs.fsyncSync = origFsync;
    assert.equal(origRead.call(fs, file, "utf8"), beforeZero, "valid store intact after fsync failure");
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp")), [], "no leftover temp file after fsync failure");

    // 6. prune with beforeTs protects concurrently written entries
    const cutoff = Date.now() - 10;
    store4.update("user-a", "album-fresh", { pinned: true });
    assert.equal(store4.prune("user-a", ["album-1"], { beforeTs: cutoff }), 0);
    assert.equal(store4.forUser("user-a").has("album-fresh"), true, "fresh entry newer than snapshot kept");
  } finally {
    fs.readFileSync = origRead;
    fs.renameSync = origRename;
    fs.writeSync = origWrite;
    fs.fsyncSync = origFsync;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test("backup scripts archive album-meta.json safely (default path, custom ALBUM_META_PATH, fail-closed missing path)", () => {
  const localBackup = fs.readFileSync(path.join(REPO_ROOT, "scripts", "backup-local.sh"), "utf8");
  const azureBackup = fs.readFileSync(path.join(REPO_ROOT, "contrib", "azure", "backup-to-blob.py"), "utf8");
  for (const [name, src] of [
    ["scripts/backup-local.sh", localBackup],
    ["contrib/azure/backup-to-blob.py", azureBackup],
  ]) {
    assert.ok(src.includes("album-meta.json"), `${name} must back up album-meta.json`);
    assert.ok(src.includes("ALBUM_META_PATH"), `${name} must support explicit ALBUM_META_PATH`);
    assert.ok(src.includes("json.loads(") && src.includes("meta_snap"), `${name} must read once, validate JSON and snapshot before tar.add`);
  }

  // Real execution test of scripts/backup-local.sh with default path, custom ALBUM_META_PATH, and missing custom path
  const pyBin = process.platform === "win32" ? "python" : "python3";
  const bashBin = process.platform === "win32" ? "bash" : "/bin/bash";
  const tmpDeploy = fs.mkdtempSync(path.join(os.tmpdir(), "album-meta-backup-"));
  try {
    const hubDir = path.join(tmpDeploy, "data", "family-hub");
    const backupDir = path.join(tmpDeploy, "backups");
    const fakeBinDir = path.join(tmpDeploy, "fake-bin");
    fs.mkdirSync(hubDir, { recursive: true });
    fs.mkdirSync(fakeBinDir, { recursive: true });
    // Isolate from host Docker so backup test NEVER touches any running immich_postgres
    let isolatedPath;
    if (process.platform === "win32") {
      isolatedPath = String(process.env.PATH || "")
        .split(path.delimiter)
        .filter((dir) => {
          if (!dir) return false;
          try {
            return !fs.existsSync(path.join(dir, "docker.exe")) && !fs.existsSync(path.join(dir, "docker"));
          } catch {
            return true;
          }
        })
        .join(path.delimiter);
    } else {
      const dockerStub = path.join(fakeBinDir, "docker");
      fs.writeFileSync(dockerStub, "#!/usr/bin/env bash\nexit 1\n", { mode: 0o755 });
      isolatedPath = `${fakeBinDir}${path.delimiter}${process.env.PATH || ""}`;
    }
    const defaultMeta = { version: 1, users: { u1: { albums: { a1: { pinned: true, tags: ["默认备份"] } } } } };
    fs.writeFileSync(path.join(hubDir, "album-meta.json"), JSON.stringify(defaultMeta));

    const runBackup = (extraEnv, baseEnv = process.env) => {
      const env = {};
      for (const [k, v] of Object.entries(baseEnv)) {
        if (k.toUpperCase() === "ALBUM_META_PATH") continue;
        env[k] = v;
      }
      env.PATH = isolatedPath;
      env.DEPLOY_DIR = tmpDeploy;
      env.BACKUP_DIR = backupDir;
      Object.assign(env, extraEnv);
      return spawnSync(bashBin, [path.join(REPO_ROOT, "scripts", "backup-local.sh")], {
        env,
        encoding: "utf8",
      });
    };
    const readArchivedMeta = (archivePath) => {
      const r = spawnSync(
        pyBin,
        ["-B", "-c", "import sys, tarfile; t=tarfile.open(sys.argv[1],'r:gz'); print(t.extractfile('album-meta.json').read().decode('utf-8'))", archivePath],
        { encoding: "utf8" }
      );
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout);
    };

    const mixedCaseDecoy = path.join(tmpDeploy, "mixed-case-decoy.json");
    fs.writeFileSync(mixedCaseDecoy, JSON.stringify({ version: 1, users: { decoy: { albums: { d1: { pinned: true, tags: ["串味"] } } } } }));
    const r1 = runBackup({}, { ...process.env, album_meta_path: mixedCaseDecoy });
    assert.equal(r1.status, 0, `default backup failed: ${r1.stderr}`);
    const archives1 = fs.readdirSync(backupDir).filter((f) => f.endsWith(".tar.gz")).sort();
    assert.ok(archives1.length >= 1, "backup archive created");
    assert.deepEqual(readArchivedMeta(path.join(backupDir, archives1[archives1.length - 1])), defaultMeta);

    const customMetaPath = path.join(tmpDeploy, "custom-meta.json");
    const customMeta = { version: 1, users: { u2: { albums: { a2: { pinned: true, tags: ["自定义路径"] } } } } };
    fs.writeFileSync(customMetaPath, JSON.stringify(customMeta));
    const backupDir2 = path.join(tmpDeploy, "backups-custom");
    const r2 = runBackup({ BACKUP_DIR: backupDir2, ALBUM_META_PATH: customMetaPath });
    assert.equal(r2.status, 0, `custom ALBUM_META_PATH backup failed: ${r2.stderr}`);
    const archives2 = fs.readdirSync(backupDir2).filter((f) => f.endsWith(".tar.gz")).sort();
    assert.deepEqual(readArchivedMeta(path.join(backupDir2, archives2[archives2.length - 1])), customMeta);

    const missingBackupDir = path.join(tmpDeploy, "backups-missing");
    const r3 = runBackup({ BACKUP_DIR: missingBackupDir, ALBUM_META_PATH: path.join(tmpDeploy, "does-not-exist.json") });
    assert.notEqual(r3.status, 0, "explicit missing ALBUM_META_PATH must fail closed");
    const leftoverEntries = fs.existsSync(missingBackupDir) ? fs.readdirSync(missingBackupDir) : [];
    assert.deepEqual(leftoverEntries, [], "failed backup must leave zero partial archive or temp files");
  } finally {
    fs.rmSync(tmpDeploy, { recursive: true, force: true });
  }
});

// ---------- Integration: real server + mock Immich ----------
const prevAlbumMetaEnv = process.env.ALBUM_META_PATH;
const decoyMetaPath = path.join(os.tmpdir(), `album-meta-decoy-${randomUUID()}.json`);
process.env.ALBUM_META_PATH = decoyMetaPath;
const ctx = await startFixtureServer();
if (prevAlbumMetaEnv === undefined) delete process.env.ALBUM_META_PATH;
else process.env.ALBUM_META_PATH = prevAlbumMetaEnv;
try {
  const base = ctx.baseUrl;
  const metaFile = path.join(path.dirname(ctx.hubDbPath), "album-meta.json");
  const privateAlbum = ctx.mockImmich.privateAlbumId; // owned by A, not visible to B
  const sharedAlbum = ctx.mockImmich.sharedAlbumId; // shared with B (fixture lists it only for members)
  const ownerOnly = (name, extra) => ({
    id: randomUUID(),
    albumName: name,
    description: "",
    assetCount: 3,
    shared: false,
    albumUsers: [{ user: { id: "immich-u-1", name: "Owner User", email: "owner-photos@example.com" }, role: "owner" }],
    updatedAt: "2026-06-01T10:00:00.000Z",
    ...(extra || {}),
  });
  // Shared by A with B as a viewer; listed for A as owned and for B as shared-with-me
  const familyAlbum = ownerOnly("家庭共享合集", {
    shared: true,
    albumUsers: [
      { user: { id: "immich-u-1", name: "Owner User", email: "owner-photos@example.com" }, role: "owner" },
      { user: { id: "immich-u-2", name: "Restricted Guest", email: "restricted@example.com" }, role: "viewer" },
    ],
  });
  const petAlbum = ownerOnly("猫咪日常", { startDate: "2024-01-01T00:00:00.000Z", endDate: "2026-11-01T00:00:00.000Z" });
  const petAlbum2 = ownerOnly("狗狗日常");
  const ruleAlbum = ownerOnly("海边风景");
  const offRuleAlbum = ownerOnly("关闭规则的相册");
  const extraAlbums = Array.from({ length: 6 }, (_, i) => ownerOnly(`并发相册 ${i + 1}`));
  for (const a of [familyAlbum, petAlbum, petAlbum2, ruleAlbum, offRuleAlbum, ...extraAlbums]) ctx.mockImmich.addMockAlbum(a);

  const req = (cookie, method, url, body) =>
    fetch(`${base}${url}`, {
      method,
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
  const patchMeta = (cookie, albumId, body) => req(cookie, "PATCH", `/api/family/photos/albums/${albumId}/meta`, body);
  const listAlbums = async (cookie, qs = "refresh=1") => {
    const r = await req(cookie, "GET", `/api/family/photos/albums?${qs}`);
    assert.equal(r.status, 200);
    const data = await r.json();
    return new Map(data.albums.map((a) => [a.id, a]));
  };

  await test("PATCH meta requires login and a bound photo account", async () => {
    assert.equal((await patchMeta("", privateAlbum, { pinned: true })).status, 401);
    const unbound = await patchMeta(ctx.familyCookie, privateAlbum, { pinned: true });
    assert.equal(unbound.status, 400);
    assert.equal((await unbound.json()).error, "immich_not_linked");
    assert.equal((await req("", "PATCH", "/api/family/photos/album-tags", { from: "a", to: "b" })).status, 401);
  });

  await test("GET albums exposes pinned/tags/subjectType/hasSmartRule defaults", async () => {
    const albums = await listAlbums(ctx.ownerCookie);
    const a = albums.get(privateAlbum);
    assert.ok(a, "owned album listed");
    assert.equal(a.pinned, false);
    assert.deepEqual(a.tags, []);
    assert.equal(a.subjectType, null);
    assert.equal(a.hasSmartRule, false);
    for (const key of ["albumName", "description", "startDate", "endDate", "updatedAt", "assetCount", "shared", "isOwned", "role", "memberCount"]) {
      assert.ok(Object.prototype.hasOwnProperty.call(a, key), `existing field ${key} kept`);
    }
  });

  await test("owner pins and tags an album; tags are normalized and deduped", async () => {
    const r = await patchMeta(ctx.ownerCookie, privateAlbum, { pinned: true, tags: [" 海边 ", "海边", "Family", "family", "2026  三亚"] });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.deepEqual(body, { ok: true, albumId: privateAlbum, pinned: true, tags: ["海边", "Family", "2026 三亚"] });
    assert.equal(r.headers.get("cache-control"), "private, no-store");
    const a = (await listAlbums(ctx.ownerCookie)).get(privateAlbum);
    assert.equal(a.pinned, true);
    assert.deepEqual(a.tags, ["海边", "Family", "2026 三亚"]);
    // Without refresh=1 (short server cache) the meta must still be current
    const cached = (await listAlbums(ctx.ownerCookie, "")).get(privateAlbum);
    assert.equal(cached.pinned, true);
    // Partial patch keeps the other field
    await patchMeta(ctx.ownerCookie, privateAlbum, { pinned: false });
    const after = (await listAlbums(ctx.ownerCookie)).get(privateAlbum);
    assert.equal(after.pinned, false);
    assert.deepEqual(after.tags, ["海边", "Family", "2026 三亚"]);
    await patchMeta(ctx.ownerCookie, privateAlbum, { pinned: true });
  });

  await test("account isolation: A's pins and tags never leak to B (shared album) and vice versa", async () => {
    const ra = await patchMeta(ctx.ownerCookie, familyAlbum.id, { pinned: true, tags: ["A 的私密标签"] });
    assert.equal(ra.status, 200);
    const bView = await listAlbums(ctx.restrictedCookie);
    const bShared = bView.get(familyAlbum.id);
    assert.ok(bShared, "B sees the shared album");
    assert.equal(bShared.pinned, false, "A's pin must not leak to B");
    assert.deepEqual(bShared.tags, [], "A's tags must not leak to B");
    assert.equal(bView.has(privateAlbum), false);
    assert.ok(!JSON.stringify([...bView.values()]).includes("A 的私密标签"));

    const rb = await patchMeta(ctx.restrictedCookie, familyAlbum.id, { tags: ["B 自己的"] });
    assert.equal(rb.status, 200, "member of a shared album may organize it for themselves");
    assert.deepEqual((await listAlbums(ctx.restrictedCookie)).get(familyAlbum.id).tags, ["B 自己的"]);
    const aShared = (await listAlbums(ctx.ownerCookie)).get(familyAlbum.id);
    assert.deepEqual(aShared.tags, ["A 的私密标签"], "B's tags must not leak to A");
    assert.equal(aShared.pinned, true);
  });

  await test("forged / unauthorized / unknown album IDs are rejected and never persisted", async () => {
    const before = fs.readFileSync(metaFile, "utf8");
    const forbidden = await patchMeta(ctx.restrictedCookie, privateAlbum, { pinned: true, tags: ["越权"] });
    assert.equal(forbidden.status, 403, "B cannot organize A's private album");
    assert.equal((await forbidden.json()).error, "album_forbidden");
    const unknown = await patchMeta(ctx.ownerCookie, randomUUID(), { pinned: true });
    assert.equal(unknown.status, 404);
    for (const badId of ["not-a-uuid", "..%2F..%2Fetc", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa"]) {
      assert.equal((await patchMeta(ctx.ownerCookie, badId, { pinned: true })).status, 400, `bad id ${badId}`);
    }
    assert.equal(fs.readFileSync(metaFile, "utf8"), before, "rejected requests leave the store untouched");
    assert.ok(!fs.readFileSync(metaFile, "utf8").includes("越权"));
  });

  await test("invalid fields, types, counts, lengths and XSS characters are rejected with 400", async () => {
    const cases = [
      { pinned: "true" },
      { tags: "海边" },
      { tags: [123] },
      { tags: [null] },
      { tags: Array.from({ length: 9 }, (_, i) => `标签${i}`) },
      { tags: ["一".repeat(21)] },
      { tags: ["<img src=x onerror=alert(1)>"] },
      { tags: ["a\"><script>"] },
      { tags: ["ok"], userId: ctx.restrictedUser.id },
      { owner: "x" },
      {},
      [],
    ];
    for (const body of cases) {
      const r = await patchMeta(ctx.ownerCookie, privateAlbum, body);
      assert.equal(r.status, 400, `body ${JSON.stringify(body)} => ${r.status}`);
      assert.equal((await r.json()).error, "invalid_album_meta");
    }
    const malformed = await patchMeta(ctx.ownerCookie, privateAlbum, "{bad json");
    assert.ok(malformed.status >= 400 && malformed.status < 500);
    const a = (await listAlbums(ctx.ownerCookie)).get(privateAlbum);
    assert.deepEqual(a.tags, ["海边", "Family", "2026 三亚"], "state unchanged after rejected writes");
    const raw = fs.readFileSync(metaFile, "utf8");
    assert.ok(!raw.includes("<") && !raw.includes(">"), "no HTML-sensitive characters persisted");
  });

  await test("concurrent writes from both accounts are atomic: no lost updates, valid JSON, no temp files", async () => {
    const ops = [];
    extraAlbums.forEach((alb, i) => {
      ops.push(patchMeta(ctx.ownerCookie, alb.id, { pinned: i % 2 === 0 }));
      ops.push(patchMeta(ctx.ownerCookie, alb.id, { tags: [`并发${i}`, "批量"] }));
    });
    for (let i = 0; i < 6; i++) ops.push(patchMeta(ctx.restrictedCookie, familyAlbum.id, { pinned: i % 2 === 1 }));
    const results = await Promise.all(ops);
    assert.ok(results.every((r) => r.status === 200), `all concurrent writes succeed: ${results.map((r) => r.status)}`);
    const albums = await listAlbums(ctx.ownerCookie);
    extraAlbums.forEach((alb, i) => {
      const a = albums.get(alb.id);
      assert.equal(a.pinned, i % 2 === 0, `pin kept for ${alb.albumName}`);
      assert.deepEqual(a.tags, [`并发${i}`, "批量"], `tags kept for ${alb.albumName}`);
    });
    const parsed = JSON.parse(fs.readFileSync(metaFile, "utf8"));
    assert.equal(parsed.version, 1);
    assert.deepEqual(parsed.users[ctx.restrictedUser.id].albums[familyAlbum.id].tags, ["B 自己的"]);
    const dirFiles = fs.readdirSync(path.dirname(metaFile)).filter((f) => f.startsWith("album-meta.json") && f !== "album-meta.json");
    assert.deepEqual(dirFiles, [], "no temp files left");
  });

  await test("subjectType and hasSmartRule are derived read-only from pet/person pairs and smart rules", async () => {
    const db = new DatabaseSync(ctx.hubDbPath);
    try {
      db.prepare("INSERT OR REPLACE INTO subject_pairs (owner, kind, rev, settings) VALUES (?, ?, ?, ?)").run(
        "immich-u-1",
        "pets",
        randomUUID(),
        JSON.stringify({ albums: [petAlbum.id, petAlbum2.id], people: [] })
      );
      db.prepare("INSERT OR REPLACE INTO subject_pairs (owner, kind, rev, settings) VALUES (?, ?, ?, ?)").run(
        "immich-u-1",
        "people",
        randomUUID(),
        JSON.stringify({ albums: [familyAlbum.id, extraAlbums[0].id], people: [randomUUID(), randomUUID()] })
      );
    } finally {
      db.close();
    }
    const put = (albumId, matchMode) =>
      req(ctx.ownerCookie, "PUT", `/api/family/photos/albums/${albumId}/smart-rule`, { matchMode, keywords: "", autoAdd: false });
    assert.equal((await put(ruleAlbum.id, "visual")).status, 200);
    assert.equal((await put(offRuleAlbum.id, "off")).status, 200);
    const albums = await listAlbums(ctx.ownerCookie);
    assert.equal(albums.get(petAlbum.id).subjectType, "pet");
    assert.equal(albums.get(petAlbum2.id).subjectType, "pet");
    assert.equal(albums.get(familyAlbum.id).subjectType, "person");
    assert.equal(albums.get(ruleAlbum.id).subjectType, null);
    assert.equal(albums.get(ruleAlbum.id).hasSmartRule, true);
    assert.equal(albums.get(offRuleAlbum.id).hasSmartRule, false);
    assert.equal(albums.get(privateAlbum).hasSmartRule, false);
    // B only learns about the album shared with them; the owner's other pairs stay invisible
    const bView = await listAlbums(ctx.restrictedCookie);
    assert.equal(bView.get(familyAlbum.id).subjectType, "person");
    assert.equal(bView.get(familyAlbum.id).hasSmartRule, false, "owner's smart rules are not exposed to members");
    assert.deepEqual([...bView.keys()].sort(), [sharedAlbum, familyAlbum.id].sort());
    // writable=1 picker list carries the same fields
    const writable = await listAlbums(ctx.ownerCookie, "writable=1");
    assert.equal(writable.get(petAlbum.id).subjectType, "pet");
    assert.equal(writable.get(privateAlbum).pinned, true);
  });

  await test("tag rename / delete applies to the caller's albums only and validates input", async () => {
    await patchMeta(ctx.restrictedCookie, familyAlbum.id, { tags: ["B 自己的", "批量"] });
    const bad = [{ from: "批量" }, { from: "", to: "x" }, { from: "批量", to: "<x>" }, { from: 1, to: "x" }, { from: "批量", to: "x", extra: 1 }, []];
    for (const body of bad) {
      const r = await req(ctx.ownerCookie, "PATCH", "/api/family/photos/album-tags", body);
      assert.equal(r.status, 400, `rename body ${JSON.stringify(body)}`);
    }
    const rn = await req(ctx.ownerCookie, "PATCH", "/api/family/photos/album-tags", { from: "批量", to: "合集" });
    assert.equal(rn.status, 200);
    assert.deepEqual(await rn.json(), { ok: true, changed: 6, from: "批量", to: "合集" });
    let albums = await listAlbums(ctx.ownerCookie);
    assert.deepEqual(albums.get(extraAlbums[1].id).tags, ["并发1", "合集"]);
    assert.deepEqual((await listAlbums(ctx.restrictedCookie)).get(familyAlbum.id).tags, ["B 自己的", "批量"], "B's same-named tag untouched");

    const del = await req(ctx.ownerCookie, "PATCH", "/api/family/photos/album-tags", { from: "合集", to: null });
    assert.equal((await del.json()).changed, 6);
    albums = await listAlbums(ctx.ownerCookie);
    assert.deepEqual(albums.get(extraAlbums[1].id).tags, ["并发1"]);
    // Removing the last tag from an unpinned album drops its record entirely
    await patchMeta(ctx.ownerCookie, extraAlbums[1].id, { tags: [] });
    const parsed = JSON.parse(fs.readFileSync(metaFile, "utf8"));
    assert.equal(Object.prototype.hasOwnProperty.call(parsed.users[ctx.owner.id].albums, extraAlbums[1].id), false);
    assert.equal(fs.existsSync(decoyMetaPath), false, "fixture must isolate ALBUM_META_PATH from parent process.env");
  });

  await test("delta tag updates (addTags/removeTags) preserve concurrent renames and enforce max 8 tags", async () => {
    const target = extraAlbums[3];
    assert.equal((await patchMeta(ctx.ownerCookie, target.id, { tags: ["旧名", "保留"] })).status, 200);
    // Another tab renames 旧名 -> 新名 and adds 并行添加
    assert.equal((await req(ctx.ownerCookie, "PATCH", "/api/family/photos/album-tags", { from: "旧名", to: "新名" })).status, 200);
    assert.equal((await patchMeta(ctx.ownerCookie, target.id, { addTags: ["并行添加"] })).status, 200);
    // First tab only adds 窗口1新增 and removes 保留 via delta patch
    const r = await patchMeta(ctx.ownerCookie, target.id, { addTags: ["窗口1新增"], removeTags: ["保留"] });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.deepEqual(body.tags, ["新名", "并行添加", "窗口1新增"], "concurrent rename & addition preserved without resurrecting 旧名");
    // Adding tags past MAX_TAGS_PER_ALBUM (8) is rejected cleanly with 400
    const overflow = await patchMeta(ctx.ownerCookie, target.id, { addTags: ["t1", "t2", "t3", "t4", "t5", "t6"] });
    assert.equal(overflow.status, 400);
    assert.equal((await overflow.json()).error, "invalid_album_meta");
  });

  await test("deleting an album or losing access prunes its meta on the next full list", async () => {
    const gone = extraAlbums[2];
    const del = await req(ctx.ownerCookie, "DELETE", `/api/family/photos/albums/${gone.id}`);
    assert.equal(del.status, 200);
    let parsed = JSON.parse(fs.readFileSync(metaFile, "utf8"));
    assert.equal(Boolean(parsed.users[ctx.owner.id].albums[gone.id]), false, "DELETE removes meta");

    const vanished = extraAlbums[4];
    assert.ok(parsed.users[ctx.owner.id].albums[vanished.id], "precondition: meta exists");
    ctx.mockImmich.removeMockAlbum(vanished.id);
    await listAlbums(ctx.ownerCookie, "writable=1");
    parsed = JSON.parse(fs.readFileSync(metaFile, "utf8"));
    assert.ok(parsed.users[ctx.owner.id].albums[vanished.id], "filtered (writable) lists never prune");
    await listAlbums(ctx.ownerCookie);
    parsed = JSON.parse(fs.readFileSync(metaFile, "utf8"));
    assert.equal(Boolean(parsed.users[ctx.owner.id].albums[vanished.id]), false, "full list prunes vanished album");
    assert.ok(parsed.users[ctx.owner.id].albums[privateAlbum], "visible albums kept");
    assert.ok(parsed.users[ctx.restrictedUser.id].albums[familyAlbum.id], "other account untouched");
  });

  await test("GET albums never prunes on malformed/incomplete upstream arrays or owned-recheck retries", async () => {
    // 1. Upstream non-array 200 -> 502 and existing owner meta untouched
    ctx.mockImmich.setAlbumsGetHook(({ urlObj, res }) => {
      if (urlObj.searchParams.get("shared") !== "true") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ unexpected: true }));
        return true;
      }
      return false;
    });
    try {
      const badRes = await req(ctx.ownerCookie, "GET", "/api/family/photos/albums?refresh=1");
      assert.equal(badRes.status, 502, "non-array owned albums response must return 502");
      const parsed = JSON.parse(fs.readFileSync(metaFile, "utf8"));
      assert.ok(parsed.users[ctx.owner.id].albums[privateAlbum], "existing meta preserved on non-array 200");
    } finally {
      ctx.mockImmich.setAlbumsGetHook(null);
    }

    // 2. Upstream array containing an invalid/null item -> valid albums shown, but prune is skipped
    ctx.mockImmich.setAlbumsGetHook(({ urlObj, res }) => {
      if (urlObj.searchParams.get("shared") !== "true") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([null]));
        return true;
      }
      return false;
    });
    try {
      const incRes = await req(ctx.restrictedCookie, "GET", "/api/family/photos/albums?refresh=1");
      assert.equal(incRes.status, 200);
      const parsed = JSON.parse(fs.readFileSync(metaFile, "utf8"));
      assert.ok(parsed.users[ctx.restrictedUser.id].albums[familyAlbum.id], "invalid entry in owned list skips prune");
    } finally {
      ctx.mockImmich.setAlbumsGetHook(null);
    }

    // 2b. Upstream album entry with valid ID but missing owner metadata -> filtered from display, MUST NOT prune its tags
    const ownerlessTarget = extraAlbums[5];
    assert.ok(
      JSON.parse(fs.readFileSync(metaFile, "utf8")).users[ctx.owner.id].albums[ownerlessTarget.id],
      "precondition: ownerlessTarget has existing meta"
    );
    ctx.mockImmich.setAlbumsGetHook(({ urlObj, res, keyOwnerId }) => {
      if (keyOwnerId === "immich-u-1" && urlObj.searchParams.get("shared") !== "true") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify([
            { ...familyAlbum },
            { id: ownerlessTarget.id, albumName: "缺少归属字段相册", assetCount: 1, updatedAt: "2026-06-01T10:00:00.000Z" },
          ])
        );
        return true;
      }
      return false;
    });
    try {
      const r = await req(ctx.ownerCookie, "GET", "/api/family/photos/albums?refresh=1");
      assert.equal(r.status, 200);
      const parsed = JSON.parse(fs.readFileSync(metaFile, "utf8"));
      assert.ok(
        parsed.users[ctx.owner.id].albums[ownerlessTarget.id],
        "album with valid ID but missing owner info must NOT be pruned"
      );
      assert.ok(parsed.users[ctx.owner.id].albums[privateAlbum], "other owned album meta must NOT be pruned either");
    } finally {
      ctx.mockImmich.setAlbumsGetHook(null);
    }

    // 2c. Isolated shared-list anomaly checks (each in its own GET alongside a fully valid visible shared album):
    //   (i) missing albumUsers only, (ii) incomplete member row { role, user: null } only, (iii) missing ownerId with valid member row
    assert.equal((await patchMeta(ctx.restrictedCookie, familyAlbum.id, { pinned: true, tags: ["B共享保留"] })).status, 200);
    const validSharedAnchor = {
      id: sharedAlbum,
      albumName: "有效共享锚点相册",
      ownerId: "immich-u-1",
      shared: true,
      assetCount: 2,
      updatedAt: "2026-06-01T10:00:00.000Z",
      albumUsers: [
        { user: { id: "immich-u-1", name: "Owner User" }, role: "owner" },
        { user: { id: "immich-u-2", name: "Restricted Guest" }, role: "viewer" },
      ],
    };

    // (i) missing albumUsers alone -> must NOT prune familyAlbum.id
    ctx.mockImmich.setAlbumsGetHook(({ urlObj, res, keyOwnerId }) => {
      if (keyOwnerId === "immich-u-2" && urlObj.searchParams.get("shared") === "true") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify([
            validSharedAnchor,
            { id: familyAlbum.id, albumName: familyAlbum.albumName, ownerId: "immich-u-1", shared: true, assetCount: 3, updatedAt: "2026-06-01T10:00:00.000Z" },
          ])
        );
        return true;
      }
      return false;
    });
    try {
      const r = await req(ctx.restrictedCookie, "GET", "/api/family/photos/albums?refresh=1");
      assert.equal(r.status, 200);
      const parsed = JSON.parse(fs.readFileSync(metaFile, "utf8"));
      assert.equal(parsed.users[ctx.restrictedUser.id].albums[familyAlbum.id].pinned, true, "(i) pinned preserved when albumUsers missing");
      assert.deepEqual(parsed.users[ctx.restrictedUser.id].albums[familyAlbum.id].tags, ["B共享保留"], "(i) tags preserved when albumUsers missing");
    } finally {
      ctx.mockImmich.setAlbumsGetHook(null);
    }

    // (ii) albumUsers present but contains incomplete member row { role: "viewer", user: null } -> must NOT prune familyAlbum.id
    ctx.mockImmich.setAlbumsGetHook(({ urlObj, res, keyOwnerId }) => {
      if (keyOwnerId === "immich-u-2" && urlObj.searchParams.get("shared") === "true") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify([
            validSharedAnchor,
            {
              id: familyAlbum.id,
              albumName: familyAlbum.albumName,
              ownerId: "immich-u-1",
              shared: true,
              assetCount: 3,
              updatedAt: "2026-06-01T10:00:00.000Z",
              albumUsers: [
                { user: { id: "immich-u-1", name: "Owner User" }, role: "owner" },
                { role: "viewer", user: null },
              ],
            },
          ])
        );
        return true;
      }
      return false;
    });
    try {
      const r = await req(ctx.restrictedCookie, "GET", "/api/family/photos/albums?refresh=1");
      assert.equal(r.status, 200);
      const parsed = JSON.parse(fs.readFileSync(metaFile, "utf8"));
      assert.equal(parsed.users[ctx.restrictedUser.id].albums[familyAlbum.id].pinned, true, "(ii) pinned preserved on incomplete member row");
      assert.deepEqual(parsed.users[ctx.restrictedUser.id].albums[familyAlbum.id].tags, ["B共享保留"], "(ii) tags preserved on incomplete member row");
    } finally {
      ctx.mockImmich.setAlbumsGetHook(null);
    }

    // (iii) missing ownerId with valid member row confirming B -> B STILL sees sharedAlbum and meta is preserved
    ctx.mockImmich.setAlbumsGetHook(({ urlObj, res, keyOwnerId }) => {
      if (keyOwnerId === "immich-u-2" && urlObj.searchParams.get("shared") === "true") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify([
            {
              id: sharedAlbum,
              albumName: "仅含成员列表共享相册",
              shared: true,
              assetCount: 2,
              updatedAt: "2026-06-01T10:00:00.000Z",
              albumUsers: [{ user: { id: "immich-u-2", name: "Restricted Guest" }, role: "viewer" }],
            },
          ])
        );
        return true;
      }
      return false;
    });
    try {
      const r = await req(ctx.restrictedCookie, "GET", "/api/family/photos/albums?refresh=1");
      assert.equal(r.status, 200);
      const body = await r.json();
      assert.ok(body.albums.some((a) => a.id === sharedAlbum), "(iii) confirmed shared member still sees album when ownerId is absent");
      const parsed = JSON.parse(fs.readFileSync(metaFile, "utf8"));
      assert.equal(parsed.users[ctx.restrictedUser.id].albums[familyAlbum.id].pinned, true, "(iii) pinned preserved when ownerId absent");
      assert.deepEqual(parsed.users[ctx.restrictedUser.id].albums[familyAlbum.id].tags, ["B共享保留"], "(iii) tags preserved when ownerId absent");
    } finally {
      ctx.mockImmich.setAlbumsGetHook(null);
    }

    // (iv) non-string member user.id (e.g. {}) alongside valid anchor -> must NOT prune familyAlbum.id
    ctx.mockImmich.setAlbumsGetHook(({ urlObj, res, keyOwnerId }) => {
      if (keyOwnerId === "immich-u-2" && urlObj.searchParams.get("shared") === "true") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify([
            validSharedAnchor,
            {
              id: familyAlbum.id,
              albumName: familyAlbum.albumName,
              ownerId: "immich-u-1",
              shared: true,
              assetCount: 3,
              updatedAt: "2026-06-01T10:00:00.000Z",
              albumUsers: [
                { user: { id: "immich-u-1", name: "Owner User" }, role: "owner" },
                { role: "viewer", user: { id: {} } },
              ],
            },
          ])
        );
        return true;
      }
      return false;
    });
    try {
      const r = await req(ctx.restrictedCookie, "GET", "/api/family/photos/albums?refresh=1");
      assert.equal(r.status, 200);
      const parsed = JSON.parse(fs.readFileSync(metaFile, "utf8"));
      assert.equal(parsed.users[ctx.restrictedUser.id].albums[familyAlbum.id].pinned, true, "(iv) pinned preserved on non-string member id");
      assert.deepEqual(parsed.users[ctx.restrictedUser.id].albums[familyAlbum.id].tags, ["B共享保留"], "(iv) tags preserved on non-string member id");
    } finally {
      ctx.mockImmich.setAlbumsGetHook(null);
    }

    // (v) whitespace-padded upstream album ID -> normalized in albums[], containingAlbumIds & does NOT prune canonical ID meta
    const sampleAssetId = "11111111-1111-4111-8111-111111111101";
    ctx.mockImmich.setAlbumsGetHook(({ urlObj, res, keyOwnerId }) => {
      if (keyOwnerId === "immich-u-2" && urlObj.searchParams.get("assetId") === sampleAssetId) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([{ ...familyAlbum, id: ` ${familyAlbum.id} ` }]));
        return true;
      }
      if (keyOwnerId === "immich-u-2" && urlObj.searchParams.get("shared") === "true") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify([
            validSharedAnchor,
            {
              ...familyAlbum,
              id: ` ${familyAlbum.id} `,
            },
          ])
        );
        return true;
      }
      return false;
    });
    try {
      const r = await req(ctx.restrictedCookie, "GET", "/api/family/photos/albums?refresh=1");
      assert.equal(r.status, 200);
      const body = await r.json();
      assert.ok(body.albums.some((a) => a.id === familyAlbum.id), "(v) padded upstream album ID normalized in response");
      const rAsset = await req(ctx.restrictedCookie, "GET", `/api/family/photos/albums?refresh=1&assetId=${sampleAssetId}`);
      assert.equal(rAsset.status, 200);
      const bodyAsset = await rAsset.json();
      assert.ok(
        bodyAsset.containingAlbumIds.includes(familyAlbum.id) && bodyAsset.albums.some((a) => a.id === familyAlbum.id),
        "(v) containingAlbumIds normalized to match albums[].id"
      );
      const parsed = JSON.parse(fs.readFileSync(metaFile, "utf8"));
      assert.equal(parsed.users[ctx.restrictedUser.id].albums[familyAlbum.id].pinned, true, "(v) pinned preserved on padded album ID");
      assert.deepEqual(parsed.users[ctx.restrictedUser.id].albums[familyAlbum.id].tags, ["B共享保留"], "(v) tags preserved on padded album ID");
    } finally {
      ctx.mockImmich.setAlbumsGetHook(null);
    }

    // 3. Owned-recheck retry while holding older shared snapshot must NOT prune a newly pinned shared album
    const newSharedForB = ownerOnly("并发新共享相册", {
      shared: true,
      albumUsers: [
        { user: { id: "immich-u-1", name: "Owner User", email: "owner-photos@example.com" }, role: "owner" },
        { user: { id: "immich-u-2", name: "Restricted Guest", email: "restricted@example.com" }, role: "viewer" },
      ],
    });
    let ownedReads = 0;
    let sharedReads = 0;
    let triggeredMidFlight = false;
    ctx.mockImmich.setAlbumsGetHook(async ({ urlObj, res, keyOwnerId }) => {
      if (keyOwnerId !== "immich-u-2") return false;
      if (urlObj.searchParams.get("shared") === "true") {
        sharedReads++;
        // Snapshot shared list BEFORE newSharedForB exists
        const oldSharedSnap = [familyAlbum];
        if (!triggeredMidFlight) {
          triggeredMidFlight = true;
          // Now newSharedForB appears and B pins/tags it, while an owned album mutation bumps B's albums epoch
          ctx.mockImmich.addMockAlbum(newSharedForB);
          const pr = await patchMeta(ctx.restrictedCookie, newSharedForB.id, { pinned: true, tags: ["重试保护"] });
          assert.equal(pr.status, 200);
          // Bump photos:albums cache epoch across all users (including B) via album rename during B's shared fetch
          const bumpRes = await req(ctx.ownerCookie, "PATCH", `/api/family/photos/albums/${extraAlbums[0].id}`, { albumName: "触发重试" });
          assert.equal(bumpRes.status, 200, "epoch bump request must succeed");
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(oldSharedSnap));
        return true;
      }
      ownedReads++;
      return false;
    });
    try {
      const r = await req(ctx.restrictedCookie, "GET", "/api/family/photos/albums?refresh=1");
      assert.equal(r.status, 200);
      assert.ok(ownedReads >= 2 && sharedReads === 1, `expected retry path (ownedReads=${ownedReads}, sharedReads=${sharedReads})`);
      const parsed = JSON.parse(fs.readFileSync(metaFile, "utf8"));
      assert.deepEqual(
        parsed.users[ctx.restrictedUser.id].albums[newSharedForB.id].tags,
        ["重试保护"],
        "newly written shared album meta must survive owned-recheck retry"
      );
    } finally {
      ctx.mockImmich.setAlbumsGetHook(null);
    }
  });

  await test("a corrupt store never breaks the album list and recovers on the next write", async () => {
    fs.writeFileSync(metaFile, "\u0000garbage{");
    const albums = await listAlbums(ctx.ownerCookie);
    assert.equal(albums.get(privateAlbum).pinned, false);
    assert.deepEqual(albums.get(privateAlbum).tags, []);
    assert.ok(fs.readdirSync(path.dirname(metaFile)).some((f) => f.startsWith("album-meta.json.corrupt-")));
    assert.equal((await patchMeta(ctx.ownerCookie, privateAlbum, { pinned: true })).status, 200);
    assert.equal((await listAlbums(ctx.ownerCookie)).get(privateAlbum).pinned, true);
  });

  console.log("ALL album meta tests passed!\n");
} finally {
  await ctx.stop();
}
