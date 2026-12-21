import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { runInNewContext } from 'node:vm';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { signTestJwt, startFixtureServer } from './fixture-server.mjs';
import algorithm from '../family-hub/duplicate-worker.js';
import review from '../family-hub/duplicate-review.js';

// 用实际页面的纯计划逻辑核对确认数、请求快照和版本轮转边界。
{
  const js = await fs.readFile(new URL('../family-hub/public/app.js', import.meta.url), 'utf8');
  const section = (start, end) => js.slice(js.indexOf(start), js.indexOf(end, js.indexOf(start)));
  const choices = { skip: ['u', 'v'], none: [], many: ['a', 'c'] };
  const { reviewBatchPlan, sameReviewSnapshot } = runInNewContext([
    section('function reviewSelection(', 'async function loadPhotoDuplicates('),
    section('function reviewKeepPayload(', 'async function submitReviewGroup('),
    section('function reviewBatchPlan(', 'async function cleanReviewBatch('),
    '({ reviewBatchPlan, sameReviewSnapshot })',
  ].join('\n'), { state: { photoDupKeepMap: choices } });
  const make = (duplicateId, kind, members) => ({ duplicateId, kind, version: 'v1', reviewStamp: 'initial',
    recommendedKeepId: members[0], assets: [...members].map((id, i) => ({ id, fileSize: 10 * (i + 1) })) });
  const groups = [make('skip', 'exact', 'uv'), make('none', 'exact', 'xy'), make('many', 'exact', 'abc'),
    make('default', 'similar', 'efg'), make('legacy', undefined, 'hi')];
  const exact = reviewBatchPlan(groups, 'exact');
  const similar = reviewBatchPlan(groups, 'similar');
  choices.many.length = 0;
  assert.deepEqual([exact.count, exact.bytes, exact.all, exact.items.length], [3, 50, 1, 2]);
  assert.deepEqual(Array.from(exact.items, i => [...i.selection.keepIds]), [[], ['a', 'c']]);
  assert.deepEqual(Array.from(exact.items, i => [...i.trashIds]), [['x', 'y'], ['b']]);
  assert.deepEqual([similar.count, similar.bytes, similar.all, similar.items.length], [2, 50, 0, 1]);
  assert.deepEqual([...similar.items[0].selection.keepIds], ['e']);
  assert.equal(reviewBatchPlan(groups, 'unknown').count, 0);
  const g = groups[3];
  assert(sameReviewSnapshot(g, { ...g, version: 'v2' }));
  for (const diff of [{ reviewStamp: 'changed' }, { reviewStamp: undefined }, { assets: [...g.assets].reverse() },
    { duplicateId: 'other' }, { kind: 'exact' }, { version: '' }]) assert(!sameReviewSnapshot(g, { ...g, ...diff }));
  console.log('[PASS] 批量计划按分类隔离，保留选择、空间与分组快照核验');
}

const { createCanvas } = createRequire(new URL('../family-hub/package.json', import.meta.url))('@napi-rs/canvas');
const { coarse, precise, metrics, statistics, fingerprint, partition, digest } = algorithm;
const bits = n => n.toString(16).padStart(16, '0');
const base = { pHash: bits(0), dHash: bits(0), ratio: 1 };
const limit = { ...base, pHash: bits(15), dHash: bits(15), ratio: 1.02 };
assert(coarse(base, limit) && coarse(limit, base));
for (const change of [{ pHash: bits(31) }, { dHash: bits(31) }, { ratio: 1.02001 }]) {
  assert(!coarse(base, { ...limit, ...change }));
}
const equal = { alMAD: 7.5, block: 13, ncc: 0.960 };
assert(precise(equal, 20, 20));
for (const change of [{ alMAD: 7.5001 }, { block: 13.0001 }, { ncc: 0.95999 }, { ncc: NaN }]) {
  assert(!precise({ ...equal, ...change }, 20, 20));
}
for (const pair of [[10, 20], [20, 19.999]]) {
  assert(precise({ ...equal, ncc: 0.994 }, ...pair));
  assert(!precise({ ...equal, ncc: 0.99399 }, ...pair));
}
assert(!precise(equal, 0, 0));

function frame(pixel) {
  const pixels = Buffer.alloc(128 ** 2);
  for (let i = 0; i < pixels.length; i++) pixels[i] = pixel(i % 128, i >> 7, i);
  return { ...base, pixels, ...statistics(pixels) };
}
const template = (x, y) => ((x >> 4) + (y >> 4)) % 2 ? 180 : 60;
const a = frame(template);
const brighter = frame((x, y) => template(x, y) + 40);
assert.deepEqual(metrics(a, brighter), { alMAD: 0, block: 0, ncc: 1 });
const letter = frame((x, y) => template(x, y) + (x >= 16 && x < 32 && y >= 16 && y < 32 && (x < 19 || y < 19) ? 60 : 0));
const changed = metrics(a, letter);
assert(coarse(a, letter) && changed.ncc >= 0.96 && changed.alMAD < 7.5 && changed.block > 13);
assert(!precise(changed, a.std, letter.std));
const border = frame((x, y) => template(x, y) + (x < 16 && y < 16 ? 60 : 0));
assert(metrics(a, border).block < 1);
const night = shift => frame((x, y, i) => 12 + 10 * ((x + y) % 2) + ((i + shift) % 257 === 0 ? 12 : 0));
const dark = night(0), later = night(1), stars = metrics(dark, later);
assert(coarse(dark, later) && dark.std < 20 && stars.alMAD < 7.5 && stars.block < 13 && stars.ncc > 0.96 && stars.ncc < 0.994);
assert(!precise(stars, dark.std, later.std));

const hour = 3600000;
const item = (i, time, hash) => ({ id: String(i).padStart(3, '0'), time, fp: { ...a, pHash: bits(hash) } });
const connected = partition([item(1, null, 0), item(2, 0, 15), item(3, 20 * hour, 255), item(4, 0, 65535)]);
assert.deepEqual(connected.groups.map(g => g.ids), [['001', '002', '003']]);
const series = Array.from({ length: 26 }, (_, i) => item(i, i * 4 * hour, BigInt(i) * 0x0101010101010101n));
series[25].time++;
const chained = partition(series.reverse()).groups;
assert.deepEqual(chained.map(g => [g.kind, g.batchIndex, g.batchCount, g.ids.length]),
  [['similar', 1, 3, 9], ['similar', 2, 3, 8], ['similar', 3, 3, 8]]);
assert.deepEqual(chained.flatMap(g => g.ids), series.slice(1).reverse().map(a => a.id));
const same = { localDateTime: '2025-03-01T08:00:00.000Z' };
const times = ['00', '08'].map(h => review.captureTime({ ...same, exifInfo: { dateTimeOriginal: `2025-03-01T${h}:00:00Z` } }));
assert.equal(times[0], times[1]);
assert.equal(review.captureTime({ fileCreatedAt: '2025-03-01T00:00:00Z', localOffsetHours: 8 }), times[0]);
for (const suffix of ['Z', '+00:00', '+0000', '-00:00', '-0000']) {
  const fileCreatedAt = `2025-03-01T00:00:00${suffix}`;
  assert.equal(review.captureTime({ fileCreatedAt, localOffsetHours: 8 }), times[0]);
  assert.equal(review.captureTime({ fileCreatedAt, localOffsetHours: 0 }), times[0] - 8 * hour);
  for (const localOffsetHours of [undefined, null, '8', 15, NaN]) {
    assert.equal(review.captureTime({ fileCreatedAt, localOffsetHours }), null);
  }
}
assert.equal(review.captureTime({ fileCreatedAt: '2025-03-01T08:00:00+08:00' }), times[0]);
assert.equal(review.captureTime({ fileCreatedAt: '2025-03-01T08:00:00' }), null);
assert.equal(review.captureTime({ localDateTime: '2025-02-30T00:00:00Z' }), null);
assert.equal(review.captureTime({ exifInfo: { dateTimeOriginal: same.localDateTime } }), null);
assert.equal(partition([item(1, times[0], 0), item(2, times[1], 255)]).groups[0].kind, 'similar');
const ranked = [
  { id: 'e', original: 0, width: 900, height: 900, fileSize: 900 },
  ...['b', 'a', 'c', 'd'].map(id => ({ id, original: 1, width: id === 'd' ? 10 : 50, height: 50, fileSize: id === 'c' ? 10 : 50 })),
];
assert.equal(ranked.sort(review.recommend).map(a => a.id).join(''), 'abcde');
console.log('[PASS] 阈值、亮度对齐、改字、暗夜、连通分量、墙上时间、均衡切批和推荐');

// 确定性的合成纹理；同时覆盖容器中的 WebP、JPEG、PNG 解码。
function texture(seed, format = 'png', mark = false) {
  const context = createCanvas(128, 128).getContext('2d');
  for (let i = 0; i < 256; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    context.fillStyle = seed >>> 31 ? '#333' : '#ccc';
    context.fillRect((i % 16) * 8, (i >> 4) * 8, 8, 8);
  }
  if (mark) {
    context.fillStyle = '#808080';
    context.fillRect(32, 32, 16, 4);
    context.fillRect(32, 32, 4, 16);
  }
  return context.canvas.toBuffer(`image/${format}`);
}
const plain = await fingerprint(texture(7)), marked = await fingerprint(texture(7, 'png', true));
const delta = metrics(plain, marked);
assert(coarse(plain, marked) && delta.ncc > 0.96 && delta.alMAD < 7.5 && delta.block > 13);
assert(!precise(delta, plain.std, marked.std));
assert.equal((await fingerprint(createCanvas(128, 128).toBuffer('image/png'))).std, 0);
for (const type of ['webp', 'jpeg', 'png']) {
  const fp = await fingerprint(texture(1, type), 0);
  assert.equal(fp.pixels.length, 16384);
  assert(fp.std > 20 && fp.ratio === 1 && fp.pHash.length === 16 && fp.dHash.length === 16);
}
// 只修改头部尺寸，不创建超大画布。必须在原生解码器检查数据完整性之前拒绝。
const oversized = texture(1);
oversized.writeUInt32BE(4097, 16);
oversized.writeUInt32BE(4096, 20);
const largeJpeg = Buffer.from('ffd8ffe000040000ffc2000b081000100101011100', 'hex');
const largeWebp = texture(1, 'webp');
const frameAt = largeWebp.indexOf('VP8 ') + 8;
assert(frameAt >= 20);
largeWebp.writeUInt16LE(4097, frameAt + 6);
largeWebp.writeUInt16LE(4096, frameAt + 8);
for (const bytes of [oversized, largeJpeg, largeWebp]) await assert.rejects(fingerprint(bytes), /invalid_size/);
const owner = 'immich-u-1', other = 'immich-u-2';
const images = new Map();
function asset(seed, extra = {}) {
  const id = randomUUID();
  images.set(id, texture(seed));
  return { id, ownerId: owner, type: 'IMAGE', isTrashed: false, deletedAt: null, checksum: digest(images.get(id)),
    ...same, width: 100, height: 100, ...extra };
}
const group = assets => ({ duplicateId: randomUUID(), assets });
const exact = [asset(1, { width: 200, height: 200, isEdited: true }), asset(1, { isOriginal: true }), asset(1)];
const similar = Array.from({ length: 13 }, (_, i) => asset(i + 2, { fileSizeInByte: i + 1 }));
const videos = [asset(1, { type: 'VIDEO' }), asset(1, { type: 'VIDEO' })];
const excluded = [asset(1, { deletedAt: same.localDateTime }), asset(1, { isTrashed: true }), asset(1, { ownerId: other }),
  asset(1, { ownerId: null }), asset(1, { type: 'AUDIO' }), asset(1, { isOffline: true })];
// 让两条通道每轮恰好核验四项，不等待真实超时。
async function withClock(run) {
  const now = performance.now;
  let elapsed = 0;
  performance.now = () => elapsed;
  try { await run(ms => { elapsed += ms; }); }
  finally { performance.now = now; }
}
await withClock(async advance => {
  const pending = Array.from({ length: 6 }, () => group([asset(70), asset(71)].map(a => {
    delete a.isTrashed;
    delete a.deletedAt;
    return a;
  })));
  const calls = [];
  const lookup = async id => {
    calls.push(id);
    advance(4000);
    return { id, ownerId: owner, type: 'IMAGE', isTrashed: false };
  };
  const verify = (list, scope, target) => review.verifyStatuses(structuredClone(list), owner, lookup, target, scope);
  const complete = list => list.filter(g => g.assets.every(review.active)).length;
  for (let round = 1; round <= 3; round++) {
    const page = await verify(round === 2 ? pending.slice().reverse() : pending, 'first');
    assert.equal(complete(page), round * 2);
  }
  assert.equal(new Set(calls).size, 12);
  assert.equal(calls.length, 12);
  await verify(pending, 'first');
  assert.equal(complete(await verify(pending, 'second')), 2);
  assert.deepEqual(calls.slice(-4), calls.slice(0, 4));
  const fresh = await verify(pending, 'first', pending[0].duplicateId);
  assert.equal(complete(fresh), 1);
  assert.deepEqual(calls.slice(-2), calls.slice(0, 2));
  pending[0].assets[0].checksum = 'changed';
  const revised = await verify(pending, 'first');
  assert.equal(complete(revised), 3);
  assert.deepEqual(calls.slice(-4, -2), calls.slice(0, 2));
  const foreign = pending.map(g => ({ ...g, assets: g.assets.map(a => ({ ...a, ownerId: other })) }));
  await review.verifyStatuses(foreign, other, lookup, undefined, 'first');
  assert.equal(complete(foreign), 0);
  assert.deepEqual(calls.slice(-4), calls.slice(0, 4));
});
console.log('[PASS] 六组限时核验三轮全部完成，乱序、账号、绑定、版本隔离和目标重新核验');
const source = group([...exact, ...similar, ...videos, ...excluded, exact[0]]);
const another = group([asset(30), asset(31), asset(32)]);
const raw = [source, another];
let ctx, broken, failure, hold, release, changeAt, failListAt, lists = 0, markerWrites = 0;
const downloads = [], writes = [], unexpected = [];
const statusChecks = new Map();
let pauseWrite, replaceAfterDownload, onList, onThumbnail;
function pauseAt(stage) {
  const arrived = Promise.withResolvers(), resume = Promise.withResolvers();
  pauseWrite = async current => {
    if (current !== stage) return;
    pauseWrite = null;
    arrived.resolve();
    await resume.promise;
  };
  return { arrived: arrived.promise, resume: resume.resolve };
}
const mock = http.createServer(async (req, res) => {
  const restricted = ctx && req.headers['x-api-key'] === ctx.mockImmich.restrictedKey;
  const send = (body, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (req.url === '/api/duplicates' && req.method === 'GET') {
    lists++;
    onList?.(lists);
    if (lists === changeAt) exact[0].isTrashed = true;
    if (lists === failListAt) return send({}, 503);
    if (hold) { hold = false; await new Promise(r => { release = r; }); }
    return send(restricted ? [groupForOther()] : raw);
  }
  const match = /^\/api\/assets\/([^/]+)\/thumbnail\?size=thumbnail$/.exec(req.url);
  if (match && req.method === 'GET') {
    const id = match[1];
    downloads.push({ id, restricted });
    onThumbnail?.(id);
    res.writeHead(200, { 'Content-Type': 'image/png' });
    const bytes = id === broken ? Buffer.from('bad') : images.get(id);
    if (id === replaceAfterDownload) {
      replaceAfterDownload = null;
      images.set(id, texture(74));
    }
    return res.end(bytes);
  }
  const detail = /^\/api\/assets\/([^/]+)$/.exec(req.url);
  if (detail && statusChecks.has(detail[1]) && req.method === 'GET') return send(statusChecks.get(detail[1])());
  // 删除前读取指纹（删除防回传）：只回答当前列表中的本人资产，其余仍计入 unexpected。
  const known = detail && req.method === 'GET' && raw.flatMap(g => g.assets).find(a => a.id === detail[1]);
  if (known) return send({ id: known.id, ownerId: known.ownerId, isTrashed: Boolean(known.isTrashed), checksum: sha1(known.id, 'base64') });
  if (req.url === '/api/assets' && req.method === 'DELETE') {
    const data = [];
    for await (const chunk of req) data.push(chunk);
    const body = JSON.parse(Buffer.concat(data));
    writes.push({ body, restricted });
    await pauseWrite?.('trash');
    if (failure === 'partial') return send(body.ids.map((id, i) => ({ id, success: !i })), 207);
    if (failure) return send({}, 500);
    res.writeHead(204); return res.end();
  }
  if (req.url.startsWith('/api/duplicates/') && req.method === 'DELETE') {
    markerWrites++;
    await pauseWrite?.('marker');
    return send({}, failure ? 500 : 204);
  }
  unexpected.push(req.method);
  return send({}, 404);
});
function sha1(value, encoding) {
  return createHash('sha1').update(value).digest(encoding);
}
function clearTombstones() {
  const db = new DatabaseSync(ctx.hubDbPath);
  try { db.prepare('DELETE FROM deleted_checksums').run(); } finally { db.close(); }
}
function tombstonesFor(userId) {
  const db = new DatabaseSync(ctx.hubDbPath);
  try {
    return db.prepare('SELECT checksum_sha1, asset_id FROM deleted_checksums WHERE user_id = ?').all(userId);
  } finally { db.close(); }
}
function groupForOther() {
  return { duplicateId: source.duplicateId, assets: exact.map(a => ({ ...a, ownerId: other })) };
}
await new Promise(r => mock.listen(0, 'localhost', r));
try {
  ctx = await startFixtureServer({ env: { IMMICH_INTERNAL_URL: `http://localhost:${mock.address().port}` } });
  let url = ctx.baseUrl + '/api/family/photos/duplicates';
  async function api(id, body, cookie = ctx.ownerCookie, legacy = false) {
    const response = await fetch(id ? `${url}/${id}/resolve` : url, {
      method: id ? 'POST' : 'GET', headers: { Cookie: cookie, 'Content-Type': 'application/json', ...(legacy ? {} : { 'X-Photo-Review': 'v2' }) },
      body: id ? JSON.stringify(body) : undefined,
    });
    const data = await response.json();
    assert.match(response.headers.get('cache-control'), /no-store/);
    return { status: response.status, ...data };
  }
  const payload = (g, keepIds) => ({ kind: g.kind, version: g.version, action: 'cleanup', keepIds });
  const cleanup = (g, ids) => api(g.duplicateId, payload(g, ids));
  const ignore = g => api(g.duplicateId, { kind: g.kind, version: g.version, action: 'ignore' });
  const ids = g => g.assets.map(a => a.id);
  const find = (data, member) => data.groups.find(g => ids(g).includes(member.id));
  assert.equal((await api(null, null, '')).status, 401);
  assert.equal((await api(null, null, ctx.familyCookie)).ready, false);
  const [first, concurrent] = await Promise.all([api(), api()]);
  assert.equal(first.status, 200);
  assert.deepEqual(first, concurrent);
  assert.equal(lists, 1);
  assert.equal(first.partial, false);
  assert.equal(first.totalGroups, 5);
  assert.equal(downloads.length, 21);
  assert(!excluded.some(a => downloads.some(d => d.id === a.id)));
  assert.equal(new Set(first.groups.flatMap(ids)).size, 21);
  const ex = find(first, exact[0]);
  assert.equal(ex.kind, 'exact');
  assert.match(ex.reviewStamp, /^[a-f0-9]{64}$/);
  assert.notEqual(ex.reviewStamp, ex.version);
  assert.equal(ex.recommendedKeepId, exact[1].id);
  assert.deepEqual(ids(find(first, videos[0])).sort(), videos.map(a => a.id).sort());
  const batches = first.groups.filter(g => g.batchCount === 2);
  assert.deepEqual(batches.map(g => [g.kind, g.assets.length]), [['similar', 7], ['similar', 6]]);
  assert(!JSON.stringify(first).match(/ownerId|checksum|originalFileName|pixels|api_key|downloadUrl/));
  source.assets.reverse();
  assert.deepEqual(await api(), first);
  assert.equal(downloads.length, 21);
  const cache = path.join(path.dirname(ctx.hubDbPath), 'duplicate-features');
  const dir = path.join(cache, (await fs.readdir(cache))[0]);
  const file = path.join(dir, digest(exact[0].id) + '.json');
  const record = JSON.parse(await fs.readFile(file));
  assert.equal(Buffer.from(record.pixels, 'base64').length, 16384);
  assert(record.std > 0 && record.ratio === 1 && record.pHash.length === 16 && record.dHash.length === 16);
  await fs.writeFile(file, JSON.stringify({ ...record, pHash: bits(0) }));
  assert.deepEqual(await api(), first);
  assert.equal(downloads.length, 22);
  await fs.writeFile(file, '{');
  broken = exact[0].id;
  const bad = await api();
  assert(bad.partial && bad.failedGroups === 1 && !find(bad, exact[0]) && !find(bad, similar[0]));
  assert.equal((await cleanup(ex, [])).status, 502);
  broken = null;
  const good = images.get(exact[0].id);
  images.set(exact[0].id, oversized);
  const deferred = await api();
  assert(deferred.partial && deferred.failedGroups === 1);
  assert.deepEqual(deferred.groups, first.groups.filter(g => g.assets.some(a => [videos[0], another.assets[0]].some(x => x.id === a.id))));
  assert.equal((await cleanup(ex, [])).status, 502);
  images.set(exact[0].id, good);
  assert.deepEqual(await api(), first);
  // 超过两两比较预算，但远小于原内存上限；不得取图或对残组分类。
  assert.equal(algorithm.withinPairBudget(1414), true);
  assert.equal(algorithm.withinPairBudget(1415), false);
  const big = group(Array.from({ length: 1415 }, () => ({ ...exact[0], id: randomUUID() })));
  const cachedCount = downloads.length;
  raw.unshift(big);
  const mixed = await api();
  assert.equal(mixed.status, 200);
  assert(mixed.partial && mixed.failedGroups === 1 && mixed.message);
  assert.deepEqual(mixed.groups, first.groups);
  assert.equal(downloads.length, cachedCount);
  const normal = find(mixed, another.assets[0]);
  assert.equal((await cleanup(normal, ids(normal))).status, 200);
  assert.equal(writes.length, 0);
  raw.shift();
  console.log('[PASS] 超预算大组整组暂缓、不取图，正常组完整返回且可独立提交');
  const before = downloads.length;
  const isolated = await api(null, null, ctx.restrictedCookie);
  assert.equal(isolated.totalGroups, 1);
  assert.equal(downloads.length, before + 3);
  assert(downloads.slice(-3).every(x => x.restricted));
  assert.equal((await fs.readdir(cache)).length, 2);
  assert.equal((await api(ex.duplicateId, payload(ex, []), ctx.restrictedCookie)).status, 409);
  assert.equal((await api(ex.duplicateId, payload(ex, []), ctx.familyCookie)).status, 412);
  console.log('[PASS] HTTP 会话隔离、类型、删除过滤、缓存去重、损坏重算、失败暂缓');

  for (const g of [ex, batches[0]]) {
    for (const keep of [undefined, null, '', 0, {}, [null], [[ids(g)[0]]], [randomUUID()], [ids(g)[0], ids(g)[0]], [excluded[0].id]]) {
      assert.equal((await cleanup(g, keep)).status, 400);
    }
    for (const change of [{ action: 'trash_all' }, { force: true }, { trashIds: [] }, { version: undefined }]) {
      assert.equal((await api(g.duplicateId, { ...payload(g, []), ...change })).status, 400);
    }
    assert.equal((await cleanup(g, ids(g))).trashedCount, 0);
  }
  const compact = (g, keepBits, extra = {}) => api(g.duplicateId, { kind: g.kind, action: 'cleanup', version: g.version, keepBits, ...extra });
  for (const badBits of [null, 0, [], {}, '', '0', 'gg', 'FF', '07\n', '0700', '08', '80']) {
    assert.equal((await compact(ex, badBits)).status, 400);
  }
  assert.equal((await compact(ex, '07', { keepIds: [] })).status, 400);
  assert.equal((await compact(ex, '07', { action: 'ignore' })).status, 400);
  assert.equal((await compact(ex, '07', { version: batches[0].version })).status, 409);
  assert.equal((await compact(batches[0], '01')).status, 400);
  assert.equal((await compact(ex, '07')).trashedCount, 0);
  assert.equal((await cleanup(batches[0], [ids(batches[1])[0]])).status, 400);
  assert.equal((await cleanup(ex, [ids(batches[0])[0]])).status, 400);
  assert.equal((await api(ex.duplicateId, payload(batches[0], []))).status, 409);
  assert.equal((await cleanup({ ...ex, version: '0'.repeat(64) }, [])).status, 409);
  assert.equal((await cleanup({ ...ex, version: ex.reviewStamp }, [])).status, 409);
  const original = similar[0].checksum;
  similar[0].checksum = 'revision';
  const count = downloads.length;
  assert.equal((await cleanup(batches[0], [])).status, 409);
  assert.equal(downloads.length, count + 1);
  similar[0].checksum = original;
  similar[0].ownerId = other;
  assert.equal((await ignore(batches[0])).status, 409);
  similar[0].ownerId = owner;
  exact[1].deletedAt = same.localDateTime;
  assert.equal((await cleanup(ex, [])).status, 409);
  exact[1].deletedAt = null;
  changeAt = lists + 2;
  assert.equal((await cleanup(ex, [])).status, 409);
  exact[0].isTrashed = false;
  assert.equal(writes.length, 0);
  assert.equal(markerWrites, 0);
  for (const member of [exact[0], similar[0]]) {
    for (const n of [0, 1, 2]) {
      const g = find(await api(), member);
      const keep = ids(g).slice(0, n);
      const receipt = await cleanup(g, keep);
      assert.equal(receipt.status, 200);
      assert.deepEqual(receipt.trashedIds, ids(g).slice(n));
      assert.deepEqual(writes.at(-1), { body: { ids: receipt.trashedIds, force: false }, restricted: false });
      assert.equal((await cleanup(g, keep)).status, 409);
    }
  }
  assert.equal(writes.length, 6);
  // 每次确认回收的成员都按本人隔离写入删除指纹（Immich base64 统一为小写 hex）。
  const stones = new Map(tombstonesFor(ctx.owner.id).map(r => [r.asset_id, r.checksum_sha1]));
  for (const write of writes.slice(-6)) {
    for (const id of write.body.ids) assert.equal(stones.get(id.toLowerCase()), sha1(id, 'hex'));
  }
  assert.equal(tombstonesFor(ctx.familyUser.id).length, 0);
  const target = find(await api(), exact[0]);
  hold = true;
  const inFlight = cleanup(target, []);
  for (let i = 0; i < 100 && !release; i++) await new Promise(r => setTimeout(r, 10));
  assert(release);
  assert.equal((await cleanup(target, [])).status, 409);
  release();
  assert.equal((await inFlight).status, 200);
  assert.equal(writes.length, 7);
  clearTombstones();
  failure = 'partial';
  const partial = await cleanup(find(await api(), exact[0]), []);
  assert.equal(partial.status, 502);
  assert(partial.partial && partial.trashedCount === 1 && partial.message);
  // P1-05: only the member the per-item receipt confirmed is blacklisted; unconfirmed members never are.
  const partialIds = writes.at(-1).body.ids;
  assert.ok(partialIds.length > 1);
  assert.deepEqual(tombstonesFor(ctx.owner.id).map(r => r.asset_id), [partialIds[0].toLowerCase()]);
  assert.deepEqual(partial.tombstones, { recorded: 1, missing: 0, failed: 0 });
  failure = 'error';
  clearTombstones();
  const errored = await cleanup(find(await api(), similar[0]), []);
  assert.equal(errored.status, 502);
  assert.equal(tombstonesFor(ctx.owner.id).length, 0, 'An unconfirmed (failed) cleanup must not blacklist any member');
  assert.deepEqual(errored.tombstones, { recorded: 0, missing: 0, failed: 0 });
  failure = null;
  console.log('[PASS] 两类保留 0/1/多张/全部，伪造、缺参、过期、跨组跨批、重入和部分失败');

  const current = await api();
  const exactGroup = find(current, exact[0]), similarGroup = find(current, similar[0]);
  for (const g of [exactGroup, similarGroup]) {
    assert.equal((await ignore(g)).status, 200);
    assert.equal((await cleanup(g, [])).status, 409);
  }
  const after = await api();
  assert.equal(after.totalGroups, 3);
  assert(!find(after, exact[0]) && !find(after, similar[0]));
  assert.equal((await api(null, null, ctx.restrictedCookie)).totalGroups, 1);
  assert.equal(markerWrites, 0);
  assert.equal(writes.length, 9);
  assert((await fs.readdir(dir)).filter(name => name.startsWith('ignore-')).length === 2);
  const legacy = body => api(another.duplicateId, body, ctx.ownerCookie, true);
  const all = another.assets.map(a => a.id);
  const empty = { action: 'keep_selected', keepIds: [] };
  assert.equal((await legacy(empty)).status, 409);
  const mark = { action: 'keep_all' };
  assert.equal((await legacy(mark)).status, 409);
  assert.equal((await api(randomUUID(), mark, ctx.ownerCookie, true)).status, 200);
  assert.equal(markerWrites, 0);
  const shown = await api(null, null, ctx.ownerCookie, true);
  assert.deepEqual(ids(find(shown, another.assets[0])).sort(), [...all].sort());
  const independent = `access_token=${signTestJwt({ id: ctx.owner.id })}`;
  assert.notEqual(independent, ctx.ownerCookie);
  assert.equal((await api(another.duplicateId, empty, independent, true)).status, 409);
  another.assets.push(asset(33));
  for (const body of [empty, { action: 'keep_selected', keepIds: all.slice(0, 1) },
    { action: 'trash_all' }, { action: 'trash_all', trashIds: all }, { action: 'keep_all' }]) {
    assert.equal((await legacy(body)).status, 409);
  }
  another.assets.pop();
  const saved = another.assets[1];
  another.assets[1] = asset(34);
  assert.equal((await legacy(empty)).status, 409);
  another.assets[1] = saved;
  changeAt = lists + 2;
  const reviewSource = body => api(source.duplicateId, body, ctx.ownerCookie, true);
  assert.equal((await reviewSource(empty)).status, 409);
  exact[0].isTrashed = false;
  const changing = group([asset(35), asset(36)]);
  raw.push(changing);
  const listLegacy = (cookie = ctx.ownerCookie) => api(null, null, cookie, true);
  const submit = body => api(changing.duplicateId, body, ctx.ownerCookie, true);
  const pageOne = find(await listLegacy(), changing.assets[0]);
  assert.equal(ids(pageOne).length, 2);
  const added = asset(37);
  changing.assets.push(added);
  const pageTwo = find(await listLegacy(), added);
  assert.equal(ids(pageTwo).length, 3);
  assert.notEqual(pageOne.version, pageTwo.version);
  for (const body of [empty, { action: 'trash_all' }, mark, { ...empty, version: pageOne.version },
    { ...mark, version: pageOne.version }, { ...empty, version: null }]) {
    assert.equal((await submit(body)).status, 409);
  }
  assert.equal((await legacy({ ...empty, version: pageTwo.version })).status, 409);
  assert.equal((await submit({ ...empty, version: pageTwo.version, keepIds: ids(pageTwo) })).trashedCount, 0);
  changing.assets.pop();
  await listLegacy();
  assert.equal((await submit(empty)).status, 409);
  raw.pop();
  assert.equal((await submit(mark)).status, 200);
  assert.equal(writes.length, 9);
  assert.equal(markerWrites, 0);
  console.log('[PASS] 旧版按会话核对展示快照，扩容、替换与写前变化均零写入');
  assert.equal((await legacy({ action: 'keep_selected', keepIds: all, trashIds: [] })).trashedCount, 0);
  assert.equal(markerWrites, 0);
  for (const keepIds of [[], all.slice(0, 2)]) {
    assert.equal((await legacy({ action: 'keep_selected', keepIds })).status, 200);
    assert.deepEqual(writes.at(-1).body, { ids: all.slice(keepIds.length), force: false });
  }
  assert.equal((await legacy({ action: 'keep_selected', keepIds: [], trashIds: all })).trashedCount, 3);
  // P1-05 (legacy): a partial per-item receipt blacklists only the confirmed member.
  clearTombstones();
  failure = 'partial';
  const legacyPartial = await legacy({ action: 'keep_selected', keepIds: [], trashIds: all });
  failure = null;
  assert.equal(legacyPartial.status, 502);
  assert.deepEqual(tombstonesFor(ctx.owner.id).map(r => r.asset_id), [writes.at(-1).body.ids[0].toLowerCase()]);
  assert.deepEqual(legacyPartial.tombstones, { recorded: 1, missing: 0, failed: 0 });
  failure = 'error';
  assert.equal((await legacy({ action: 'keep_all' })).status, 502);
  failure = null;
  const markersBefore = markerWrites, writesBefore = writes.length;
  raw.push(changing);
  changing.assets.push(added);
  const isolatedGroup = group(exact);
  raw.splice(0, 1, isolatedGroup);
  await listLegacy();
  changeAt = lists + 2;
  assert.equal((await api(isolatedGroup.duplicateId, mark, ctx.ownerCookie, true)).status, 409);
  exact[0].isTrashed = false;
  // 其余登录只读列表，逐出原有有效快照；重读不能清除无版本提交的歧义。
  for (let i = 0; i < 32; i++) {
    const cookie = `access_token=${signTestJwt({ id: ctx.owner.id, email: `fixture-${i}@example.com` })}`;
    assert.equal((await listLegacy(cookie)).status, 200);
  }
  assert.equal((await legacy(mark)).status, 409);
  assert.equal((await submit({ ...mark, version: pageTwo.version })).status, 409);
  await listLegacy();
  assert.equal((await submit(empty)).status, 409);
  assert.equal((await submit(mark)).status, 409);
  assert.equal(markerWrites, markersBefore);
  assert.equal(writes.length, writesBefore);
  assert.equal((await submit({ ...mark, version: pageTwo.version })).status, 200);
  assert.equal(markerWrites, markersBefore + 1);
  assert.equal((await legacy(empty)).status, 200);
  assert.deepEqual(writes.at(-1).body, { ids: all, force: false });
  const hidden = asset(38, { isTrashed: null });
  const guarded = group([asset(39), asset(40), hidden]);
  raw.push(guarded);
  const guardedSubmit = () => api(guarded.duplicateId, empty, ctx.ownerCookie, true);
  const displayed = find(await listLegacy(), guarded.assets[0]);
  assert.equal(ids(displayed).length, 2);
  const beforeGuard = writes.length, beforeMarker = markerWrites;
  delete hidden.isTrashed;
  assert.equal((await guardedSubmit()).status, 409);
  assert.equal(writes.length, beforeGuard);
  hidden.isTrashed = null;
  failListAt = lists + 3;
  const markerFailure = await legacy(empty);
  assert.equal(markerFailure.status, 502);
  assert(markerFailure.partial && markerFailure.trashedCount === all.length);
  assert.deepEqual(markerFailure.trashedIds, all);
  assert.equal(writes.length, beforeGuard + 1);
  assert.equal(markerWrites, beforeMarker);
  assert(!writes.some(write => write.body.ids.includes(added.id) || write.body.ids.includes(hidden.id)));
  raw.splice(0, raw.length, source, another);
  console.log('[PASS] 同会话双页版本歧义、组消失、缺失和淘汰快照、忽略写前变化及未变组零保留');
  const unversioned = another.assets[0];
  delete unversioned.checksum;
  const withoutStamp = find(await api(), unversioned);
  images.set(unversioned.id, texture(88));
  assert.equal((await cleanup(withoutStamp, [])).status, 409);
  raw.splice(0, raw.length, big, another);
  const smallOnly = await api();
  assert(smallOnly.partial && smallOnly.failedGroups === 1 && smallOnly.groups.length === 1);
  assert.equal((await cleanup(smallOnly.groups[0], [])).status, 200);
  assert.deepEqual(writes.at(-1).body, { ids: ids(smallOnly.groups[0]), force: false });
  assert.deepEqual(unexpected, []);
  console.log('[PASS] 独立持久化忽略、旧接口空保留/多保留及忽略错误');

  const pair = group([asset(51), asset(51)]);
  raw.splice(0, raw.length, pair);
  const postOld = body => api(pair.duplicateId, body, ctx.ownerCookie, true);
  for (const [firstOld, secondOld, stage] of [[true, true, 'trash'], [true, false, 'trash'],
    [false, true, 'trash'], [true, true, 'marker'], [true, false, 'marker']]) {
    const old = find(await listLegacy(), pair.assets[0]);
    const modern = find(await api(), pair.assets[0]);
    const send = (useOld, i) => {
      const keep = [pair.assets[i].id];
      return useOld ? postOld({ ...empty, version: old.version, keepIds: keep }) : cleanup(modern, keep);
    };
    const before = writes.length, markers = markerWrites;
    const gate = pauseAt(stage);
    const winner = send(firstOld, 0);
    try {
      await Promise.race([gate.arrived, winner.then(() => assert.fail('未进入预期写入阶段'))]);
      assert.equal((await send(secondOld, 1)).status, 409);
    } finally { gate.resume(); }
    assert.equal((await winner).status, 200);
    assert.equal(writes.length, before + 1);
    assert.deepEqual(writes.at(-1).body, { ids: [pair.assets[1].id], force: false });
    assert.equal(markerWrites, markers + Number(firstOld));
  }
  console.log('[PASS] 旧旧、新旧双向并发相反选择，回收及标记阶段始终仅一次回收');

  const uncertain = asset(51);
  delete uncertain.deletedAt;
  delete uncertain.isTrashed;
  assert(!review.active(uncertain));
  assert(review.active({ ...uncertain, isTrashed: false }));
  assert(review.active({ ...uncertain, deletedAt: null }));
  const checked = { ...uncertain, isTrashed: false };
  pair.assets.push(uncertain);
  const safeWrites = writes.length, safeMarkers = markerWrites;
  for (const meta of [uncertain, { ...checked, id: randomUUID() }, { ...checked, ownerId: other }, { ...checked, type: 'VIDEO' }]) {
    statusChecks.set(uncertain.id, () => meta);
    for (const page of [await listLegacy(), await api()]) {
      assert(page.partial && page.message && page.failedGroups === 1 && !page.groups.length);
    }
  }
  assert(!downloads.some(d => d.id === uncertain.id));
  statusChecks.set(uncertain.id, () => checked);
  const oldVerified = find(await listLegacy(), uncertain);
  const modernVerified = find(await api(), uncertain);
  for (const useOld of [true, false]) {
    let attempts = 0;
    statusChecks.set(uncertain.id, () => ++attempts === 1 ? checked : uncertain);
    const rejected = useOld ? await postOld({ ...empty, version: oldVerified.version }) : await cleanup(modernVerified, []);
    assert.equal(rejected.status, 409);
    assert.equal(attempts, 2);
  }
  assert.equal(writes.length, safeWrites);
  assert.equal(markerWrites, safeMarkers);
  assert.deepEqual(unexpected, []);
  console.log('[PASS] 状态双缺失时两代接口复查身份、类型和删除状态，写前失证零写入');

  // 两次启动独立服务进程，沿用同一套本地合成数据和登录，原夹具只提供隔离目录。
  const home = url;
  async function withBoot(run) {
    const probe = http.createServer();
    await new Promise(r => probe.listen(0, 'localhost', r));
    const port = String(probe.address().port);
    await new Promise(r => probe.close(r));
    const app = `http://localhost:${port}`;
    const cwd = fileURLToPath(new URL('../family-hub/', import.meta.url));
    const child = spawn(process.execPath, ['server.js'], { cwd, stdio: 'ignore', env: {
      ...process.env, VISION_PROVIDER: 'off', PORT: port, APP_URL: app, ENABLE_IMMICH: 'true', HUB_DB_PATH: ctx.hubDbPath,
      PINGVIN_DB_PATH: ctx.pingvinDbPath, PINGVIN_UPLOADS_DIR: ctx.uploadsDir, PINGVIN_INTERNAL_URL: ctx.mockPingvin.url,
      ARTIFACTS_DIR: path.join(path.dirname(ctx.hubDbPath), 'artifacts'), IMMICH_INTERNAL_URL: `http://localhost:${mock.address().port}`,
    } });
    const stopped = once(child, 'close');
    try {
      const until = Date.now() + 15000;
      while (!(await fetch(`${app}/api/family/health`).catch(() => null))?.ok) {
        assert(child.exitCode === null && Date.now() < until, '本地重启失败');
        await new Promise(r => setTimeout(r, 100));
      }
      url = app + '/api/family/photos/duplicates';
      await run();
    } finally {
      url = home;
      child.kill();
      await stopped;
    }
  }
  const stable = group([asset(61), asset(62)]), expanded = group([asset(63), asset(64)]);
  raw.splice(0, raw.length, stable, expanded);
  let oldTab;
  await withBoot(async () => { oldTab = await listLegacy(); assert.equal(oldTab.totalGroups, 2); });
  const extra = asset(65);
  expanded.assets.push(extra);
  await withBoot(async () => {
    const refreshed = await listLegacy();
    const current = find(refreshed, extra), previous = find(oldTab, expanded.assets[0]);
    assert.equal(find(oldTab, stable.assets[0]).version, find(refreshed, stable.assets[0]).version);
    assert.notEqual(previous.version, current.version);
    const send = body => api(expanded.duplicateId, body, ctx.ownerCookie, true);
    for (const body of [empty, mark, { action: 'trash_all' }, { ...empty, version: previous.version }]) {
      assert.equal((await send(body)).status, 409);
    }
    assert.equal(writes.length, safeWrites);
    assert.equal(markerWrites, safeMarkers);
    assert.equal((await api(stable.duplicateId, empty, ctx.ownerCookie, true)).trashedCount, 2);
    assert.equal((await send({ ...empty, version: current.version })).trashedCount, 3);
  });
  await withBoot(async () => {
    expanded.assets.pop();
    await listLegacy();
    assert.equal((await api(expanded.duplicateId, empty, ctx.ownerCookie, true)).status, 409);
    assert.equal(writes.length, safeWrites + 2);
  });
  console.log('[PASS] 同一登录跨进程重启双页扩容和回退均阻断，未变组及显式当前版本可零保留');

  const fallback = group([asset(72, { checksum: undefined }), asset(73)]);
  const sample = fallback.assets[0];
  raw.splice(0, raw.length, fallback, stable);
  const sendFallback = body => api(fallback.duplicateId, body, ctx.ownerCookie, true);
  const beforeFallback = writes.length, markersAtFallback = markerWrites;
  const originalView = find(await listLegacy(), sample);
  assert(originalView.version && !JSON.stringify(originalView).includes(digest(images.get(sample.id))));
  for (const [key, value] of [['thumbhash', 'different'], ['width', 300], ['fileSizeInByte', 456]]) {
    const saved = sample[key];
    sample[key] = value;
    assert.equal((await sendFallback(empty)).status, 409);
    sample[key] = saved;
  }
  // 第一次核验返回旧图，真正写入前再次获取时字节已变化。
  const checksBefore = downloads.length;
  replaceAfterDownload = sample.id;
  assert.equal((await sendFallback(empty)).status, 409);
  assert.deepEqual(downloads.slice(checksBefore).map(d => d.id), [sample.id, sample.id]);
  for (const body of [empty, mark, { ...empty, version: originalView.version }, { action: 'trash_all' }]) {
    assert.equal((await sendFallback(body)).status, 409);
  }
  const refresh = find(await listLegacy(), sample);
  assert.notEqual(refresh.version, originalView.version);
  assert.equal((await sendFallback(empty)).status, 409);
  broken = sample.id;
  assert.equal((await sendFallback({ ...empty, version: refresh.version })).status, 409);
  const incomplete = await listLegacy();
  assert(incomplete.partial && incomplete.failedGroups === 1 && !find(incomplete, sample) && find(incomplete, stable.assets[0]));
  broken = null;
  const currentView = find(await listLegacy(), sample);
  for (const action of [empty, mark]) {
    const peer = fallback.assets[1], saved = peer.checksum;
    let count = 0;
    onThumbnail = id => { if (id === sample.id && ++count === 2) peer.checksum = 'changed'; };
    const blocked = await sendFallback({ ...action, version: currentView.version });
    onThumbnail = null;
    peer.checksum = saved;
    assert.equal(count, 2);
    assert.equal(blocked.status, 409);
  }
  assert.equal(writes.length, beforeFallback);
  assert.equal(markerWrites, markersAtFallback);
  console.log('[PASS] 旧版无内容版本时核对缩略图字节与元数据，变化或缺图零写入');

  // 写前扫描已成功，最后读取候选时元数据不变，但缩略图被替换或取图失败。
  const noRevision = seed => asset(seed, { checksum: undefined });
  const uncertainPair = [noRevision(80), asset(80)];
  const uncertainSeries = Array.from({ length: 13 }, (_, i) => noRevision(81 + i));
  const combined = group([...uncertainPair, ...uncertainSeries]);
  raw.splice(0, raw.length, combined);
  const shownModern = await api();
  const exactView = find(shownModern, uncertainPair[0]);
  const seriesViews = shownModern.groups.filter(g => g.kind === 'similar');
  assert.equal(exactView.kind, 'exact');
  assert.equal(seriesViews.length, 2);
  const otherBatchId = ids(seriesViews[1])[0];
  for (const [view, id] of [[exactView, uncertainPair[0].id], [seriesViews[0], ids(seriesViews[0])[0]], [seriesViews[0], otherBatchId]]) {
    const saved = images.get(id);
    assert(!JSON.stringify(shownModern).includes(digest(saved)));
    for (const mode of ['changed', 'failed', 'ignore']) {
      const finalList = lists + 2, start = downloads.length;
      onList = n => {
        if (n !== finalList) return;
        if (mode === 'failed') broken = id;
        else images.set(id, texture(101));
      };
      const response = await (mode === 'ignore' ? ignore(view) : cleanup(view, []));
      onList = null;
      broken = null;
      images.set(id, saved);
      assert.equal(lists, finalList);
      assert.equal(response.status, mode === 'failed' ? 502 : 409);
      assert.equal(downloads.slice(start).filter(d => d.id === id).length, 2);
      assert.equal(writes.length, beforeFallback);
      assert.equal(markerWrites, markersAtFallback);
    }
  }
  assert.deepEqual(await api(), shownModern);
  console.log('[PASS] 两类写前末次候选读取后核对整源缩略图，当前组、跨批变化或缺图均零写入');

  // 末次取图本身成功，但另一成员被移出、换主、改版，或后续来源读取失败。
  for (const view of [exactView, seriesViews[0]]) {
    for (const mode of ['remove', 'version', 'owner', 'time', 'unavailable']) {
      const peer = mode === 'time' ? uncertainSeries.at(-1) : uncertainPair[1];
      const saved = { ...peer }, start = lists;
      let changed = false;
      onThumbnail = id => {
        if (changed || lists !== start + 2 || id !== uncertainPair[0].id) return;
        changed = true;
        if (mode === 'remove') combined.assets = combined.assets.filter(a => a !== peer);
        if (mode === 'version') peer.checksum = 'revised';
        if (mode === 'owner') peer.ownerId = other;
        if (mode === 'time') peer.localDateTime = '2025-03-02T12:00:00';
        if (mode === 'unavailable') failListAt = lists + 1;
      };
      const result = await (mode === 'owner' || mode === 'time' ? ignore(view) : cleanup(view, []));
      onThumbnail = null;
      if (mode === 'remove') combined.assets.push(peer);
      Object.assign(peer, saved);
      assert(changed);
      assert.equal(lists, start + 3);
      assert.equal(result.status, mode === 'unavailable' ? 502 : 409);
      assert.equal(writes.length, beforeFallback);
      assert.equal(markerWrites, markersAtFallback);
    }
  }
  assert.deepEqual(await api(), shownModern);
  console.log('[PASS] 末轮取图期间另一成员移组、改版、换主、分批变化或来源失证，两类零写入且无忽略落盘');

  await withClock(async advance => {
    const failed = Array.from({ length: 18 }, () => group([noRevision(104), noRevision(105)]));
    const healthy = group([asset(106), asset(106), asset(106)]);
    const queue = [...failed, healthy];
    const attempted = new Set();
    const request = async route => {
      const id = route.split('/')[3];
      if (healthy.assets.some(a => a.id === id)) return new Response(images.get(id));
      const bad = failed.find(g => g.assets.some(a => a.id === id));
      if (!attempted.has(bad)) { attempted.add(bad); advance(12000); }
      throw Error('timeout');
    };
    const refresh = binding => {
      attempted.clear();
      return review.compute(dir, review.candidates(queue, owner), request, false, binding);
    };
    assert.equal((await refresh('one')).results.length, 0);
    const firstRound = [...attempted];
    assert(firstRound.length > 1 && firstRound.length < failed.length);
    queue.reverse();
    assert.equal((await refresh('two')).results.length, 0);
    assert.deepEqual([...attempted], firstRound);
    const original = healthy.assets[0].checksum;
    healthy.assets[0].checksum = 'revised';
    assert.equal((await refresh('one')).results.length, 0);
    healthy.assets[0].checksum = original;
    const next = await refresh('one');
    assert.equal(new Set([...firstRound, ...attempted]).size, failed.length);
    assert.equal(next.failedGroups, failed.length);
    assert.deepEqual(next.results.map(g => g.ids), [ids(healthy).sort()]);
  });
  console.log('[PASS] 18 组模拟慢失败后健康组第二轮可见，乱序不重置，账号与候选版本隔离');

  const large = group(Array.from({ length: 1415 }, (_, i) => {
    const id = randomUUID();
    images.set(id, good);
    return { ...exact[0], id, checksum: digest(good) };
  }));
  raw.splice(0, raw.length, large);
  const startCount = downloads.length;
  async function advance() {
    const page = await api();
    assert.equal(page.status, 200);
    if (page.partial) assert(page.pendingGroups === 1 && page.message && !page.groups.length);
    return page;
  }
  assert((await advance()).partial);
  assert.equal(downloads.length, startCount);
  assert((await advance()).partial);
  assert(downloads.length > startCount);
  let complete;
  for (let step = 0; step < 16; step++) {
    complete = await advance();
    if (!complete.partial) break;
  }
  assert.equal(complete.partial, false);
  assert.equal(complete.groups.length, 1);
  const full = complete.groups[0];
  assert.equal(full.kind, 'exact');
  assert.deepEqual(ids(full), ids(large).sort());
  assert.equal(downloads.length - startCount, 1415);
  assert.equal((await cleanup(full, ids(full))).trashedCount, 0);
  large.assets[0].checksum = 'new-revision';
  assert.equal((await cleanup(full, [])).status, 502);
  assert.equal(writes.length, safeWrites + 2);
  assert.deepEqual(unexpected, []);
  console.log('[PASS] 1415 张跨块续算、连通分量完整、仅取一次缩略图、版本变化旧请求零写入');

  raw.splice(0, raw.length, fallback);
  assert.equal((await sendFallback({ ...empty, version: currentView.version })).trashedCount, 2);
  assert.deepEqual(writes.at(-1).body, { ids: ids(fallback), force: false });
  console.log('[PASS] 旧版无内容版本的当前展示组可零保留回收');

  await withClock(async advance => {
    const unstamped = group(large.assets.map(a => ({ ...a, checksum: undefined })));
    const [bucket] = review.candidates([unstamped], owner);
    const seen = [];
    let change;
    const different = texture(75);
    const fetchPreview = async id => {
      advance(50);
      seen.push(id);
      return id === change ? different : good;
    };
    const step = (writing = false, timeout = 30000) => algorithm.segmented(dir, { ...bucket, writing }, fetchPreview, timeout);
    assert((await step()).pending);
    let page;
    for (let i = 0; i < 20; i++) {
      page = await step();
      if (!page.pending) break;
      assert(!page.results);
    }
    const order = bucket.assets.map(a => a.id);
    assert.deepEqual(page.results.map(g => g.ids), [order]);
    assert.deepEqual(seen, [...order, ...order]);
    // 最终核验完成后下一轮必须从头开始；单轮预算甚至不足一块。
    seen.length = 0;
    assert((await step(false, 15000)).pending);
    assert.deepEqual(seen, order.slice(0, 20));
    assert((await step(false, 15000)).pending);
    assert.deepEqual(seen, order.slice(0, 40));
    change = order[0];
    await assert.rejects(step(true), /content_changed/);
    assert.equal(seen[40], order[0]);
    seen.length = 0;
    assert((await step(false, 15000)).pending);
    assert.deepEqual(seen, order.slice(0, 20));
    const record = JSON.parse(await fs.readFile(path.join(dir, `pairs-${bucket.source}.json`)));
    assert.equal(record.state.row, 0);
    assert.equal(record.state.verified, 0);
    assert.equal(record.state.previews[0], digest(different));
    // 重算后仅在展示最终核验的后续段发生变化，也必须作废整组。
    const threshold = order.length + 20;
    for (let i = 0; i < 12 && seen.length < threshold; i++) {
      assert((await step()).pending);
    }
    assert(seen.length >= threshold);
    const nextId = order[seen.length - order.length];
    change = nextId;
    await assert.rejects(step(), /content_changed/);
    const reset = JSON.parse(await fs.readFile(path.join(dir, `pairs-${bucket.source}.json`)));
    assert.deepEqual(reset.state.previews, []);
    assert.equal(reset.state.verified, 0);
  });
  console.log('[PASS] 1415 张无版本缩略图采集与最终复核可跨轮续算，写前独立从头复核，发现内容变化清空进度');

  const slow = group(Array.from({ length: 40 }, () => noRevision(102)));
  raw.splice(0, raw.length, slow);
  const [slowBucket] = review.candidates([slow], owner);
  const order = slowBucket.assets.map(a => a.id);
  const previousPage = find(await api(), slow.assets[0]);
  const beforeSlow = writes.length;
  const seen = [];
  const round = async (writing = false) => {
    let result;
    await withClock(async advance => {
      // 两路并发，每两次请求消耗两秒，完整取图一遍需要四十秒。
      result = await algorithm.segmented(dir, { ...slowBucket, writing }, async id => {
        seen.push(id);
        if (!(seen.length % 2)) advance(2000);
        return images.get(id);
      }, writing ? 180000 : 30000);
    });
    return result;
  };
  let finished;
  for (let i = 0; i < 8; i++) {
    const previousCount = seen.length;
    finished = await round();
    assert(seen.length > previousCount);
    if (!finished.pending) break;
    assert(!finished.results);
    assert.equal((await cleanup(previousPage, [])).status, 502);
    assert.equal(writes.length, beforeSlow);
  }
  assert.deepEqual(seen, [...order, ...order]);
  assert.deepEqual(finished.results.map(g => g.ids), [order]);
  seen.length = 0;
  assert.deepEqual((await round(true)).results, finished.results);
  assert.deepEqual(seen, order);
  const finalDownloads = downloads.length;
  assert.equal((await cleanup(previousPage, [])).trashedCount, 40);
  assert.equal(downloads.length - finalDownloads, 80);
  assert.equal(writes.length, beforeSlow + 1);
  assert.deepEqual(writes.at(-1).body, { ids: order, force: false });
  assert.deepEqual(unexpected, []);
  console.log('[PASS] 40 张慢缩略图跨轮采集和复核，未完成时旧页不可回收，完成后独立复核及零保留成功');

  const huge = group(Array.from({ length: 7001 }, () => {
    const id = randomUUID();
    images.set(id, good);
    return { ...exact[0], id, checksum: digest(good) };
  }));
  raw.splice(0, raw.length, huge);
  let page;
  for (let i = 0; i < 64; i++) {
    page = await advance();
    if (!page.partial) break;
  }
  assert.equal(page.totalGroups, 1);
  const [whole] = page.groups;
  assert.equal(whole.kind, 'exact');
  assert.deepEqual(ids(whole), ids(huge).sort());
  assert(Buffer.byteLength(JSON.stringify(payload(whole, ids(whole).slice(1)))) > 256 * 1024);
  const allExceptLast = 'ff'.repeat(875) + '00';
  const beforeHuge = writes.length;
  for (const mask of [allExceptLast.slice(2), allExceptLast + '00', 'ff'.repeat(876)]) {
    assert.equal((await compact(whole, mask)).status, 400);
  }
  assert.equal((await compact(whole, allExceptLast, { version: full.version })).status, 409);
  assert.equal(writes.length, beforeHuge);
  const resolved = await compact(whole, allExceptLast);
  assert.equal(resolved.status, 200);
  assert.deepEqual(resolved.trashedIds, ids(whole).slice(-1));
  assert.equal(writes.length, beforeHuge + 1);
  assert.deepEqual(writes.at(-1).body, { ids: ids(whole).slice(-1), force: false });
  assert.deepEqual(unexpected, []);
  console.log('[PASS] 7001 张同组真实 HTTP 紧凑保留 7000 张，仅回收最后一张；拒绝截断、填充、越界和过期');

  // === P1 #1: 跨组成员归属核验（同资产出现在多个候选组且部分状态缺失，写前严格 fail-closed） ===
  {
    const shared = asset(110), peerA = asset(110), peerB = asset(111);
    const sharedMissing = { ...shared };
    delete sharedMissing.isTrashed;
    delete sharedMissing.deletedAt;
    const g1 = group([shared, peerA]);
    const g2 = group([sharedMissing, peerB]);
    const source1 = digest(JSON.stringify([g1.duplicateId, 'IMAGE']));
    // 无论候选组顺序如何，active + unknown 跨组重叠在读/写均严格抛出 ambiguous_membership
    for (const pairList of [[g1, g2], [g2, g1]]) {
      assert.throws(() => review.candidates(pairList, owner), /ambiguous_membership/);
      assert.throws(() => review.candidates(pairList, owner, source1), /ambiguous_membership/);
    }
    // 两边都缺失状态时，写前（指定 target）严格抛出 ambiguous_membership；读路径两边均暂缓不返回
    const g1Missing = group([sharedMissing, peerA]);
    const source1Missing = digest(JSON.stringify([g1Missing.duplicateId, 'IMAGE']));
    assert.throws(() => review.candidates([g1Missing, g2], owner, source1Missing), /ambiguous_membership/);
    const readBothUnknown = review.candidates([g1Missing, g2], owner);
    assert(readBothUnknown.every(b => b.unverified && b.assets.length === 0));
    // 重复 duplicateId 严格 fail-closed
    assert.throws(() => review.candidates([g1, { duplicateId: g1.duplicateId, assets: [asset(112), asset(113)] }], owner), /ambiguous_membership/);

    // 另一组含同 UUID 但缺失 ownerId / 删除状态（或同时缺失/空串 type）时，v2 与旧版同样必须严格 fail-closed
    const sharedNoOwner = { id: shared.id, type: 'IMAGE' };
    const sharedNoOwnerNoType = { id: shared.id };
    const sharedEmptyType = { id: shared.id, type: '' };
    const sharedBlankType = { id: shared.id, type: '   ' };
    const gNoOwner = group([sharedNoOwner, peerB]);
    const gNoOwnerNoType = group([sharedNoOwnerNoType, peerB]);
    const gEmptyType = group([sharedEmptyType, peerB]);
    const gBlankType = group([sharedBlankType, peerB]);
    for (const extraGroup of [gNoOwner, gNoOwnerNoType, gEmptyType, gBlankType]) {
      assert.throws(() => review.candidates([g1, extraGroup], owner), /ambiguous_membership/);
      assert.throws(() => review.candidates([extraGroup, g1], owner, source1), /ambiguous_membership/);
      assert.equal(review.hasCrossGroupAmbiguity([g1, extraGroup], owner), true);
    }
    for (const extraGroup of [gNoOwner, gEmptyType]) {
      let lookups = 0;
      const verified = await review.checkedList({
        list: async () => structuredClone([g1, extraGroup]),
        lookup: async () => { lookups++; return { ...shared, isTrashed: false, deletedAt: null }; },
        target: source1, owner, final: true,
      });
      assert(lookups >= 1, '缺失 ownerId 或空串 type 的跨组副本必须触发写前详情核验');
      assert.throws(() => review.candidates(verified, owner, source1), /ambiguous_membership/);
    }

    // 真实 HTTP 端到端负向测试：先正常获取 v2 与 legacy 展示版本，再在写前引入含状态/归属缺失同资产的第二组
    raw.splice(0, raw.length, g1);
    const cleanV2 = find(await api(), shared);
    const cleanLegacy = find(await listLegacy(), shared);
    assert(cleanV2 && cleanLegacy);
    const writesBeforeCross = writes.length, markersBeforeCross = markerWrites;
    for (const conflictGroup of [g2, gNoOwner]) {
      raw.splice(0, raw.length, g1, conflictGroup);
      // 情况 1: 详情补查返回缺失状态（失证）-> v2 502, legacy 409, 零写入
      statusChecks.set(shared.id, () => sharedMissing);
      assert.equal((await cleanup(cleanV2, [])).status, 502);
      assert.equal((await api(g1.duplicateId, { ...empty, version: cleanLegacy.version }, ctx.ownerCookie, true)).status, 409);
      // 情况 2: 详情补查确认有效 -> 跨组双重有效 -> v2 502, legacy 409, 零写入
      statusChecks.set(shared.id, () => ({ ...shared, isTrashed: false, deletedAt: null }));
      assert.equal((await cleanup(cleanV2, [])).status, 502);
      assert.equal((await api(g1.duplicateId, { ...empty, version: cleanLegacy.version }, ctx.ownerCookie, true)).status, 409);
      // 情况 3: 详情补查确认已回收 -> 目标组原有效视图失真 -> v2 409, legacy 409, 零写入
      statusChecks.set(shared.id, () => ({ ...shared, isTrashed: true, deletedAt: same.localDateTime }));
      assert.equal((await cleanup(cleanV2, [])).status, 409);
      assert.equal((await api(g1.duplicateId, { ...empty, version: cleanLegacy.version }, ctx.ownerCookie, true)).status, 409);
    }
    statusChecks.delete(shared.id);
    assert.equal(writes.length, writesBeforeCross);
    assert.equal(markerWrites, markersBeforeCross);
    console.log('[PASS] P1#1 跨组成员归属核验：多组同资产缺失状态或缺失 ownerId/type 在单测与双代 HTTP 写前严格 fail-closed 零写入');
  }

  // === P1 #2: 视觉指纹缓存内容版本校验（绝不单独用 fileModifiedAt/updatedAt 作内容版本键） ===
  {
    assert.equal(review.hasRevision({ fileModifiedAt: '2025-03-01T00:00:00Z' }), false);
    assert.equal(review.hasRevision({ updatedAt: '2025-03-01T00:00:00Z' }), false);
    assert.equal(review.hasRevision({ fileModifiedAt: '2025-03-01T00:00:00Z', updatedAt: '2025-03-01T00:00:00Z', fileSizeInByte: 1024 }), false);
    assert.equal(review.hasRevision({ checksum: '   ', fileModifiedAt: '2025-03-01T00:00:00Z' }), false);
    assert.equal(review.hasRevision({ checksum: 'sha1-content-key', fileModifiedAt: '2025-03-01T00:00:00Z' }), true);

    // 真实 HTTP 端到端测试：无 checksum，仅有相同 fileModifiedAt / updatedAt / fileSizeInByte
    const mtimeA = asset(120, { checksum: undefined, fileModifiedAt: '2025-03-01T00:00:00Z', updatedAt: '2025-03-01T00:00:00Z', fileSizeInByte: 4096 });
    const mtimeB = asset(120, { checksum: undefined, fileModifiedAt: '2025-03-01T00:00:00Z', updatedAt: '2025-03-01T00:00:00Z', fileSizeInByte: 4096 });
    const mtimeGroup = group([mtimeA, mtimeB]);
    raw.splice(0, raw.length, mtimeGroup);
    const initialV2 = find(await api(), mtimeA);
    const initialLegacy = find(await listLegacy(), mtimeA);
    assert.equal(initialV2.kind, 'exact');
    assert(initialLegacy.version);
    const writesBeforeMtime = writes.length, markersBeforeMtime = markerWrites;
    // 保持 fileModifiedAt/updatedAt/fileSizeInByte 完全不变，仅替换缩略图内容字节
    images.set(mtimeA.id, texture(121));
    assert.equal((await cleanup(initialV2, [])).status, 409);
    assert.equal((await ignore(initialV2)).status, 409);
    assert.equal((await api(mtimeGroup.duplicateId, { ...empty, version: initialLegacy.version }, ctx.ownerCookie, true)).status, 409);
    assert.equal(writes.length, writesBeforeMtime);
    assert.equal(markerWrites, markersBeforeMtime);
    // 重新读取必须按缩略图 SHA-256 失效旧指纹，绝不复用缓存中的 exact 指纹
    const refreshedV2 = find(await api(), mtimeA);
    assert.equal(refreshedV2.kind, 'similar');
    assert.notEqual(refreshedV2.version, initialV2.version);
    console.log('[PASS] P1#2 视觉指纹缓存内容版本校验：拒绝单独用 fileModifiedAt/updatedAt，缺失 checksum 时按缩略图 SHA-256 防复用过期指纹');
  }

  // === P2: 慢速大组写前复核不反复超时（复用落盘指纹缓存 & 有界并发/安全续算，且绝不跳过已核验前缀篡改检测） ===
  {
    // 1) 冷缓存普通组（带 checksum）在写前首次超时后，已落盘的增量指纹缓存被有效复用且不污染展示断点
    await withClock(async advance => {
      const coldVersioned = group(Array.from({ length: 40 }, () => asset(131)));
      const [bucket] = review.candidates([coldVersioned], owner);
      const pairsFile = path.join(dir, `pairs-${bucket.source}.json`);
      const fetched = [];
      const fetchSlow = async id => {
        advance(100);
        fetched.push(id);
        return images.get(id);
      };
      let res, rounds = 0;
      for (; rounds < 10; rounds++) {
        res = await algorithm.segmented(dir, { ...bucket, writing: true }, fetchSlow, 15000);
        if (!res.pending) break;
        // 写请求超时不得污染 pairs-${source}.json
        await assert.rejects(fs.stat(pairsFile), /ENOENT/);
      }
      assert(rounds >= 1, '应经历至少一次写前超时并续算');
      assert(!res.pending && res.results.length === 1);
      assert.equal(fetched.length, 40, '已落盘的增量指纹缓存应被完全复用，每张仅下载一次');
    });

    // 2) 慢速无 checksum 大组（64 张、每张 8 秒）：写前 8 路有界并发使整次 POST（segmented + recheckContent 两遍合计 128s < 240s 页面超时）一次完成，
    //    且若某轮超时后已核验前缀的第 0 张被篡改，重试绝不跳过前缀，必须实时拦截 409/content_changed
    await withClock(async advance => {
      const slowUnversioned = group(Array.from({ length: 64 }, () => noRevision(132)));
      const [bucket] = review.candidates([slowUnversioned], owner);
      const order = bucket.assets.map(a => a.id);
      const previews = order.map(id => digest(images.get(id)));
      const pairsFile = path.join(dir, `pairs-${bucket.source}.json`);
      const stateInit = {
        identity: algorithm.bucketIdentity(dir, bucket.source, bucket.stamp),
        row: bucket.assets.length, col: 0,
        parents: bucket.assets.map(() => 0),
        checksums: bucket.assets.map(() => digest('cached')),
        previews, verified: 0, complete: true,
      };
      await algorithm.atomicWrite(pairsFile, JSON.stringify({ state: stateInit, checksum: digest(JSON.stringify(stateInit)) }));
      let waiting = [], scheduled = false, peak = 0;
      const startAt = performance.now();
      const tickBatch = () => new Promise(resolve => {
        waiting.push(resolve);
        peak = Math.max(peak, waiting.length);
        if (!scheduled) {
          scheduled = true;
          setImmediate(() => {
            const batch = waiting;
            waiting = [];
            scheduled = false;
            advance(8000);
            batch.forEach(fn => fn());
          });
        }
      });
      const fetched = [];
      const done = await algorithm.segmented(dir, { ...bucket, writing: true }, async id => {
        fetched.push(id);
        await tickBatch();
        return images.get(id);
      }, 180000);
      assert(!done.pending && done.results.length === 1);
      assert.equal(fetched.length, 64, '64 张慢缩略图在 8 路有界并发下单轮完成全量核验');

      // 紧接着执行第二遍 recheckContent，验证两遍串行总耗时严格小于页面 240s 写超时
      const recheckSeen = [];
      const fakeCtx = {
        binding: 'recheck-binding', dir,
        async request(route) {
          const id = route.split('/')[3];
          recheckSeen.push(id);
          await tickBatch();
          return new Response(images.get(id), { status: 200, headers: { 'Content-Type': 'image/png' } });
        },
      };
      await review.recheckContent(fakeCtx, bucket.assets, previews);
      assert.equal(recheckSeen.length, 64);
      const totalElapsedMs = performance.now() - startAt;
      assert(peak <= 8, `并发数应有界 (<=8)，实际=${peak}`);
      assert(totalElapsedMs < 240000, `两遍串行总耗时应小于页面 240s 超时，实际=${totalElapsedMs}ms`);

      // 负向回归：即使首轮因极窄预算超时，随后第 0 张缩略图被篡改，重试绝不跳过第 0 张
      const mutated = texture(133);
      let failAfter = 10;
      const firstTimedOut = await algorithm.segmented(dir, { ...bucket, writing: true }, async id => {
        if (--failAfter <= 0) advance(200000);
        return images.get(id);
      }, 180000);
      assert(firstTimedOut.pending);
      const savedFirst = images.get(order[0]);
      images.set(order[0], mutated);
      await assert.rejects(
        algorithm.segmented(dir, { ...bucket, writing: true }, async id => images.get(id), 180000),
        /content_changed/
      );
      await assert.rejects(
        review.recheckContent({
          binding: 'recheck-binding', dir,
          async request(route) {
            const id = route.split('/')[3];
            return new Response(images.get(id), { status: 200, headers: { 'Content-Type': 'image/png' } });
          },
        }, bucket.assets, previews),
        err => err.status === 409
      );
      images.set(order[0], savedFirst);
    });
    console.log('[PASS] P2 慢速大组写前复核：带 checksum 复用落盘增量缓存安全续算，无 checksum 8 路有界并发两遍合计 <240s 且绝不跳过已核验前缀篡改');
  }

  // === 同源多子组 reviewStamp 粒度回归：清理第一子组不误伤未变第二子组，成员指纹或无 checksum 缩略图变化必变更戳 ===
  {
    const pairA = [asset(141, { isOriginal: true }), asset(141)];
    const pairB = [asset(142, { isOriginal: true }), asset(142)];
    const pairC = [asset(143, { isOriginal: true }), asset(143)];
    const pairD = [noRevision(144), noRevision(144)];
    const shared = group([...pairA, ...pairB, ...pairC, ...pairD]);
    raw.splice(0, raw.length, shared);
    const before = await api();
    const gA = find(before, pairA[0]), gB = find(before, pairB[0]), gC = find(before, pairC[0]), gD = find(before, pairD[0]);
    assert.equal(gA.kind, 'exact');
    assert.equal(gB.kind, 'exact');
    assert.equal(gC.kind, 'exact');
    assert.equal(gD.kind, 'exact');
    // 清理第一子组并模拟上游标记已回收，触发桶级 stamp/content 与 mediaRev 同步轮转
    const rA = await cleanup(gA, [pairA[0].id]);
    assert.equal(rA.status, 200);
    pairA[1].isTrashed = true;
    // 修改第三子组成员 checksum，并将无 checksum 第四子组双成员替换为新图（保持 exact/ID/元数据全不变，仅缩略图内容变）
    pairC[0].checksum = 'mutated-in-batch';
    const nextImg = texture(145);
    images.set(pairD[0].id, nextImg);
    images.set(pairD[1].id, nextImg);
    const after = await api();
    const gB2 = find(after, pairB[0]), gC2 = find(after, pairC[0]), gD2 = find(after, pairD[0]);
    assert.notEqual(gB2.version, gB.version);
    assert.equal(gB2.reviewStamp, gB.reviewStamp);
    assert.notEqual(gC2.version, gC.version);
    assert.notEqual(gC2.reviewStamp, gC.reviewStamp);
    assert.equal(gD2.duplicateId, gD.duplicateId);
    assert.notEqual(gD2.version, gD.version);
    assert.notEqual(gD2.reviewStamp, gD.reviewStamp);
    // reviewStamp 绝不可冒充写入 version；用最新 version 提交未变第二子组必须成功
    assert.equal((await cleanup({ ...gB2, version: gB2.reviewStamp }, [pairB[0].id])).status, 409);
    assert.equal((await cleanup(gB2, [pairB[0].id])).status, 200);
    console.log('[PASS] 同源多子组 reviewStamp 仅随本子组变化：邻组清理不误跳过未变子组，成员/无 checksum 缩略图变更仍严格拦截');
  }
} finally {
  release?.();
  await ctx?.stop();
  mock.close();
}
