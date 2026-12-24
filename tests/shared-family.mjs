// 家庭共享推荐与识别：共享宠物相册、共享人物名称、行程匹配已有共享相册，以及未共享内容零泄露。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { startFixtureServer } from './fixture-server.mjs';

const require = createRequire(import.meta.url);
const share = require('../family-hub/family-share.js');
const reviewMod = require('../family-hub/album-review.js');
let passed = 0;
const ok = (label) => { passed++; console.log(`  [PASS] ${label}`); };

// ---------- 纯函数：行程匹配 ----------
{
  const rows = (days, geo, extra = {}) => days.map((d, i) => ({ id: `${d}-${i}`, fileCreatedAt: `${d}T08:00:00.000Z`, ...geo, ...extra }));
  const profileOf = (items) => items.reduce((p, x) => share.addToProfile(p, { ...x, day: x.fileCreatedAt.slice(0, 10), lat: x.latitude ?? null, lon: x.longitude ?? null, thumbhash: x.thumbhash || '' }), share.emptyProfile());
  const tripAlbum = { id: 'shared-trip', name: '2026-10 Country X', isOwned: false, canAdd: true,
    profile: profileOf(rows(['2026-09-28', '2026-09-30', '2026-10-03', '2026-10-05'], { city: 'City Y', country: 'Country X' })) };
  const cross = { items: rows(['2026-10-06', '2026-10-07', '2026-10-08'], { city: 'City W', country: 'Country X' }) };
  const hit = share.matchTripCluster(cross, [tripAlbum]);
  assert.equal(hit && hit.album.id, 'shared-trip', '跨城市（相册标国家、聚类标城市）+ 跨月行程应命中');
  assert.equal(hit.place, 'Country X');
  ok('行程匹配：相册名写国家、聚类写城市，且行程末日超出相册照片日期，仍凭国家与标题月份命中');

  const home = { items: rows(['2026-10-01', '2026-10-02'], { city: 'Home City', country: 'Home Land' }) };
  assert.equal(share.matchTripCluster(home, [tripAlbum]), null, '同期但地点不同的家中照片不得推进旅行相册');
  ok('行程匹配：日期重合但国家/城市/坐标均不一致时排除');

  const far = { items: rows(['2026-12-20', '2026-12-21'], { city: 'City Y', country: 'Country X' }) };
  assert.equal(share.matchTripCluster(far, [tripAlbum]), null, '日期不重合不得命中');
  ok('行程匹配：同地点但日期不重合时排除');

  const near = { items: rows(['2026-10-04'], { latitude: 10.0, longitude: 20.0 }) };
  const geoAlbum = { id: 'geo', name: 'Trip X', isOwned: true, canAdd: true,
    profile: profileOf(rows(['2026-10-03', '2026-10-05'], { latitude: 10.2, longitude: 20.1 })) };
  assert.equal(share.matchTripCluster(near, [geoAlbum])?.album.id, 'geo');
  ok('行程匹配：无地名时以坐标距离（80 km 内）命中');

  const dupAlbum = { id: 'dup', name: 'Album Z', isOwned: false, canAdd: true,
    profile: profileOf(rows(['2026-06-01', '2026-06-02'], { country: 'Country Z' }, { thumbhash: 'same-thumb' })) };
  const dupCluster = { items: rows(['2026-06-02'], { country: 'Other Land' }, { thumbhash: 'same-thumb' }) };
  assert.equal(share.matchTripCluster(dupCluster, [dupAlbum])?.album.id, 'dup');
  ok('行程匹配：完全相同的缩略图（共享资产交集）可覆盖地名差异');

  assert.deepEqual(share.nameMonthWindows('2026年10月 Trip X').length, 1);
  assert.deepEqual(share.nameMonthWindows('Trip X').length, 0);
  ok('相册标题年月解析（2026-10 / 2026年10月）');
}

// ---------- 纯函数：人脸映射 / 共享宠物对可见性 ----------
{
  const face = (x1, y1, x2, y2) => ({ imageWidth: 1000, imageHeight: 800, boundingBoxX1: x1, boundingBoxY1: y1, boundingBoxX2: x2, boundingBoxY2: y2 });
  const src = { people: [{ id: 'p-a', name: 'User A', faces: [face(100, 100, 300, 300)] }, { id: 'p-b', name: 'User B', faces: [face(600, 100, 800, 300)] }] };
  const mine = { people: [{ id: 'm-1', name: '', faces: [face(110, 105, 305, 310)] }, { id: 'm-2', name: '', faces: [face(605, 100, 790, 300)] }] };
  const pairs = share.matchFaces(src, mine, new Set(['User A']));
  assert.deepEqual(pairs, [{ viewerPersonId: 'm-1', name: 'User A' }], '未允许的名字（未共享人物）必须丢弃');
  const votes = new Map([['m-1', new Map([['User A', 3]])], ['m-2', new Map([['User A', 2], ['User C', 2]])]]);
  assert.deepEqual([...share.resolveVotes(votes)], [['m-1', 'User A']]);
  ok('人脸映射：位置互为最佳才对应；名字白名单外丢弃；投票冲突不映射');

  const shared = [
    { id: 'a', ownerId: 'u1', isMember: true }, { id: 'b', ownerId: 'u1', isMember: true },
    { id: 'c', ownerId: 'u3', isMember: true },
  ];
  // 输入是只按可见相册 ID 投影出的归属行：未共享的 d-private 根本不会被查询出来。
  const rows = [{ owner: 'u1', album: 'a' }, { owner: 'u1', album: 'b' }, { owner: 'u3', album: 'c' }];
  const vis = share.visibleSharedPetPairs(rows, shared, 'u2');
  assert.deepEqual(vis.map((p) => [p.owner, p.albums.map((a) => a.id)]), [['u1', ['a', 'b']], ['u3', ['c']]]);
  assert.ok(!JSON.stringify(vis).includes('d-private'), '未共享的那一本不出现在输出中');
  // 行里混入了本人不可见的相册（或不是成员）也会被丢弃
  const leaked = share.visibleSharedPetPairs([{ owner: 'u4', album: 'x-private' }], shared, 'u2');
  assert.deepEqual(leaked, [], '不可见的相册不会成为目标');
  assert.deepEqual(share.visibleSharedPetPairs(rows, shared, 'u1').map((p) => p.owner), ['u3'], '自己的宠物对不算家人共享');
  // rev 只由可见范围决定：所有者改动未共享的那一本时，成员看到的 rev 不变
  const revC = vis.find((p) => p.owner === 'u3').rev;
  assert.equal(share.visibleSharedPetPairs([{ owner: 'u3', album: 'c' }], shared, 'u2')[0].rev, revC);
  // 共享范围指纹：撤销共享（成员被移出）后变化
  const albumsFp = [{ id: 'a', assetCount: 3, updatedAt: 't', albumUsers: [{ user: { id: 'u1' }, role: 'owner' }, { user: { id: 'u2' }, role: 'editor' }] }];
  const fpOf = (list) => share.sharedScopeFingerprint(list, 'u2', () => 'u1');
  assert.notEqual(fpOf(albumsFp), fpOf([{ ...albumsFp[0], albumUsers: albumsFp[0].albumUsers.slice(0, 1) }]));
  assert.notEqual(fpOf(albumsFp), fpOf([{ ...albumsFp[0], albumUsers: [albumsFp[0].albumUsers[0], { user: { id: 'u2' }, role: 'viewer' }] }]));
  ok('共享宠物相册：按单本开放——共享的那本可见，未共享的那本 ID/名称均不出现');
}

// ---------- 集成：两个账号的 Immich 模拟 ----------
const python = ['python3', 'python'].find((c) => spawnSync(c, ['-c', 'import sys; assert sys.version_info[0] == 3']).status === 0);
assert.ok(python, '需要 Python 3 运行模拟宠物进程');
const OWNER = 'immich-u-1';
const MEMBER = 'immich-u-2';
const ids = () => randomUUID();
const assets = new Map(); // id -> { id, ownerId, day, city, country, checksum, thumbhash, people }
const albums = new Map(); // id -> { id, name, owner, members: Map(userId -> role), assets: Set }
const violations = [];
const thumbRequests = [];
const ownerAssetReads = [];
const ownerCalls = []; // 主账号密钥发出的全部请求（用于审计共享人物只读取白名单内的照片）
let memberTimelineHook = null; // 成员整理建议计算到一半（读取时间线）时触发，用于模拟计算期间撤销共享
let thumbHold = null; // { arrived, release } —— 让扫描停在读取缩略图处，模拟扫描中途撤销共享
function addAsset(ownerId, day, extra = {}) {
  const id = ids();
  assets.set(id, { id, ownerId, day, city: '', country: '', checksum: `sum-${id}`, thumbhash: `th-${id}`, people: [], ...extra });
  return id;
}
function addAlbum(name, owner, memberRole, assetIds, startDate, endDate) {
  const id = ids();
  albums.set(id, { id, name, owner, members: new Map(memberRole ? [[MEMBER, memberRole]] : []), assets: new Set(assetIds), startDate, endDate });
  return id;
}
const days = (start, n) => Array.from({ length: n }, (_, i) => new Date(Date.parse(`${start}T00:00:00Z`) + i * 864e5).toISOString().slice(0, 10));
const face = (x1, y1, x2, y2) => ({ imageWidth: 1000, imageHeight: 800, boundingBoxX1: x1, boundingBoxY1: y1, boundingBoxX2: x2, boundingBoxY2: y2 });

// 主账号（OWNER）的照片与相册
const tripOwnerAssets = days('2026-09-28', 8).flatMap((d) => [addAsset(OWNER, d, { city: 'City Y', country: 'Country X' })]);
const PERSON_A = ids(), PERSON_B = ids(), PERSON_H = ids(), PERSON_U = ids();
const sharedFace = addAsset(OWNER, '2026-10-02', { city: 'City Y', country: 'Country X', checksum: 'checksum-shared',
  people: [{ id: PERSON_A, name: 'User A', isHidden: false, faces: [face(100, 100, 300, 300)] },
    { id: PERSON_H, name: 'Hidden Name', isHidden: true, faces: [face(600, 400, 700, 500)] }] });
const privateFaceA = addAsset(OWNER, '2026-08-03', { country: 'Country Q', people: [{ id: PERSON_A, name: 'User A', isHidden: false, faces: [face(10, 10, 90, 90)] }] });
const privateFaceB = addAsset(OWNER, '2026-08-03', { country: 'Country Q', checksum: 'checksum-private',
  people: [{ id: PERSON_B, name: 'User B', isHidden: false, faces: [face(500, 100, 700, 300)] }] });
const privateTripAssets = days('2026-08-01', 5).map((d) => addAsset(OWNER, d, { city: 'City Q', country: 'Country Q' }));
const viewOnlyAssets = days('2026-07-09', 4).map((d) => addAsset(OWNER, d, { city: 'City V', country: 'Country V' }));
const petA = days('2026-01-01', 16).map((d) => addAsset(OWNER, d));
const petB = days('2026-02-01', 16).map((d) => addAsset(OWNER, d));
const petC = days('2026-03-01', 16).map((d) => addAsset(OWNER, d));
const petD = days('2026-04-01', 16).map((d) => addAsset(OWNER, d));
const SHARED_TRIP = addAlbum('2026-10 Country X', OWNER, 'editor', [...tripOwnerAssets, sharedFace], '2026-09-28T00:00:00.000Z', '2026-10-05T00:00:00.000Z');
const PRIVATE_TRIP = addAlbum('Trip X Private', OWNER, null, [...privateTripAssets, privateFaceA, privateFaceB], '2026-08-01T00:00:00.000Z', '2026-08-05T00:00:00.000Z');
const SHARED_VIEW = addAlbum('Shared View Only', OWNER, 'viewer', viewOnlyAssets, '2026-07-09T00:00:00.000Z', '2026-07-12T00:00:00.000Z');
const PET_A = addAlbum('Pet A', OWNER, 'editor', petA);
const PET_B = addAlbum('Pet B', OWNER, 'editor', petB);
const PET_C = addAlbum('Pet C', OWNER, 'editor', petC);
const PET_D = addAlbum('Private Pet B', OWNER, null, petD);
const PET_E = addAlbum('Private Pet B', OWNER, null, days('2026-04-10', 16).map((d) => addAsset(OWNER, d)));

// 家庭成员（MEMBER）自己设备上的照片
const memberTrip = days('2026-10-06', 3).flatMap((d) => Array.from({ length: 7 }, () => addAsset(MEMBER, d, { city: 'City W', country: 'Country X' })));
const memberHome = days('2026-10-01', 2).flatMap((d) => Array.from({ length: 8 }, () => addAsset(MEMBER, d, { city: 'Home City', country: 'Home Land' })));
const memberPrivDates = days('2026-08-02', 3).flatMap((d) => Array.from({ length: 6 }, () => addAsset(MEMBER, d, { city: 'City Q', country: 'Country Q' })));
const memberView = days('2026-07-10', 2).flatMap((d) => Array.from({ length: 8 }, () => addAsset(MEMBER, d, { city: 'City V', country: 'Country V' })));
const M_PERSON_1 = ids(), M_PERSON_2 = ids();
const memberDupShared = addAsset(MEMBER, '2026-03-15', { checksum: 'checksum-shared',
  people: [{ id: M_PERSON_1, name: '', isHidden: false, faces: [face(105, 98, 305, 302)] }] });
// 同一人物簇里还有一张本人拍的、与共享照片无关的照片：名字按整个人物簇生效。
addAsset(MEMBER, '2026-03-20', { people: [{ id: M_PERSON_1, name: '', isHidden: false, faces: [face(400, 300, 500, 420)] }] });
const memberDupPrivate = addAsset(MEMBER, '2026-03-15', { checksum: 'checksum-private',
  people: [{ id: M_PERSON_2, name: '', isHidden: false, faces: [face(500, 100, 700, 300)] }] });
const P1 = addAsset(MEMBER, '2026-05-03');
const P2 = addAsset(MEMBER, '2026-05-04');
const P3 = addAsset(MEMBER, '2026-05-05');
const P4 = addAsset(MEMBER, '2026-05-07');
albums.get(PET_A).assets.add(P3);

let ownerKey, memberKey;
const keyUser = (req) => (req.headers['x-api-key'] === ownerKey ? OWNER : req.headers['x-api-key'] === memberKey ? MEMBER : null);
const canSee = (album, user) => album.owner === user || album.members.has(user);
const visibleAsset = (id, user) => {
  const a = assets.get(id);
  return a && (a.ownerId === user || [...albums.values()].some((al) => canSee(al, user) && al.assets.has(id)));
};
function albumJson(al) {
  const users = [{ user: { id: al.owner, name: 'Account A', email: 'a@example.com' }, role: 'owner' },
    ...[...al.members].map(([id, role]) => ({ user: { id, name: 'Account B', email: 'b@example.com' }, role }))];
  return { id: al.id, albumName: al.name, assetCount: al.assets.size, shared: al.members.size > 0, albumUsers: users,
    startDate: al.startDate, endDate: al.endDate, updatedAt: al.updatedAt || '2026-11-01T00:00:00.000Z', albumThumbnailAssetId: [...al.assets][0] || null };
}
function columnar(list) {
  return { id: list.map((a) => a.id), ownerId: list.map((a) => a.ownerId), isImage: list.map(() => true), isTrashed: list.map(() => false),
    fileCreatedAt: list.map((a) => `${a.day}T08:00:00.000Z`), city: list.map((a) => a.city || null), country: list.map((a) => a.country || null),
    thumbhash: list.map((a) => a.thumbhash) };
}
const monthKey = (day) => `${day.slice(0, 7)}-01`;
function bucketsOf(list) {
  const counts = new Map();
  for (const a of list) counts.set(monthKey(a.day), (counts.get(monthKey(a.day)) || 0) + 1);
  return [...counts].sort((x, y) => y[0].localeCompare(x[0])).map(([timeBucket, count]) => ({ timeBucket, count }));
}
function assetJson(a, user) {
  return { id: a.id, ownerId: a.ownerId, type: 'IMAGE', isTrashed: false, visibility: 'timeline', checksum: a.checksum,
    fileCreatedAt: `${a.day}T08:00:00.000Z`, updatedAt: '2026-11-01T00:00:00.000Z', exifInfo: { city: a.city, country: a.country },
    // 与 Immich 一致：非所有者读取时不返回人物
    people: a.ownerId === user ? a.people : [] };
}

let clipMode = 'empty', onMembership = null, onAdded = null, onDetail = null, albumWrites = 0;
const clipUsers = [];
const upstream = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  const user = keyUser(req);
  const send = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
  const chunks = []; for await (const c of req) chunks.push(c);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
  if (!user) return send({ message: 'unauthorized' }, 401);
  if (user === OWNER) ownerCalls.push(`${req.method} ${p}${url.search}`);
  const deny = (what) => { violations.push(`${user}:${what}`); return send({ message: 'Not found or no album.read access' }, 400); };

  if (p === '/api/albums' && req.method === 'GET') {
    const filter = url.searchParams.get('assetId');
    if (filter && onMembership) { const mutate = onMembership; onMembership = null; mutate(); }
    let list = [...albums.values()].filter((al) => canSee(al, user));
    if (filter) list = list.filter((al) => al.assets.has(filter));
    else if (url.searchParams.get('shared') === 'true') list = list.filter((al) => al.members.size > 0);
    else list = list.filter((al) => al.owner === user);
    return send(list.map(albumJson));
  }
  const albumGetMatch = /^\/api\/albums\/([^/]+)$/.exec(p);
  if (albumGetMatch && req.method === 'GET') {
    const al = albums.get(albumGetMatch[1]);
    if (!al || !canSee(al, user)) return deny(`album:${albumGetMatch[1]}`);
    return send(albumJson(al));
  }
  const albumId = url.searchParams.get('albumId');
  if (p === '/api/timeline/buckets') {
    if (albumId) {
      const al = albums.get(albumId);
      if (!al || !canSee(al, user)) return deny(`buckets:${albumId}`);
      return send(bucketsOf([...al.assets].map((id) => assets.get(id))));
    }
    if (user === MEMBER && memberTimelineHook) { const hook = memberTimelineHook; memberTimelineHook = null; hook(); }
    return send(bucketsOf([...assets.values()].filter((a) => a.ownerId === user)));
  }
  if (p === '/api/timeline/bucket') {
    const tb = url.searchParams.get('timeBucket');
    let list;
    if (albumId) {
      const al = albums.get(albumId);
      if (!al || !canSee(al, user)) return deny(`bucket:${albumId}`);
      list = [...al.assets].map((id) => assets.get(id));
    } else list = [...assets.values()].filter((a) => a.ownerId === user);
    return send(columnar(list.filter((a) => monthKey(a.day) === tb)));
  }
  if (p === '/api/people' && req.method === 'GET') {
    const seen = new Map();
    for (const a of assets.values()) if (a.ownerId === user) for (const pe of a.people) seen.set(pe.id, pe);
    const people = [...seen.values()].filter((pe) => url.searchParams.get('withHidden') === 'true' || !pe.isHidden)
      .map((pe) => ({ id: pe.id, name: pe.name, isHidden: pe.isHidden }));
    if (user === OWNER) people.push({ id: PERSON_U, name: '', isHidden: false });
    return send({ people, total: people.length });
  }
  if (p === '/api/search/metadata') {
    let list = [...assets.values()].filter((a) => a.ownerId === user);
    if (body.personIds) list = list.filter((a) => a.people.some((pe) => body.personIds.includes(pe.id)));
    if (body.checksum) list = list.filter((a) => a.checksum === body.checksum);
    if (body.visibility === 'archive') list = [];
    if (body.visibility === 'timeline') list = list.filter((a) => a.day.startsWith('2026-05'));
    return send({ assets: { items: list.map((a) => assetJson(a, user)), nextPage: null } });
  }
  if (p === '/api/search/smart' && body.query === 'a photo of a pet cat') {
    clipUsers.push(user);
    assert.equal(req.method, 'POST');
    assert.equal(body.page, 1);
    if (clipMode === 'timeout') return; // 必须由客户端取消。
    if (clipMode === 'error') return send({}, 503);
    if (clipMode === 'invalid') return send({ assets: {} });
    if (clipMode === 'hit' || clipMode === 'preview-crash') return send({ assets: { nextPage: '2', items: [
      assetJson(assets.get(petD[0]), user), assetJson(assets.get(memberHome[0]), user),
      { ...assetJson(assets.get(P2), user), isTrashed: true }, assetJson(assets.get(P4), user),
    ] } });
  }
  if (p === '/api/search/smart') return send({ assets: { items: [], nextPage: null } });
  const assetMatch = /^\/api\/assets\/([^/]+)(\/thumbnail)?$/.exec(p);
  if (assetMatch && req.method === 'GET') {
    const a = assets.get(assetMatch[1]);
    if (!a || !visibleAsset(a.id, user)) return deny(`asset:${assetMatch[1]}`);
    if (assetMatch[2]) {
      thumbRequests.push(a.id);
      if (thumbHold && (!thumbHold.id || thumbHold.id === a.id)) { const h = thumbHold; h.arrived(); await h.wait; }
      res.writeHead(200, { 'Content-Type': 'image/jpeg' }); return res.end(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    }
    if (onDetail) { const mutate = onDetail; onDetail = null; mutate(a.id); }
    if (user === OWNER) ownerAssetReads.push(a.id);
    return send(assetJson(a, user));
  }
  const addMatch = /^\/api\/albums\/([^/]+)\/assets$/.exec(p);
  if (addMatch && req.method === 'PUT') {
    albumWrites++;
    const al = albums.get(addMatch[1]);
    const role = al && (al.owner === user ? 'owner' : al.members.get(user));
    if (!al || (role !== 'owner' && role !== 'editor')) return send({ message: 'Not found or no album.addAsset access' }, 400);
    return send(body.ids.map((id) => {
      if (!visibleAsset(id, user)) return { id, success: false, error: 'no_permission' };
      if (al.assets.has(id)) return { id, success: false, error: 'duplicate' };
      al.assets.add(id); al.updatedAt = new Date().toISOString();
      if (onAdded) { const mutate = onAdded; onAdded = null; mutate(al); }
      return { id, success: true };
    }));
  }
  return send({ message: `unhandled ${req.method} ${p}` }, 404);
});
await new Promise((r) => upstream.listen(0, '127.0.0.1', r));

const petDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-family-'));
for (const file of ['recognition.py', 'features.py']) fs.writeFileSync(path.join(petDir, file), '# fixture');
fs.writeFileSync(path.join(petDir, 'worker.py'), [
  'import json, os, sys',
  'cache_dir = sys.argv[2] if len(sys.argv) > 2 else ""',
  'rows = []',
  'header = json.loads(input())',
  "shared = os.path.join(cache_dir, 'shared-refs') if header['family'] else cache_dir",
  'os.makedirs(shared, exist_ok=True)',
  "for row in header['rows']:",
  "    directory = shared if row.get('sharedRef') else cache_dir",
  "    for name in ['asset-v1-' + row['id'], row['id'] + '.npz']:",
  "        with open(os.path.join(directory, name), 'wb') as f: f.write(b'ok')",
  "with open(os.path.join(shared, 'decisions-v1.json'), 'w') as f: f.write('{}')",
  "print(json.dumps({'work': list(range(len(header['rows']))), 'incremental': False}), flush=True)",
  'for line in sys.stdin:',
  '    m = json.loads(line)',
  "    if m.get('preview'):",
  "        if os.path.isfile(os.path.join(sys.argv[1], 'preview-crash')): sys.exit(1)",
  "        print(json.dumps({'matches': [[r['id'], 0] for r in rows]}), flush=True)",
  '        continue',
  "    if m.get('finish'):",
  "        group = lambda r: header['family'] and not m.get('single') and r.get('date') == '2026-05-13'",
  "        out = [[r['id'], [0, 1] if group(r) else 0 if m.get('single') else int((r.get('date') or '2000-01-02')[8:10]) % 2] for r in rows if r['label'] < 0 and not r.get('both')]",
  "        print(json.dumps({'matches': out}), flush=True)",
  '        break',
  "    if 'bytes' in m:",
  "        print(json.dumps({'ok': True}), flush=True)",
  '        continue',
  "    rows.append(header['rows'][m['index']])",
  "    print(json.dumps({'need': True}), flush=True)",
  '',
].join('\n'));
for (const model of ['dinov2-small', 'yolov10n']) {
  fs.mkdirSync(path.join(petDir, model, 'onnx'), { recursive: true });
  fs.writeFileSync(path.join(petDir, model, 'onnx', 'model.onnx'), '');
}

let ctx;
try {
  ctx = await startFixtureServer({ env: { IMMICH_INTERNAL_URL: `http://127.0.0.1:${upstream.address().port}`,
    PET_REVIEW_DIR: petDir, PET_MODEL_DIR: petDir, PET_PYTHON: python, PHOTO_REC_CACHE_TTL_MS: '600000' } });
  ownerKey = ctx.mockImmich.ownerKey;
  memberKey = ctx.mockImmich.restrictedKey;
  const call = async (cookie, route, body, method = body ? 'POST' : 'GET') => {
    const r = await fetch(ctx.baseUrl + route, { method, headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, text, json: text ? JSON.parse(text) : null };
  };
  const owner = (route, body, method) => call(ctx.ownerCookie, route, body, method);
  const member = (route, body, method) => call(ctx.restrictedCookie, route, body, method);
  const PRIVATE_STRINGS = ['Trip X Private', 'Private Pet B', 'User B', 'Hidden Name', PRIVATE_TRIP, PET_D, PET_E, PERSON_B];
  const assertNoPrivate = (text, where) => {
    for (const s of PRIVATE_STRINGS) assert.ok(!text.includes(s), `${where} 泄露未共享内容：${s}`);
  };

  // --- 普通 + 旅拍推荐 ---
  const rec = await member('/api/family/photos/recommendations?refresh=1');
  assert.equal(rec.status, 200, rec.text);
  assertNoPrivate(rec.text, '成员整理建议');
  const join = rec.json.addToExisting.find((x) => x.albumId === SHARED_TRIP);
  assert.ok(join, '共享旅行相册应出现在「加入已有相册」');
  assert.equal(join.source, 'trip');
  assert.equal(join.shared, true);
  assert.equal(join.isOwned, false);
  assert.deepEqual([...join.assetIds].sort(), [...memberTrip].sort());
  assert.ok(!rec.json.createNew.some((c) => c.startDate === '2026-10-06'), '命中已有共享相册后不得再推「一键建相册」');
  ok('旅拍推荐：跨城市/跨月的成员聚类命中已有共享相册，卡片改为加入已有相册');

  const homeCard = rec.json.createNew.find((c) => c.startDate === '2026-10-01');
  assert.ok(homeCard && !homeCard.existingAlbum, '同期家中照片仍为新建建议');
  const privCard = rec.json.createNew.find((c) => c.startDate === '2026-08-02');
  assert.ok(privCard, '未共享旅行相册同期的成员照片保持新建建议');
  assert.equal(privCard.existingAlbum, undefined, '未共享的私有旅行相册绝不成为匹配目标');
  ok('负向隔离：未共享旅行相册（同日期同地点）不进入候选，也不出现在任何字段');

  // P1：撤销共享后，5 分钟缓存不得再返回已撤销的共享相册
  const cachedRec = await member('/api/family/photos/recommendations');
  assert.ok(cachedRec.json.addToExisting.some((x) => x.albumId === SHARED_TRIP), '共享未变时命中缓存');
  albums.get(SHARED_TRIP).members.delete(MEMBER);
  const revokedRec = await member('/api/family/photos/recommendations');
  assert.equal(revokedRec.status, 200, revokedRec.text);
  assert.ok(!revokedRec.text.includes(SHARED_TRIP) && !revokedRec.text.includes('2026-10 Country X'), '撤销后不再出现该共享相册');
  assert.ok(revokedRec.json.createNew.some((c) => c.startDate === '2026-10-06'), '撤销后回到新建建议');
  albums.get(SHARED_TRIP).members.set(MEMBER, 'editor');
  const restoredRec = await member('/api/family/photos/recommendations');
  assert.ok(restoredRec.json.addToExisting.some((x) => x.albumId === SHARED_TRIP), '恢复共享后重新可用');
  ok('撤权即时失效：推荐缓存按当前共享范围核验，撤销后不返回已撤销的共享相册');
  memberTimelineHook = () => albums.get(SHARED_TRIP).members.delete(MEMBER);
  const midRec = await member('/api/family/photos/recommendations?refresh=1');
  assert.equal(midRec.status, 200, midRec.text);
  assert.ok(!midRec.text.includes(SHARED_TRIP), '计算期间撤销共享：返回前按实时范围重算，不含已撤销相册');
  albums.get(SHARED_TRIP).members.set(MEMBER, 'editor');
  ok('撤权即时失效：计算期间撤销共享时，返回前无条件核验实时共享范围');

  const viewCard = rec.json.createNew.find((c) => c.startDate === '2026-07-10');
  assert.deepEqual(viewCard && viewCard.existingAlbum, { id: SHARED_VIEW, name: 'Shared View Only', ownerName: 'Account A', canAdd: false });
  ok('只读共享相册：提示已有相册但不提供加入（保留新建）');

  const denied = await member(`/api/family/photos/albums/${SHARED_VIEW}/assets`, { ids: memberView.slice(0, 2) });
  assert.equal(denied.status, 403);
  assert.equal(denied.json.error, 'album_add_forbidden');
  assert.ok(memberView.every((id) => !albums.get(SHARED_VIEW).assets.has(id)));
  const added = await member(`/api/family/photos/albums/${SHARED_TRIP}/assets`, { ids: join.assetIds });
  assert.equal(added.status, 200, added.text);
  assert.equal(added.json.added, memberTrip.length);
  ok('加入已有共享相册：编辑成员可加入；查看成员返回 403 明确提示且不写入');

  await new Promise((r) => setTimeout(r, 80));
  const after = await member('/api/family/photos/recommendations?refresh=1');
  assert.equal(after.status, 200, after.text);
  assert.ok(!after.json.addToExisting.some((x) => x.albumId === SHARED_TRIP));
  assert.ok(!after.json.createNew.some((c) => c.startDate === '2026-10-06'));
  ok('加入后：已入共享相册的照片计为已整理，不再重复推荐');

  const ownerRec = await owner('/api/family/photos/recommendations?refresh=1');
  assert.equal(ownerRec.status, 200, ownerRec.text);
  assert.ok(!ownerRec.text.includes(memberHome[0]), '主账号建议不含成员的未共享照片');
  ok('反向隔离：主账号的建议不含成员自己的照片');

  // --- 共享人物 ---
  ownerAssetReads.length = 0;
  ownerCalls.length = 0;
  const people = await member('/api/family/photos/people/shared?refresh=1');
  assert.equal(people.status, 200, people.text);
  assertNoPrivate(people.text, '共享人物');
  assert.deepEqual(people.json.identities.map((x) => x.name), ['User A']);
  assert.equal(people.json.identities[0].count, 1, '只统计共享照片');
  assert.match(people.json.identities[0].thumbUrl, new RegExp(`${sharedFace}/thumbnail\\?albumId=${SHARED_TRIP}`));
  assert.deepEqual(people.json.mapping, { [M_PERSON_1]: { name: 'User A', key: people.json.identities[0].key } });
  assert.ok(!(M_PERSON_2 in people.json.mapping), '仅凭私有照片副本的人物不得映射');
  // 映射以人物簇 ID 为键：簇内只要有一张共享照片的副本，整簇（含其他照片）都显示该名字。
  assert.ok(!ownerAssetReads.includes(privateFaceB) && !ownerAssetReads.includes(privateFaceA), '不得读取主账号的私有照片详情');
  ok('共享人物：共享照片中已命名人物同步给成员，成员副本「待命名」映射为该名字');
  const visibleShared = new Set([...albums.values()].filter((al) => al.owner === OWNER && al.members.has(MEMBER)).flatMap((al) => [...al.assets]));
  assert.ok(ownerCalls.length > 0);
  for (const c of ownerCalls) {
    const m = /^GET \/api\/assets\/([^/?]+)$/.exec(c);
    assert.ok(m, `主账号密钥只允许逐张读取共享照片，不得：${c}`);
    assert.ok(visibleShared.has(m[1]), `读取了成员不可见的照片：${m[1]}`);
  }
  ok('P1 零读取：不枚举主账号人物库、不做无范围检索，只读取成员可见白名单中的照片');
  ok('负向隔离：只出现在私有照片中的人物、隐藏人物均不返回，私有照片副本不参与映射');
  // P1：撤销共享后，10 分钟缓存不得再返回旧人物名
  const cachedPeople = await member('/api/family/photos/people/shared');
  assert.deepEqual(cachedPeople.json.identities.map((x) => x.name), ['User A']);
  albums.get(SHARED_TRIP).members.delete(MEMBER);
  const revokedPeople = await member('/api/family/photos/people/shared');
  assert.equal(revokedPeople.status, 200, revokedPeople.text);
  assert.deepEqual(revokedPeople.json.identities, [], '撤销后不再返回该共享照片中的人物');
  assert.deepEqual(revokedPeople.json.mapping, {}, '撤销后成员人物簇不再显示共享名称');
  albums.get(SHARED_TRIP).members.set(MEMBER, 'editor');
  assert.deepEqual((await member('/api/family/photos/people/shared')).json.identities.map((x) => x.name), ['User A']);
  ok('撤权即时失效：共享人物缓存按当前共享范围指纹核验，撤销后立即清空');

  const ownSide = await owner('/api/family/photos/people/shared');
  assert.equal(ownSide.status, 200);
  assert.deepEqual(ownSide.json.identities, []);
  assert.equal((await call('', '/api/family/photos/people/shared')).status, 401);
  ok('共享人物：主账号不会反向获得成员人物；未登录 401');

  // --- 家庭共享宠物 ---
  const review = (who, route, body, method) => who(`/api/family/photos/album-review${route}`, body, method);
  const waitReady = async (who = member, kind = 'family') => {
    let s;
    for (let i = 0; i < 200; i++) {
      s = await review(who, `/${kind}/status`);
      if (s.json.state !== 'scanning') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(s.json.state, 'ready', s.text);
    return s;
  };

  // 场景：主账号的宠物相册对 = (Pet A 已共享且可编辑, Private Pet B 未共享)
  const setSingle = await review(owner, '/pets', { albums: [PET_A, PET_D] }, 'PUT');
  assert.equal(setSingle.status, 200, setSingle.text);
  let mv = await review(member, '');
  assert.equal(mv.status, 200, mv.text);
  assertNoPrivate(mv.text, '宠物设置（单本共享）');
  assert.equal(mv.json.shared.length, 1, '已共享的 Pet A 不能因另一本未共享而被隐藏');
  assert.equal(mv.json.shared[0].source, OWNER);
  assert.deepEqual(mv.json.shared[0].albums, [{ id: PET_A, name: 'Pet A', canAdd: true, count: albums.get(PET_A).assets.size, shared: true }]);
  ok('单本共享：(Pet A 共享, Private Pet B 未共享) 时成员可见且仅可见 Pet A');
  // 智能规则只显示当前单本的代表照，不能通过规则或缩略图读到另一只宠物。
  const rulePath = id => `/api/family/photos/albums/${id}/smart-rule`;
  const thumbPath = (id, album) => `/api/family/photos/assets/${id}/thumbnail?albumId=${album}`;
  const memberThumb = url => fetch(ctx.baseUrl + url, { headers: { Cookie: ctx.restrictedCookie } });
  const privateRule = await owner(rulePath(PET_D));
  assert.equal(privateRule.status, 200);
  assert.equal(privateRule.json.subject.thumbUrl, thumbPath(petD[0], PET_D));
  // 统一规则：宠物相册的规则可由所有者直接编辑（不再 409）；内容不变时不打断现有识别。
  assert.equal(privateRule.json.rule.matchMode, 'pets');
  assert.equal(privateRule.json.rule.petIds.length, 1);
  const keepRule = await owner(rulePath(PET_D), { matchMode: 'pets', petIds: privateRule.json.rule.petIds, requireConfirm: true }, 'PUT');
  assert.equal(keepRule.status, 200, keepRule.text);
  assert.equal((await review(owner, '')).json.pairs.find((p) => p.kind === 'pets').rev, setSingle.json.pair.rev);
  const ownerCount = ownerCalls.length;
  const sharedRule = await member(rulePath(PET_A));
  assert.equal(sharedRule.status, 200);
  assert.deepEqual(sharedRule.json, { albumId: PET_A, managed: true, rule: { autoAdd: false },
    subject: { type: 'pet', name: albums.get(PET_A).name, thumbUrl: thumbPath(petA[0], PET_A) } });
  assertNoPrivate(sharedRule.text, '单本共享智能规则');
  assert.equal((await member(rulePath(PET_A), { autoAdd: true }, 'PUT')).status, 403);
  const privateDenied = await member(rulePath(PET_D));
  assert.equal(privateDenied.status, 403);
  assertNoPrivate(privateDenied.text, '私有智能规则');
  assert.ok(!privateDenied.text.includes(petD[0]));
  assert.deepEqual(violations, [], '规则查询不能读取未共享相册');
  const avatar = await memberThumb(sharedRule.json.subject.thumbUrl);
  assert.equal(avatar.status, 200);
  assert.equal(avatar.headers.get('x-fh-thumb-revocable'), '1');
  await avatar.arrayBuffer();
  assert.equal((await memberThumb(thumbPath(petD[0], PET_A))).status, 403);
  albums.get(PET_A).members.delete(MEMBER);
  assert.equal((await member(rulePath(PET_A))).status, 403);
  assert.equal((await memberThumb(sharedRule.json.subject.thumbUrl)).status, 403);
  assert.equal((await memberThumb(privateRule.json.subject.thumbUrl)).status, 403);
  assert.equal(ownerCalls.length, ownerCount, '不借用主账号读取头像');
  assert.ok(!thumbRequests.includes(petD[0]));
  albums.get(PET_A).members.set(MEMBER, 'viewer');
  assert.deepEqual((await member(rulePath(PET_A))).json, sharedRule.json);
  albums.get(PET_A).members.set(MEMBER, 'editor');
  ok('宠物智能规则：仅限当前相册、只读、按成员身份授权，撤销共享后旧头像立即失效');
  const revBefore = mv.json.shared[0].rev;
  const swapPrivate = await review(owner, '/pets', { albums: [PET_A, PET_E], rev: setSingle.json.pair.rev }, 'PUT');
  assert.equal(swapPrivate.status, 200, swapPrivate.text);
  const mvSwap = await review(member, '');
  assertNoPrivate(mvSwap.text, '宠物设置（更换未共享相册后）');
  assert.deepEqual((await member(rulePath(PET_A))).json, sharedRule.json, '私有侧变动不影响共享规则');
  assert.equal(mvSwap.json.shared[0].rev, revBefore, '成员可见的 rev 只由可见范围决定，不反映未共享相册的变化');
  const backSingle = await review(owner, '/pets', { albums: [PET_A, PET_D], rev: swapPrivate.json.pair.rev }, 'PUT');
  assert.equal(backSingle.status, 200, backSingle.text);
  setSingle.json.pair.rev = backSingle.json.pair.rev;
  ok('P1 配置投影：成员路径只按可见相册 ID 查询配置，未共享相册的变化不可观测');

  thumbRequests.length = 0;
  violations.length = 0;
  const auto = (force = false) => review(member, force ? '?auto=1&force=1' : '?auto=1');
  const cacheDir = path.join(path.dirname(ctx.hubDbPath), 'album-review-cache');
  const featureBaseDir = path.join(path.dirname(ctx.hubDbPath), 'pet-features');
  albums.get(PET_A).members.set(MEMBER, 'viewer');
  assert.equal((await auto(true)).status, 200);
  assert.equal((await review(member, '/family/status')).json.state, 'idle');
  assert.equal((await review(member, '/family/scan', { rev: revBefore, source: OWNER })).status, 403);
  assert.equal(thumbRequests.length, 0);
  albums.get(PET_A).members.set(MEMBER, 'editor');
  ok('只读成员不会触发扫描，手动扫描也被拒绝');

  let unblock;
  clipMode = 'hit';
  thumbHold = { id: P1, arrived() {}, wait: new Promise(r => { unblock = r; }) };
  let starting;
  try {
    const rec = await member('/api/family/photos/recommendations');
    assert.equal(rec.status, 200);
    starting = await review(member, `/family/status?source=${OWNER}`);
    assert.equal(starting.json.state, 'scanning', '推荐请求非阻塞启动首次扫描');
    await Promise.all([auto(), auto(true), auto(true)]);
    assert.equal((await review(member, '/family/status')).json.jobId, starting.json.jobId, '扫描中并发强刷不重入');
    for (let i = 0; i < 160 && !thumbRequests.includes(P1); i++) await new Promise(r => setTimeout(r, 25));
    const partial = (await review(member, '/family/status')).json;
    assert.equal(partial.state, 'scanning', JSON.stringify({state:partial.state, error:partial.message, processed:partial.processed, thumbs:thumbRequests.length, clip:clipUsers.length}));
    assert.deepEqual(partial.previewIds, [P4], '只预览已确认的本人候选，不返回共享训练样本');
    assert.deepEqual(partial.items, [], '未完成比对不发票据');
    assert.deepEqual(clipUsers, [MEMBER]);
    assert.deepEqual(thumbRequests.filter(id => [P1, P2, P4, memberHome[0]].includes(id)), [P4, P1]);
  } finally { thumbHold = null; unblock(); }
  let status = await waitReady();
  assert.equal(status.json.jobId, starting.json.jobId);
  assertNoPrivate(status.text, '宠物扫描结果（单本共享）');
  assert.deepEqual(status.json.albums.map((a) => a.id), [PET_A]);
  assert.deepEqual(status.json.items.map((x) => [x.id, x.to, x.action]).sort(), [[P1, PET_A, 'add'], [P2, PET_A, 'add'], [P4, PET_A, 'add']].sort());
  assert.equal(status.json.counts.fix, 0);
  let thumbSet = new Set(thumbRequests);
  for (const id of [...petD, ...petB, ...petC, ...privateTripAssets]) assert.ok(!thumbSet.has(id), 'Private Pet B 等未共享或未参与相册的样本零读取');
  for (const id of [...petA.slice(0, 3), P3, P1, P2, P4]) assert.ok(thumbSet.has(id), 'Pet A 内的照片（含成员已加入的）作为参考样本');
  assert.deepEqual(violations, [], '成员密钥从未尝试访问未共享相册');
  ok('单本共享：只以 Pet A 为参考做单目标识别，推荐「加入已有相册 Pet A」；Private Pet B 名称/ID/样本/推荐零泄露');

  for (clipMode of ['error', 'invalid', 'timeout', 'preview-crash']) {
    if (clipMode === 'preview-crash') fs.writeFileSync(path.join(petDir, 'preview-crash'), '1');
    const lastCalls = clipUsers.length;
    const res = await review(member, '/family/scan', { rev: revBefore, source: OWNER, mode: 'full' });
    assert.equal(res.status, 200);
    const complete = await waitReady();
    assert.equal(complete.json.mode, 'full');
    assert.equal(clipUsers.length, lastCalls + 1);
    assert.deepEqual(complete.json.items.map(x => x.id).sort(), [P1, P2, P4].sort());
    status = complete;
  }
  clipMode = 'empty';
  assert.deepEqual(violations, []);
  assert.equal((await review(member, '/family/scan', { rev: revBefore, source: OWNER, mode: 'invalid' })).status, 400);
  ok('CLIP 仅重排本人候选，截断不漏图，异常、格式错误、超时和预览崩溃自动回退');
  const beforeReuse = thumbRequests.length;
  const [snapshotName] = fs.readdirSync(cacheDir);
  const snapshotFile = path.join(cacheDir, snapshotName);
  const savedText = fs.readFileSync(snapshotFile, 'utf8');
  const saved = JSON.parse(savedText);
  assert.equal(saved.status, 'ready');
  assert.ok(saved.scannedAt && saved.configFingerprint && saved.userId);
  assert.deepEqual(saved.scope.albums, [PET_A]);
  assert.ok(!savedText.includes(memberKey) && !savedText.includes(ownerKey));
  assertNoPrivate(savedText, '成员扫描快照');
  await ctx.restartHub();
  assert.equal((await review(owner, `/family/status?source=${OWNER}`)).json.state, 'idle');
  assert.equal((await review(owner, '/family/decide', { source: OWNER, ticket: status.json.items[0].ticket, action: 'add' })).status, 409);
  assert.deepEqual((await waitReady()).json.items, status.json.items);
  await auto();
  assert.equal((await waitReady()).json.jobId, status.json.jobId);
  assert.equal(thumbRequests.length, beforeReuse, '重启后复用非空缓存，不读缩略图');
  const forced = await member('/api/family/photos/recommendations?force=1');
  assert.equal(forced.status, 200);
  const refreshed = await waitReady();
  assert.notEqual(refreshed.json.jobId, status.json.jobId);
  assert.ok(thumbRequests.length > beforeReuse);
  ok('首次自动扫描、并发防重、重启恢复、跨账号隔离和手动刷新');

  fs.writeFileSync(snapshotFile, JSON.stringify({ ...saved, scannedAt: Date.now() - 7 * 3600000 }));
  await ctx.restartHub();
  assert.equal(fs.existsSync(snapshotFile), false, '过期快照启动即清理');
  assert.equal((await review(member, '/family/status')).json.state, 'idle');
  await auto();
  const renewed = await waitReady();
  assert.notEqual(renewed.json.jobId, refreshed.json.jobId);
  // 私有侧配置变化不得通过成员任务失效泄露给成员（jobId、票据与缩略图读取次数均不变）
  const thumbsBeforePrivateEdit = thumbRequests.length;
  const revised = await review(owner, '/pets', { albums: [PET_A, PET_D], rev: setSingle.json.pair.rev }, 'PUT');
  setSingle.json.pair.rev = revised.json.pair.rev;
  await auto();
  status = await waitReady();
  assert.equal(status.json.jobId, renewed.json.jobId, '所有者只改未共享相册时，成员任务不换代、无私有配置侧信道');
  assert.equal(thumbRequests.length, thumbsBeforePrivateEdit, '私有侧修改不触发成员重扫');
  // 篡改磁盘快照中的相册显示名后重启：状态接口必须返回实时授权结果中的真实名称
  const beforeTamper = JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
  beforeTamper.albums[0].name = 'Tampered Disk Name';
  fs.writeFileSync(snapshotFile, JSON.stringify(beforeTamper));
  await ctx.restartHub();
  const liveAfterRestart = await waitReady();
  assert.equal(liveAfterRestart.json.albums[0].name, 'Pet A', '状态展示必须以实时授权结果为准');
  // 可见共享相册名变化才属于成员可见变化：触发指纹失效并自动重扫
  albums.get(PET_A).name = 'Pet A Renamed';
  await auto();
  status = await waitReady();
  assert.notEqual(status.json.jobId, renewed.json.jobId, '可见共享相册变化后指纹失效并重扫');
  albums.get(PET_A).name = 'Pet A';
  await auto();
  status = await waitReady();
  ok('TTL 清理、私有配置零侧信道、实时元数据投影与可见变更重扫');

  // P1：扫描完成后撤销共享 → 旧任务、磁盘快照与隔离特征目录立即作废（不等 6 小时）
  const memberFeatureRoot = path.join(featureBaseDir, reviewMod.featureUserDir(saved.userId));
  const memberFeatureDir = path.join(memberFeatureRoot, reviewMod.featureKey(saved.userId, saved.owner, 'family', saved.binding, OWNER, [PET_A]));
  assert.equal(fs.existsSync(memberFeatureDir), true, '共享扫描应写入按用户、来源、绑定与相册集合隔离的特征目录');
  albums.get(PET_A).members.delete(MEMBER);
  const revokedStatus = await review(member, '/family/status');
  assert.equal(revokedStatus.status, 403, revokedStatus.text);
  assertNoPrivate(revokedStatus.text, '撤销后的状态');
  assert.equal(fs.existsSync(snapshotFile), false, '撤销共享后磁盘快照立即删除');
  assert.equal(fs.existsSync(memberFeatureDir), false, '撤销共享后隔离特征目录立即回收');
  assert.equal((await review(member, '/family/status')).json.state, 'idle', '旧任务已删除');
  const staleDecide = await review(member, '/family/decide', { ticket: status.json.items[0].ticket, action: 'add' });
  assert.notEqual(staleDecide.status, 200, '旧建议不能再提交');
  assert.ok(!albums.get(PET_A).assets.has(status.json.items[0].id));
  albums.get(PET_A).members.set(MEMBER, 'editor');
  ok('撤权即时失效：扫描结果在撤销共享后立即作废，旧建议无法提交');

  // P1：扫描进行中撤销共享 → 停止识别进程、废弃任务，恢复后需重新扫描
  mv = await review(member, '');
  let arrived;
  const arrivedP = new Promise((res) => { arrived = res; });
  let release;
  thumbHold = { arrived, wait: new Promise((res) => { release = res; }) };
  assert.equal((await review(member, '/family/scan', { rev: mv.json.shared[0].rev, source: OWNER })).status, 200);
  await arrivedP;
  albums.get(PET_A).members.delete(MEMBER);
  const midStatus = await review(member, '/family/status');
  assert.equal(midStatus.status, 403, midStatus.text);
  thumbHold = null;
  release();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((await review(member, '/family/status')).json.state, 'idle', '扫描中撤销后任务作废、不会续跑出结果');
  albums.get(PET_A).members.set(MEMBER, 'editor');
  mv = await review(member, '');
  assert.equal((await review(member, '/family/scan', { rev: mv.json.shared[0].rev, source: OWNER })).status, 200);
  status = await waitReady();
  ok('撤权即时失效：扫描中撤销共享会停止识别进程并废弃任务，恢复后重新扫描');
  // 无人查询状态时：扫描自身在发布结果前核验范围；重新发起扫描遇到 403 也会作废旧任务，不留 scanning 僵尸态
  {
    let arrived2;
    const arrived2P = new Promise((res) => { arrived2 = res; });
    let release2;
    thumbHold = { arrived: arrived2, wait: new Promise((res) => { release2 = res; }) };
    mv = await review(member, '');
    const rev2 = mv.json.shared[0].rev;
    assert.equal((await review(member, '/family/scan', { rev: rev2, source: OWNER })).status, 200);
    await arrived2P;
    albums.get(PET_A).members.delete(MEMBER);
    const rescan = await review(member, '/family/scan', { rev: rev2, source: OWNER });
    assert.equal(rescan.status, 403, rescan.text);
    thumbHold = null;
    release2();
    await new Promise((r) => setTimeout(r, 200));
    albums.get(PET_A).members.set(MEMBER, 'editor');
    assert.equal((await review(member, '/family/status')).json.state, 'idle', '重新扫描遇到 403 时旧任务已作废（恢复共享后也不会复活）');
    let arrived3;
    const arrived3P = new Promise((res) => { arrived3 = res; });
    let release3;
    thumbHold = { arrived: arrived3, wait: new Promise((res) => { release3 = res; }) };
    assert.equal((await review(member, '/family/scan', { rev: rev2, source: OWNER })).status, 200);
    await arrived3P;
    albums.get(PET_A).members.delete(MEMBER);
    thumbHold = null;
    release3();
    await new Promise((r) => setTimeout(r, 400));
    albums.get(PET_A).members.set(MEMBER, 'editor');
    const after3 = await review(member, '/family/status');
    assert.ok(['idle', 'error'].includes(after3.json.state) && !(after3.json.items || []).length, '扫描自身在发布结果前核验，撤销期间不产出建议');
    mv = await review(member, '');
    assert.equal((await review(member, '/family/scan', { rev: mv.json.shared[0].rev, source: OWNER })).status, 200);
    status = await waitReady();
  }
  ok('撤权即时失效：重新扫描 403 与发布前核验都会作废旧任务，不留 scanning 僵尸态');

  // 没有重新打开探索，也没有先触发自动扫描：直接拿原页面票据复核。
  async function staleTickets(who, kind, ready) {
    const album = albums.get(PET_A);
    const before = albumWrites;
    for (const op of ['status', 'decide', 'batch-decide']) {
      const { ticket } = ready.json.items[0];
      const decision = { ticket, action: 'add' };
      const original = album.assets;
      if (op === 'status') album.assets = new Set();
      if (op === 'decide') {
        await ctx.restartHub();
        album.assets = new Set([...original].slice(1));
      }
      if (op === 'batch-decide') {
        // 首次核验通过后、发 PUT 前，参考集变化但计数不变。
        onMembership = () => { album.updatedAt = randomUUID(); };
      }
      const body = op === 'status' ? undefined : op === 'decide' ? decision : { decisions: [decision] };
      const stale = await review(who, `/${kind}/${op}`, body);
      assert.equal(stale.status, 409, `${kind}/${op} 必须拒绝失效参考`);
      assert.match(stale.json.message, /参考相册/);
      assert.equal(stale.json.items, undefined);
      assert.equal(onMembership, null);
      assert.equal(albumWrites, before, '过期票据不得触及远端写入');
      album.assets = original;
      await ctx.restartHub();
      assert.equal((await review(who, `/${kind}/status`)).json.state, 'idle', '失效快照不得复活');
      await review(who, '?auto=1');
      ready = await waitReady(who, kind);
    }
    ok(`${kind} 清空参考、重启后撤图、批量首写前同数量换版均废弃票据`);
    return ready;
  }
  status = await staleTickets(member, 'family', status);

  const refsDir = path.join(memberFeatureDir, 'shared-refs');
  const reference = albums.get(PET_A);
  const ownFiles = [P1, P2, P3, P4].flatMap(id => [`asset-v1-${id}`, `${id}.npz`]);
  for (const name of [`asset-v1-${petA[0]}`, `${petA[0]}.npz`, 'decisions-v1.json']) {
    assert.ok(fs.existsSync(path.join(refsDir, name)));
  }
  const beforeStatus = thumbRequests.length;
  reference.assets.delete(petA[0]);
  assert.equal((await review(member, '/family/status')).status, 409);
  assert.equal(fs.existsSync(refsDir), false, '409 当场清理共享参考和判定');
  await ctx.restartHub();
  assert.equal((await review(member, '/family/status')).json.state, 'idle');
  assert.equal(thumbRequests.length, beforeStatus);
  assert.deepEqual(fs.readdirSync(memberFeatureDir).sort(), ownFiles.sort());
  for (const name of ownFiles) assert.equal(fs.readFileSync(path.join(memberFeatureDir, name), 'utf8'), 'ok');
  reference.assets.add(petA[0]);
  ok('共享撤图仅请求状态后重启：参考和判定已清，本人图库（含已入册图）原样保留');

  for (const op of ['decide', 'batch-decide']) {
    const extra = addAsset(MEMBER, '2026-05-09');
    const replacement = addAsset(OWNER, '2026-01-25');
    await auto(true);
    const ready = await waitReady();
    const decision = { ticket: ready.json.items.find(x => x.id === extra).ticket, action: 'add' };
    const second = ready.json.items.find(x => x.id === P2);
    await ctx.restartHub(); // 写入前也要能从持久化基线精确核对。
    const before = albumWrites;
    onAdded = al => { al.assets.delete(petA[0]); al.assets.add(replacement); };
    const result = await review(member, `/family/${op}`, op === 'decide' ? decision : { decisions: [decision] });
    assert.equal(result.status, 200, result.text);
    assert.equal(result.json.ok, true);
    if (op === 'batch-decide') assert.equal(result.json.applied, 1);
    assert.equal(result.json.rescanRequired, true);
    assert.ok(reference.assets.has(extra));
    assert.equal(fs.existsSync(snapshotFile), false);
    assert.equal(fs.existsSync(refsDir), false);
    await ctx.restartHub();
    assert.equal((await review(member, '/family/decide', {ticket:second.ticket, action:'add'})).status, 409);
    assert.equal(albumWrites, before + 1);
    reference.assets.delete(extra); reference.assets.delete(replacement); reference.assets.add(petA[0]);
    assets.delete(extra); assets.delete(replacement);
  }
  ok('单笔和批量写入期间等量替换参考：保留已确认回执，重启后拒绝第二张旧票');

  const negative = addAsset(MEMBER, '2026-05-11');
  await auto(true);
  const beforeNegative = await waitReady();
  const negativeTicket = beforeNegative.json.items.find(x => x.id === negative).ticket;
  assert.equal((await review(member, '/family/decide', {ticket:negativeTicket, action:'neither'})).status, 200);
  await ctx.restartHub();
  await auto();
  status = await waitReady();
  assert.notEqual(status.json.jobId, beforeNegative.json.jobId);
  assets.delete(negative);
  ok('单独负反馈持久化后立即跳过五分钟节流');

  // 批次卡片（PR #4）：同一批内加入 / 保留现状 / 都不是
  const batch = status.json.activeBatch;
  assert.ok(batch && batch.to === PET_A && batch.action === 'add' && batch.count === 3, '单本共享的建议按批次呈现');
  assertNoPrivate(JSON.stringify(status.json.batches), '批次摘要');
  const choice = { [P1]: 'add', [P2]: 'keep', [P4]: 'neither' };
  const batchDone = await review(member, '/family/batch-decide', { batchId: batch.id, batchSize: 24, requestId: 'family-single-1',
    decisions: batch.items.map((x) => ({ ticket: x.ticket, action: choice[x.id] })) });
  assert.equal(batchDone.status, 200, batchDone.text);
  assert.deepEqual([batchDone.json.applied, batchDone.json.kept, batchDone.json.neither], [1, 1, 1]);
  assert.ok(albums.get(PET_A).assets.has(P1));
  assert.ok(!albums.get(PET_A).assets.has(P2) && !albums.get(PET_A).assets.has(P4));
  assert.ok(!albums.get(PET_D).assets.has(P1));
  ok('单本共享确认（批次）：成员照片加入 Pet A 并核实，保留/都不是只记反馈，从不触及 Private Pet B');

  assert.deepEqual(JSON.parse(fs.readFileSync(snapshotFile, 'utf8')).items, []);
  await ctx.restartHub();
  assert.equal((await waitReady()).json.jobId, status.json.jobId, '本批写入后的新参考版本应持久化');
  await auto();
  const recalibrated = await waitReady();
  assert.notEqual(recalibrated.json.jobId, status.json.jobId, '加入参考相册后自动重新比对');
  assert.deepEqual(recalibrated.json.items, []);
  await ctx.restartHub();
  await auto();
  assert.equal((await waitReady()).json.jobId, recalibrated.json.jobId, '参考已同步后重启不重复扫描');
  await auto(true);
  const empty = await waitReady();
  assert.deepEqual(empty.json.items, [], '强制重扫也不再返回已处理候选');
  assert.notEqual(empty.json.jobId, recalibrated.json.jobId);
  await auto();
  assert.equal((await waitReady()).json.jobId, empty.json.jobId, '完整扫描确认零结果后不空转');
  ok('批次反馈原子落盘、零结果持久化和强刷去重');

  // 两本都共享时：两本都参与识别并互相区分
  const setAB = await review(owner, '/pets', { albums: [PET_A, PET_B], rev: setSingle.json.pair.rev }, 'PUT');
  assert.equal(setAB.status, 200, setAB.text);
  mv = await review(member, '');
  assert.equal(mv.json.shared.length, 1);
  assert.deepEqual(mv.json.shared[0].albums.map((a) => a.name).sort(), ['Pet A', 'Pet B']);
  assert.equal((await review(member, '/family', { albums: [PET_A, PET_B] }, 'PUT')).status, 400, '成员不能修改他人的宠物设置');
  thumbRequests.length = 0;
  violations.length = 0;
  const memberRec = await member('/api/family/photos/recommendations');
  assert.ok(!memberRec.json.addToExisting.some((x) => [PET_A, PET_B].includes(x.albumId)), '共享宠物相册交给身份整理');
  ok('两本均共享：成员可见两本，设置只读，普通推荐不再重复处理');

  status = await waitReady();
  assert.notEqual(status.json.jobId, empty.json.jobId, '共享集合变化后自动更新');
  assertNoPrivate(status.text, '宠物扫描结果');
  // 服务端按相册 ID 排序两本相册；模拟进程按拍摄日奇偶给出第 0/1 本。
  const [first, second] = [PET_A, PET_B].sort();
  assert.deepEqual(status.json.items.map((x) => [x.id, x.to, x.action]).sort(), [[P2, first, 'add'], [P4, second, 'add']].sort());
  assert.equal(status.json.counts.fix, 0, '成员不对他人照片给出纠错');
  thumbSet = new Set(thumbRequests);
  for (const id of [...petC, ...petD, ...privateTripAssets]) assert.ok(!thumbSet.has(id), '未参与或未共享相册的样本不得读取');
  for (const id of [...petA.slice(0, 3), ...petB.slice(0, 3), P2, P4]) assert.ok(thumbSet.has(id));
  assert.deepEqual(violations, []);
  ok('两本均共享：两本互相区分，成员照片推荐加入对应的已有共享宠物相册');

  // P 已核验记账；在读取 Q 详情时修改参考册，覆盖下一写入组和纯反馈两条路径。
  for (const action of ['add', 'keep']) {
    const extra = addAsset(MEMBER, '2026-05-09');
    await auto(true);
    const ready = await waitReady();
    const p = ready.json.items.find(x => x.id === extra);
    const q = ready.json.items.find(x => x.id === P2);
    assert.notEqual(p.to, q.to);
    const before = albumWrites;
    onAdded = al => { onDetail = id => { assert.equal(id, P2); al.updatedAt = randomUUID(); }; };
    const result = await review(member, '/family/batch-decide', { decisions: [
      {ticket:p.ticket, action:'add'}, {ticket:q.ticket, action},
    ] });
    assert.equal(result.status, 200, result.text);
    const {ok, partial, applied, kept, rescanRequired, failed} = result.json;
    assert.deepEqual([ok, partial, applied, kept, rescanRequired], [true, true, 1, 0, true]);
    assert.deepEqual(failed.map(x => x.ticket), [q.ticket]);
    assert.ok(albums.get(p.to).assets.has(extra));
    assert.equal((await review(member, '/family/decide', {ticket:q.ticket, action:'add'})).status, 409);
    assert.equal(albumWrites, before + 1);
    albums.get(p.to).assets.delete(extra);
    assets.delete(extra);
  }
  ok('批内首组已完成，后续写入或反馈前参考换版：保留一笔回执并拒绝其余旧票');
  await auto(true);
  status = await waitReady();
  const item = status.json.items.find((x) => x.id === P4);
  const decided = await review(member, '/family/decide', { ticket: item.ticket, action: 'add' });
  assert.equal(decided.status, 200, decided.text);
  assert.ok(albums.get(item.to).assets.has(P4));
  await ctx.restartHub();
  assert.deepEqual((await waitReady()).json.items.map(x => x.id), [P2], '单张采纳后重启只剩未处理的候选');
  const other = status.json.items.find((x) => x.id === P2);
  albums.get(other.to).members.set(MEMBER, 'viewer');
  const viewOnly = await review(member, '/family/decide', { ticket: other.ticket, action: 'add' });
  assert.equal(viewOnly.status, 403, viewOnly.text);
  assert.ok(!albums.get(other.to).assets.has(P2));
  ok('家庭宠物确认：加入共享宠物相册并核实；权限降为查看后拒绝写入');

  thumbRequests.length = 0;
  await auto();
  const mixed = await waitReady();
  assert.deepEqual(mixed.json.albums.map(a => a.id), [item.to]);
  assert.ok(!thumbRequests.some(id => (other.to === PET_A ? petA : petB).includes(id)), '只读相册不作为模型参考');
  assert.ok(mixed.json.items.every(x => x.to === item.to && assets.get(x.id).ownerId === MEMBER));
  ok('混合权限仅使用可编辑相册的参考照片和本人候选');

  // 主账号取消其中一本的共享：成员只剩另一本；两本都取消后整对消失
  albums.get(other.to).members.delete(MEMBER);
  mv = await review(member, '');
  assert.deepEqual(mv.json.shared.map((p) => p.albums.map((a) => a.id)), [[item.to]]);
  assert.ok(!mv.text.includes(other.to), '取消共享的相册 ID 不再返回');
  albums.get(item.to).members.delete(MEMBER);
  mv = await review(member, '');
  assert.deepEqual(mv.json.shared, []);
  const gone = await review(member, '/family/scan', { rev: setAB.json.pair.rev, source: OWNER });
  assert.equal(gone.status, 403, '无共享相册时不能扫描');
  ok('撤销共享：按单本即时生效，全部取消后成员看不到、也无法使用');

  const ownPhoto = addAsset(OWNER, '2026-05-10');
  await review(owner, '?auto=1');
  const ownPet = await waitReady(owner, 'pets');
  assert.deepEqual(ownPet.json.items.map(x => x.id), [ownPhoto]);
  for (const name of ['worker.py', 'recognition.py', 'features.py']) {
    fs.utimesSync(path.join(petDir, name), 1700000000, 1700000000);
  }
  await ctx.restartHub();
  assert.equal((await review(owner, '/pets/status')).json.jobId, ownPet.json.jobId, '仅解包脚本后重启仍复用快照');
  fs.appendFileSync(path.join(petDir, 'features.py'), '\n# changed');
  assert.equal((await review(owner, '/pets/status')).json.state, 'idle', '脚本内容变更立即废弃快照');
  await review(owner, '?auto=1&force=1');
  const ownRefresh = await waitReady(owner, 'pets');
  assert.notEqual(ownRefresh.json.jobId, ownPet.json.jobId);
  assert.deepEqual(ownRefresh.json.items.map(x => x.id), [ownPhoto]);
  assert.equal((await review(member, '/pets/status')).json.state, 'idle');
  const currentOwn = await staleTickets(owner, 'pets', ownRefresh);
  albums.get(PET_A).assets.delete(petA[0]);
  assert.equal((await owner('/api/family/photos/recommendations')).status, 200);
  const legacyOwn = await waitReady(owner, 'pets');
  assert.notEqual(legacyOwn.json.jobId, currentOwn.json.jobId, '旧推荐入口也须跳过五分钟内的过期参考');
  albums.get(PET_A).assets.add(petA[0]);
  ok('旧推荐入口对本人宠物相册实时核对参考版本');
  fs.appendFileSync(path.join(petDir, 'yolov10n', 'onnx', 'model.onnx'), 'v2');
  assert.equal((await review(owner, '/pets/status')).json.state, 'idle', '模型替换后立即废弃旧快照');
  await review(owner, '?auto=1');
  assert.notEqual((await waitReady(owner, 'pets')).json.jobId, ownRefresh.json.jobId);
  ok('主账号宠物建议自动生成、重启恢复、模型变更失效、强刷后仍可见且成员读不到');

  // 多来源省略 source 保护（409 不误停其他来源）与同源两本变一本/整源撤销/解绑的特征清理
  const OWNER2 = 'immich-u-3';
  const PET_F = addAlbum('Pet F', OWNER2, 'editor', days('2026-01-15', 16).map((d) => addAsset(OWNER2, d)));
  albums.get(PET_A).members.set(MEMBER, 'editor');
  albums.get(PET_B).members.set(MEMBER, 'editor');
  // 双册共享时模型认出两只同框：不得崩溃，也不得把合照建议加入任一单宠相册。
  const groupShot = addAsset(MEMBER, '2026-05-13');
  {
    const db = new DatabaseSync(ctx.hubDbPath);
    db.prepare('INSERT OR REPLACE INTO subject_pairs (owner,kind,rev,settings) VALUES (?,?,?,?)')
      .run(OWNER2, 'pets', randomUUID(), JSON.stringify({ albums: [PET_F, randomUUID()] }));
    db.close();
  }
  await auto();
  const s1 = await (async () => {
    for (let i = 0; i < 200; i++) {
      const r = await review(member, `/family/status?source=${OWNER}`);
      if (r.json.state !== 'scanning') return r;
      await new Promise((res) => setTimeout(res, 25));
    }
    throw new Error('owner1 scan timeout');
  })();
  const s2 = await (async () => {
    for (let i = 0; i < 200; i++) {
      const r = await review(member, `/family/status?source=${OWNER2}`);
      if (r.json.state !== 'scanning') return r;
      await new Promise((res) => setTimeout(res, 25));
    }
    throw new Error('owner2 scan timeout');
  })();
  assert.equal(s1.json.state, 'ready', JSON.stringify(s1.json));
  assert.equal(s2.json.state, 'ready');
  assert.ok(!s1.json.items.some((x) => x.id === groupShot), '同框照片不进入家人共享的单宠相册');
  ok('家人共享双册同框：扫描不崩溃，合照不建议加入单宠相册');
  assert.equal((await review(member, '/family/status')).status, 409, '多来源省略 source 必须拒绝猜测');
  assert.equal((await review(member, '/family/stop', {}, 'POST')).status, 409, '多来源无 source 停止必须返回 409');
  assert.equal((await review(member, `/family/status?source=${OWNER}`)).json.jobId, s1.json.jobId, '来源 A 任务未受影响');
  assert.equal((await review(member, `/family/status?source=${OWNER2}`)).json.jobId, s2.json.jobId, '来源 B 任务未受影响');
  // 即使来源 A 任务已过期不在内存中，只要实时仍有两个可编辑来源，省略 source 仍必须返回 409 且不误触来源 B
  const snapAFile = path.join(cacheDir, `${reviewMod.jobKey(saved.userId, saved.owner, 'family', OWNER)}.json`);
  const snapAData = JSON.parse(fs.readFileSync(snapAFile, 'utf8'));
  fs.writeFileSync(snapAFile, JSON.stringify({ ...snapAData, scannedAt: Date.now() - 7 * 3600000 }));
  await ctx.restartHub();
  assert.equal((await review(member, `/family/status?source=${OWNER}`)).json.state, 'idle', '来源 A 已过期清理');
  assert.equal((await review(member, `/family/status?source=${OWNER2}`)).json.jobId, s2.json.jobId, '来源 B 仍在内存中');
  assert.equal((await review(member, '/family/status')).status, 409, '仅剩 1 个内存任务但有 2 个实时来源时仍不得猜测');
  assert.equal((await review(member, '/family/stop', {}, 'POST')).status, 409, '仅剩 1 个内存任务但有 2 个实时来源时无 source 停止仍返 409');
  ok('多来源省略 source（含单任务过期仅剩另一任务场景）均返回 409，绝不误停其他家人任务');

  // 关键回归 1：同一来源原共享两本相册，任务过期重启后仅撤销其中一本（PET_B）→ 旧双册特征目录必须删除，保留的 PET_A 仍能重扫出结果，来源 B 不受影响
  const memberFeatureDirAB = path.join(memberFeatureRoot, reviewMod.featureKey(saved.userId, saved.owner, 'family', saved.binding, OWNER, [PET_A, PET_B]));
  const memberFeatureDirB = path.join(memberFeatureRoot, reviewMod.featureKey(saved.userId, saved.owner, 'family', saved.binding, OWNER2, [PET_F]));
  assert.equal(fs.existsSync(memberFeatureDirAB), true, '撤销 PET_B 前双册特征目录在磁盘');
  assert.equal(fs.existsSync(memberFeatureDirB), true, '来源 B 特征目录在磁盘');
  albums.get(PET_B).members.delete(MEMBER);
  await auto();
  const s1AfterPartial = await (async () => {
    for (let i = 0; i < 200; i++) {
      const r = await review(member, `/family/status?source=${OWNER}`);
      if (r.json.state !== 'scanning') return r;
      await new Promise((res) => setTimeout(res, 25));
    }
    throw new Error('owner1 partial rescan timeout');
  })();
  assert.equal(s1AfterPartial.json.state, 'ready');
  assert.deepEqual(s1AfterPartial.json.albums.map((a) => a.id), [PET_A], '保留的 PET_A 仍可正常生成建议');
  assert.equal(fs.existsSync(memberFeatureDirAB), false, '同源两本变一本后旧双册特征目录必须立即回收');
  assert.equal(fs.existsSync(memberFeatureDir), true, '保留的 PET_A 使用全新单册特征目录');
  assert.equal(fs.existsSync(memberFeatureDirB), true, '独立来源 B 特征目录不受影响');
  assert.equal((await review(member, `/family/status?source=${OWNER2}`)).json.jobId, s2.json.jobId, '来源 B 任务保持完好');
  ok('过期重启后同源两本变一本：旧双册特征目录回收、保留相册重扫正常、来源 B 不受影响');

  // 关键回归 2：任务过期重启后内存中已无来源 A，所有者撤销整个来源 A（不解绑）再打开探索 → A 的特征目录必须回收，B 的不受影响
  const snapA2Data = JSON.parse(fs.readFileSync(snapAFile, 'utf8'));
  fs.writeFileSync(snapAFile, JSON.stringify({ ...snapA2Data, scannedAt: Date.now() - 7 * 3600000 }));
  await ctx.restartHub();
  assert.equal(fs.existsSync(memberFeatureDir), true, '撤销 A 前来源 A 特征目录仍在磁盘');
  albums.get(PET_A).members.delete(MEMBER);
  await auto();
  assert.equal(fs.existsSync(memberFeatureDir), false, '任务过期后再撤销整个来源（不解绑）必须回收来源 A 特征目录');
  assert.equal(fs.existsSync(memberFeatureDirB), true, '仍获授权的来源 B 特征目录不受影响');
  assert.equal((await review(member, `/family/status?source=${OWNER2}`)).json.jobId, s2.json.jobId, '来源 B 任务保持完好');
  ok('过期重启后仅撤销来源 A（不解绑）：A 特征目录回收、B 特征目录与任务不受影响');

  // 模拟「扫描完成 → 全部快照 TTL 过期（内存中已无该用户任务） → 解绑 Immich」：仍必须彻底回收该用户的特征目录
  const snapBFile = path.join(cacheDir, `${reviewMod.jobKey(saved.userId, saved.owner, 'family', OWNER2)}.json`);
  const snapBData = JSON.parse(fs.readFileSync(snapBFile, 'utf8'));
  fs.writeFileSync(snapBFile, JSON.stringify({ ...snapBData, scannedAt: Date.now() - 7 * 3600000 }));
  await ctx.restartHub();
  assert.equal(fs.existsSync(memberFeatureRoot), true, 'TTL 过期重启后解绑前特征目录尚在磁盘');
  const unbindRes = await member('/api/family/photos/binding', null, 'DELETE');
  assert.equal(unbindRes.status, 200, unbindRes.text);
  const remainingSnapshots = fs.readdirSync(cacheDir).map((f) => JSON.parse(fs.readFileSync(path.join(cacheDir, f), 'utf8')));
  assert.equal(remainingSnapshots.some((j) => j.userId === saved.userId), false, '解绑后成员磁盘快照必须立即清空');
  assert.equal(fs.existsSync(memberFeatureRoot), false, '即使任务已过期不在内存，解绑后成员特征根目录仍必须彻底清空');
  ok('扫描完成 → TTL 过期 → 解绑 Immich 彻底清理持久卷快照与特征根目录');

  console.log(`PASS 家庭共享推荐与识别（${passed} 项）`);
} finally {
  if (ctx) await ctx.stop();
  upstream.closeAllConnections();
  upstream.close();
  fs.rmSync(petDir, { recursive: true, force: true });
}
