// 统一相册智能规则：旧版宠物/人物相册对幂等迁移、反馈保留、多选宠物与人物（合集/合照）、
// 宠物档案维护、识别后自动加入，以及宠物/人物相册的规则不再被 409 拒绝。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startFixtureServer } from './fixture-server.mjs';
import review from '../family-hub/album-review.js';

let passed = 0;
const ok = (name) => { passed++; console.log(`  [PASS] ${name}`); };
const OWNER = 'immich-u-1';

// === 1. 迁移：subject_pairs → photo_pet_profiles + photo_album_smart_rules（幂等、保留旧表与反馈） ===
{
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE immich_backup_keys (pingvin_user_id TEXT, immich_user_id TEXT);
    CREATE TABLE photo_album_smart_rules (user_id TEXT NOT NULL, album_id TEXT NOT NULL, match_mode TEXT NOT NULL DEFAULT 'auto',
      keywords TEXT NOT NULL DEFAULT '', auto_add INTEGER NOT NULL DEFAULT 1, max_visual_items INTEGER NOT NULL DEFAULT 24,
      updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, album_id));
    CREATE TABLE subject_pairs (owner TEXT NOT NULL, kind TEXT NOT NULL, rev TEXT NOT NULL, settings TEXT NOT NULL, PRIMARY KEY(owner, kind));
    CREATE TABLE subject_feedback (owner TEXT NOT NULL, pair TEXT NOT NULL, asset TEXT NOT NULL, choice TEXT NOT NULL, PRIMARY KEY(owner,pair,asset));`);
  const [curry, orange, pa, pb, alb1, alb2, x1, x2, x3] = Array.from({ length: 9 }, () => randomUUID());
  const [catA, catB] = [curry, orange].sort();
  db.prepare('INSERT INTO immich_backup_keys VALUES (?, ?)').run('account-1', OWNER);
  db.prepare('INSERT INTO immich_backup_keys VALUES (?, ?)').run('account-alias', OWNER);
  db.prepare('INSERT INTO photo_album_smart_rules (user_id, album_id, match_mode, keywords, auto_add, max_visual_items, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('account-1', catA, 'visual', 'orange cat', 1, 48, 1);
  db.prepare('INSERT INTO subject_pairs VALUES (?, ?, ?, ?)').run(OWNER, 'pets', 'rev-pets', JSON.stringify({ albums: [catA, catB], people: [] }));
  db.prepare('INSERT INTO subject_pairs VALUES (?, ?, ?, ?)').run(OWNER, 'people', 'rev-people', JSON.stringify({ albums: [alb1, alb2], people: [pa, pb] }));
  const legacyPets = JSON.stringify(['pets', [catA, catB], []]);
  const legacyPeople = JSON.stringify(['people', [alb1, alb2], [pa, pb]]);
  const fb = db.prepare('INSERT INTO subject_feedback VALUES (?, ?, ?, ?)');
  fb.run(OWNER, legacyPets, x1, catA);
  fb.run(OWNER, legacyPets, x2, 'neither');
  fb.run(OWNER, legacyPets, x3, 'keep');
  fb.run(OWNER, legacyPeople, x1, alb2);

  assert.equal(review.init(db), 2, '首次启动迁移两组旧设置');
  const pets = review.petProfiles(db, OWNER);
  assert.deepEqual(pets.map((p) => p.refAlbumId).sort(), [catA, catB]);
  assert.ok(pets.every((p) => p.name === '' && p.samples.length === 0), '名字在首次读取相册时由相册名补齐');
  const rules = db.prepare('SELECT * FROM photo_album_smart_rules WHERE owner=? ORDER BY album_id, user_id').all(OWNER);
  assert.equal(rules.length, 8, '每本相册为同一图库的两个登录别名各写一行');
  assert.ok(rules.every((r) => r.require_confirm === 1 && r.auto_add === 0 && r.multi_match === 'any'), '迁移后默认仍需确认');
  const petRule = rules.find((r) => r.album_id === catA && r.user_id === 'account-1');
  assert.equal(petRule.match_mode, 'pets');
  assert.deepEqual(JSON.parse(petRule.pet_ids), [review.legacyPetId(OWNER, catA)]);
  const personRule = rules.find((r) => r.album_id === alb2 && r.user_id === 'account-alias');
  assert.deepEqual(JSON.parse(personRule.person_ids), [pb]);
  const lanes = review.pairs(db, OWNER);
  const petsLane = lanes.find((p) => p.kind === 'pets');
  assert.deepEqual(petsLane.albums, [catA, catB]);
  assert.deepEqual(petsLane.anchor, [catA, catB], '特征目录沿用旧相册对，不触发全库重新提取');
  assert.deepEqual(petsLane.watch, [catA, catB]);
  assert.deepEqual(lanes.find((p) => p.kind === 'people').people, [pa, pb].sort());
  const feedbackOf = (kind) => new Map(db.prepare('SELECT asset, choice FROM photo_subject_feedback WHERE owner=? AND kind=?').all(OWNER, kind).map((r) => [r.asset, r.choice]));
  // 人工确认按稳定宠物身份保存，不再存相册 ID（改规则后不会被解释成另一只宠物）。
  assert.deepEqual([...feedbackOf('pets')].sort(), [[x1, `pet:${review.legacyPetId(OWNER, catA)}`], [x2, 'neither'], [x3, 'keep']].sort());
  assert.deepEqual([...feedbackOf('people')], [], '人物入册确认不混进身份判定');
  assert.deepEqual(db.prepare("SELECT asset, album, choice FROM photo_subject_album_decisions WHERE owner=? AND kind='people'").all(OWNER).map((r) => [r.asset, r.album, r.choice]), [[x1, alb2, 'added']]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM subject_feedback WHERE pair=?').get(legacyPets).n, 3, '旧反馈行保留');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM subject_pairs').get().n, 2, '旧表保留');
  const prev = JSON.parse(db.prepare("SELECT prev_rules FROM photo_rule_migrations WHERE kind='pets'").get().prev_rules);
  assert.equal(prev[0].keywords, 'orange cat', '被接管前的原规则留档');
  ok('旧版宠物/人物相册对迁移为宠物档案 + 统一规则，反馈与旧表保留');

  // 幂等：再次启动不重复迁移，也不覆盖用户之后的修改。
  db.prepare("UPDATE photo_album_smart_rules SET match_mode='off', pet_ids='[]' WHERE album_id=?").run(catB);
  assert.equal(review.init(db), 0);
  assert.equal(review.petProfiles(db, OWNER).length, 2);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM photo_subject_feedback WHERE kind='pets'").get().n, 3);
  assert.deepEqual(review.pairs(db, OWNER).find((p) => p.kind === 'pets').albums, [catA]);
  assert.deepEqual(review.pairs(db, OWNER).find((p) => p.kind === 'pets').watch, [catA, catB], '未被规则使用的宠物仍参与识别，其参考相册照常读取');
  ok('迁移幂等：重复启动不重复写入，不覆盖用户后续修改');

  // 旧版接口在运行中写入新的一对（回滚后再升级）：读取时补迁移，并替换上一对。
  const catC = randomUUID();
  // 新的一对里改判：x1 由「属于 A」改为「都不是」，x3 用户已在新版里改过（保留现状 → 用户来源），不得被旧数据覆盖。
  db.prepare("UPDATE photo_subject_feedback SET source='user', choice='keep' WHERE asset=?").run(x3);
  const legacyPets2 = JSON.stringify(['pets', [catA, catC].sort(), []]);
  fb.run(OWNER, legacyPets2, x1, 'neither');
  fb.run(OWNER, legacyPets2, x3, catC);
  db.prepare("UPDATE subject_pairs SET rev='rev-pets-2', settings=? WHERE owner=? AND kind='pets'").run(JSON.stringify({ albums: [catA, catC].sort(), people: [] }), OWNER);
  const lazy = review.pairs(db, OWNER).find((p) => p.kind === 'pets');
  assert.deepEqual(lazy.albums, [catA, catC].sort());
  assert.equal(feedbackOf('pets').get(x1), 'neither', '运行时新迁移的改判必须生效，不能沿用旧确认');
  assert.equal(feedbackOf('pets').get(x3), 'keep', '旧数据不得覆盖用户在新版里做的决定');
  // 损坏的旧设置只记一次，不阻断启动。
  db.prepare('INSERT INTO subject_pairs VALUES (?, ?, ?, ?)').run('immich-u-9', 'pets', 'rev-bad', '{bad');
  assert.equal(review.init(db), 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM photo_rule_migrations WHERE owner='immich-u-9'").get().n, 1);
  ok('运行中补迁移旧版新写入；损坏的旧设置只记录不阻断');
  db.close();
}

// === 2. 多选匹配：合集（any）/ 合照（all）与纠错来源限制 ===
{
  const any = { ids: ['a', 'b'], multi: 'any' }, all = { ids: ['a', 'b'], multi: 'all' }, one = { ids: ['a'], multi: 'any' };
  assert.equal(review.ruleMatches(any, 'a'), true);
  assert.equal(review.ruleMatches(all, 'a'), false, '单只照片不满足「同时出现」');
  assert.equal(review.ruleMatches(all, ['a', 'b']), true);
  assert.equal(review.ruleMatches(all, ['a', 'c']), false);
  assert.equal(review.ruleMatches(any, ['b', 'c']), true);
  assert.equal(review.ruleMatches(one, ['a', 'b']), false, '单宠相册不吸收多猫同框照片，保持原精度');
  assert.equal(review.ruleMatches(one, 'a'), true);
  assert.equal(review.ruleMatches(all, new Set(['a', 'b', 'c'])), true);
  assert.equal(review.ruleMatches(all, new Set(['a'])), false);
  assert.equal(review.ruleMatches(any, new Set(['b'])), true);
  // 三本相册：A=单宠甲、B=单宠乙、C=甲乙合集。照片属甲却在 B → 从 B 纠错到 A；在 C 中不算错。
  const [A, B, C] = ['album-a', 'album-b', 'album-c'];
  const present = [new Set(), new Set(['wrong', 'both']), new Set(['inC'])];
  const choices = new Map();
  const items = review.plan(new Map([['wrong', [0, 2]], ['inC', [0, 2]], ['solo', [0]]]), [A, B, C], present, choices, new Set(), null, new Set([0, 1]));
  const byId = (id) => items.filter((x) => x.id === id).map((x) => [x.to, x.action, x.from]);
  assert.deepEqual(byId('wrong'), [[A, 'add', null], [C, 'add', null]], '命中多本相册时不建议移出');
  assert.deepEqual(byId('inC'), [[A, 'add', null]]);
  const fix = review.plan(new Map([['wrong', [0]], ['both', [0]]]), [A, B, C], [new Set(['both']), new Set(['wrong', 'both']), new Set()], choices, new Set(), null, new Set([0, 1]));
  assert.deepEqual(fix.map((x) => [x.id, x.action, x.from]), [['wrong', 'move', B], ['both', 'unlink', B]]);
  const fromGroup = review.plan(new Map([['g', [0]]]), [A, B, C], [new Set(), new Set(), new Set(['g'])], choices, new Set(), null, new Set([0, 1]));
  assert.deepEqual(fromGroup.map((x) => [x.action, x.from]), [['add', null]], '多宠相册不作为纠错来源');
  // 日期原样保留（批次的日期范围依赖它）。
  const dated = review.plan(new Map([['d', [0]]]), [A], [new Set()], choices, new Set(), new Map([['d', { date: '2026-03-10' }]]));
  assert.equal(dated[0].date, '2026-03-10');
  // 同框照片不作为从单宠相册移出的依据。
  const grouped = review.plan(new Map([['g', [2]]]), [A, B, C], [new Set(['g']), new Set(), new Set()], choices, new Set(['g']), null, new Set([0, 1]));
  assert.deepEqual(grouped.map((x) => [x.to, x.action, x.from]), [[C, 'add', null]]);
  ok('多选合集/合照匹配、N 本相册纠错规则、日期保留与同框不移出');
}

// === 2a. 首次补迁移也不覆写用户在新版里保存的规则 ===
{
  const db = new DatabaseSync(':memory:');
  review.init(db);
  const [F, G, P, Q] = Array.from({ length: 4 }, () => randomUUID());
  review.saveRule(db, { userId: 'account-1', owner: OWNER, albumId: F, mode: 'people', personIds: [P, Q], multi: 'all' });
  db.prepare('INSERT INTO subject_pairs (owner, kind, rev, settings) VALUES (?, ?, ?, ?)').run(OWNER, 'people', 'rev-late', JSON.stringify({ albums: [F, G], people: [P, Q] }));
  assert.equal(review.migrateLegacyPairs(db), 1);
  const rows = (album) => db.prepare('SELECT match_mode, person_ids, multi_match, source FROM photo_album_smart_rules WHERE album_id=?').all(album)
    .map((r) => [r.match_mode, JSON.parse(r.person_ids), r.multi_match, r.source]);
  assert.deepEqual(rows(F), [['people', [P, Q], 'all', 'user']], '用户在新版保存的双人合照规则不被首次迁移覆写');
  assert.deepEqual(rows(G).map((r) => r.slice(0, 2)), [['people', [Q]]], '另一本相册照常接管');
  ok('首次补迁移跳过用户已在新版保存规则的相册');
}

// === 2b. 超过 64 本相册不静默截断；规则引用已删除的宠物时整条失效而不是悄悄缩小 ===
{
  const db = new DatabaseSync(':memory:');
  review.init(db);
  const now = Date.now();
  const ins = db.prepare(`INSERT INTO photo_album_smart_rules (user_id, album_id, match_mode, keywords, auto_add, max_visual_items, updated_at, pet_ids, person_ids, multi_match, require_confirm, owner)
    VALUES ('u', ?, ?, '', 0, 48, ?, ?, ?, ?, 1, ?)`);
  const many = Array.from({ length: 65 }, () => randomUUID());
  for (const album of many) ins.run(album, 'people', now, '[]', JSON.stringify([randomUUID()]), 'any', OWNER);
  assert.equal(review.pairs(db, OWNER).find((p) => p.kind === 'people').albums.length, 65, '第 65 本相册也要扫描');
  db.prepare("INSERT INTO photo_pet_profiles (owner, pet_id, name, ref_album_id, sample_asset_ids, updated_at) VALUES (?, 'pet-a', 'A', 'ref', '[]', 1)").run(OWNER);
  const both = randomUUID();
  ins.run(both, 'pets', now, JSON.stringify(['pet-a', 'pet-gone']), '[]', 'all', OWNER);
  assert.equal(review.pairs(db, OWNER).find((p) => p.kind === 'pets'), undefined, '缺宠物的合照规则不得退化成单宠规则');
  for (let i = 0; i < 12; i++) {
    db.prepare("INSERT INTO photo_pet_profiles (owner, pet_id, name, ref_album_id, sample_asset_ids, updated_at) VALUES (?, ?, ?, 'ref', '[]', 1)").run(OWNER, `pet-x${i}`, `X${i}`);
  }
  ins.run(randomUUID(), 'pets', now, JSON.stringify(['pet-a']), '[]', 'any', OWNER);
  assert.equal(review.pairs(db, OWNER).find((p) => p.kind === 'pets').pets.length, 13, '宠物超过 12 只时不得静默只加载前 12 只');
  db.close();
  ok('规则数与宠物数都不静默截断；缺失宠物的规则整条失效');
}

// === 3. HTTP：宠物档案、多选宠物/人物规则、识别后自动加入 ===
const ids = () => randomUUID();
const [CURRY_ALBUM, ORANGE_ALBUM, BEAN_ALBUM, PAIR_ALBUM, ANY_ALBUM, PEOPLE_ALL, PEOPLE_ANY, PLAIN] = Array.from({ length: 8 }, ids);
const [ANY2, PLAIN2, PLAIN3] = Array.from({ length: 3 }, ids);
const LEG = Array.from({ length: 8 }, ids);
const SWAP = Array.from({ length: 16 }, ids);
const KEEP = Array.from({ length: 5 }, ids);
const [pa, pb] = [ids(), ids()].sort();
const curryRefs = Array.from({ length: 6 }, ids), orangeRefs = Array.from({ length: 6 }, ids), beanRefs = Array.from({ length: 5 }, ids);
const [groupShot, currySolo, orangeSolo, beanSolo, faceBoth, faceA, stranger, foreign, groupShot2] = Array.from({ length: 9 }, ids);
let dropFaceAfterScan = false;
const assetReads = new Map();
const albums = new Map([
  [CURRY_ALBUM, { name: '咖喱', ids: new Set(curryRefs) }],
  [ORANGE_ALBUM, { name: '小橘', ids: new Set(orangeRefs) }],
  [BEAN_ALBUM, { name: '豆豆', ids: new Set() }],
  [PAIR_ALBUM, { name: '合照', ids: new Set() }],
  [ANY_ALBUM, { name: '两只猫', ids: new Set() }],
  [PEOPLE_ALL, { name: '父子', ids: new Set() }],
  [PEOPLE_ANY, { name: '家人', ids: new Set() }],
  [PLAIN, { name: '普通', ids: new Set() }],
  [ANY2, { name: '两只猫待确认', ids: new Set() }],
  [PLAIN2, { name: '换绑前的旧规则', ids: new Set() }],
  [PLAIN3, { name: '无图库归属的旧规则', ids: new Set() }],
  ...LEG.map((id, i) => [id, { name: `旧版人物${i}`, ids: new Set() }]),
  ...SWAP.map((id, i) => [id, { name: `旧版宠物${i}`, ids: new Set() }]),
  ...KEEP.map((id, i) => [id, { name: `人工改档${i}`, ids: new Set() }]),
]);
const photos = [...curryRefs, ...orangeRefs, ...beanRefs, groupShot, groupShot2, currySolo, orangeSolo, beanSolo, faceBoth, faceA, stranger];
const face = { imageWidth: 100, imageHeight: 100, boundingBoxX1: 20, boundingBoxX2: 60, boundingBoxY1: 10, boundingBoxY2: 60 };
const peopleOf = (id) => id === faceBoth ? [{ id: pa, faces: [face] }, { id: pb, faces: [{ ...face, boundingBoxX1: 61, boundingBoxX2: 95 }] }]
  : id === faceA ? [{ id: pa, faces: [face] }] : [];
const asset = (id) => ({ id, ownerId: OWNER, type: 'IMAGE', isTrashed: false, updatedAt: '2026-12-01T00:00:00.000Z',
  fileCreatedAt: `2026-${String(1 + Math.floor(photos.indexOf(id) / 28)).padStart(2, '0')}-${String(1 + (photos.indexOf(id) % 28)).padStart(2, '0')}T08:00:00.000Z`,
  people: peopleOf(id) });
const writes = [];
const upstream = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const route = url.pathname;
  const send = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
  const chunks = []; for await (const chunk of req) chunks.push(chunk);
  const data = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
  if (route === '/api/people') return send({ people: [{ id: pa, name: '爸爸' }, { id: pb, name: '小宝' }] });
  if (route === '/api/albums') {
    const filter = url.searchParams.get('assetId');
    return send([...albums].filter(([, a]) => !filter || a.ids.has(filter)).map(([id, a]) => ({
      id, albumName: a.name, assetCount: a.ids.size, albumUsers: [{ role: 'owner', user: { id: OWNER } }], shared: false,
      albumThumbnailAssetId: [...a.ids][0] || null })));
  }
  if (route === '/api/timeline/buckets') return send(url.searchParams.has('albumId') ? [{ timeBucket: '2026-11-01' }] : []);
  if (route === '/api/timeline/bucket') return send({ id: [...albums.get(url.searchParams.get('albumId')).ids] });
  if (route === '/api/search/metadata') {
    if (data.personIds) return send({ assets: { items: photos.filter((id) => peopleOf(id).some((p) => p.id === data.personIds[0])).map(asset), nextPage: null } });
    return send({ assets: { items: data.visibility === 'archive' ? [] : photos.map(asset), nextPage: null } });
  }
  if (route === '/api/search/smart') return send({}, 404);
  if (route.startsWith('/api/assets/') && req.method === 'GET') {
    const id = route.split('/')[3];
    if (id === foreign) return send({ ...asset(id), ownerId: 'someone-else' });
    if (!photos.includes(id)) return send({ message: 'not found' }, 404);
    assetReads.set(id, (assetReads.get(id) || 0) + 1);
    // 扫描读过之后人脸被移除：自动加入写入前的实时复核必须拦住。
    if (dropFaceAfterScan && id === faceA && assetReads.get(id) > 1) return send({ ...asset(id), people: [] });
    return send(asset(id));
  }
  if (route.endsWith('/assets') && req.method === 'PUT') {
    const id = route.split('/')[3];
    const out = [];
    for (const key of data.ids || []) { writes.push([id, key]); albums.get(id).ids.add(key); out.push({ id: key, success: true }); }
    return send(out);
  }
  return send({}, 404);
});
await new Promise((r) => upstream.listen(0, '127.0.0.1', r));

// 模拟宠物识别进程：按测试给定的身份表回答，并记录握手参数（类别数等）。
const petDir = fs.mkdtempSync(path.join(os.tmpdir(), 'album-rules-'));
for (const file of ['recognition.py', 'features.py']) fs.writeFileSync(path.join(petDir, file), '# fixture');
fs.writeFileSync(path.join(petDir, 'worker.py'), [
  'import json, os, sys',
  'header = json.loads(input())',
  "with open(os.path.join(sys.argv[1], 'header.json'), 'w') as f: json.dump({k: v for k, v in header.items() if k != 'rows'} | {'labels': {r['id']: r['label'] for r in header['rows']}}, f)",
  "identities = json.load(open(os.path.join(sys.argv[1], 'identities.json')))",
  "print(json.dumps({'work': list(range(len(header['rows']))), 'incremental': False}), flush=True)",
  'for line in sys.stdin:',
  '    m = json.loads(line)',
  "    if m.get('preview'):",
  "        print(json.dumps({'matches': []}), flush=True)",
  '        continue',
  "    if m.get('finish'):",
  "        print(json.dumps({'matches': [[r['id'], identities[r['id']]] for r in header['rows'] if r['id'] in identities]}), flush=True)",
  '        break',
  "    print(json.dumps({'ok': True}), flush=True)",
  '',
].join('\n'));
for (const model of ['dinov2-small', 'yolov10n']) {
  fs.mkdirSync(path.join(petDir, model, 'onnx'), { recursive: true });
  fs.writeFileSync(path.join(petDir, model, 'onnx', 'model.onnx'), '');
}
const python = ['python3', 'python'].find((bin) => {
  try { execFileSync(bin, ['-c', 'import sys; assert sys.version_info[0] == 3'], { stdio: 'ignore' }); return true; } catch { return false; }
});
assert.ok(python, '需要 Python 3 运行模拟识别进程');

let ctx;
try {
  // 旧版宠物相册对写在 Hub 库里，重启后由启动迁移接管。
  ctx = await startFixtureServer({ env: { IMMICH_INTERNAL_URL: `http://127.0.0.1:${upstream.address().port}`,
    PET_REVIEW_DIR: petDir, PET_MODEL_DIR: petDir, PET_PYTHON: python } });
  {
    const db = new DatabaseSync(ctx.hubDbPath);
    db.prepare('INSERT OR REPLACE INTO subject_pairs (owner,kind,rev,settings) VALUES (?,?,?,?)')
      .run(OWNER, 'pets', 'legacy-rev', JSON.stringify({ albums: [CURRY_ALBUM, ORANGE_ALBUM].sort(), people: [] }));
    const legacyKey = JSON.stringify(['pets', [CURRY_ALBUM, ORANGE_ALBUM].sort(), []]);
    db.prepare('INSERT OR REPLACE INTO subject_feedback (owner,pair,asset,choice) VALUES (?,?,?,?)').run(OWNER, legacyKey, stranger, 'neither');
    db.prepare('INSERT OR REPLACE INTO subject_feedback (owner,pair,asset,choice) VALUES (?,?,?,?)').run(OWNER, legacyKey, currySolo, CURRY_ALBUM);
    db.close();
  }
  await ctx.restartHub();
  const call = async (route, body, method = body ? 'POST' : 'GET', cookie = ctx.ownerCookie) => {
    const r = await fetch(ctx.baseUrl + route, { method, headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, text, json: text ? JSON.parse(text) : null };
  };
  const rule = (albumId, body) => call(`/api/family/photos/albums/${albumId}/smart-rule`, body, body ? 'PUT' : 'GET');
  const profiles = (suffix = '', body, method) => call('/api/family/photos/pet-profiles' + suffix, body, method);

  const waitReady = async (kind, view = 'add') => {
    for (let i = 0; i < 300; i++) {
      const s = await call(`/api/family/photos/album-review/${kind}/status?view=${view}`);
      // 扫描刚开始时参考版本会更新，状态接口可能短暂返回「建议已更新」，继续轮询即可。
      if (s.json.state && s.json.state !== 'scanning' && s.json.state !== 'idle') return s.json;
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error(`${kind} scan timed out`);
  };
  // 迁移后的「咖喱 · 小橘」：名字由参考相册补齐，相册规则为按宠物、待确认。
  const migrated = await profiles();
  assert.equal(migrated.status, 200, migrated.text);
  assert.deepEqual(migrated.json.pets.map((p) => p.name).sort(), ['咖喱', '小橘'].sort());
  const curry = migrated.json.pets.find((p) => p.name === '咖喱'), orange = migrated.json.pets.find((p) => p.name === '小橘');
  assert.equal(curry.refAlbumId, CURRY_ALBUM);
  assert.ok(curry.thumbUrl.includes(`albumId=${CURRY_ALBUM}`));
  const curryRule = await rule(CURRY_ALBUM);
  assert.equal(curryRule.json.rule.matchMode, 'pets');
  assert.deepEqual(curryRule.json.rule.petIds, [curry.id]);
  assert.equal(curryRule.json.rule.requireConfirm, true);
  ok('线上「咖喱 · 小橘」重启后零丢失迁移，名字由参考相册补齐');

  // 权限边界 Fail-Closed：未绑定不读已存规则；只能改自己的相册；匹配方式必须显式给出；未绑定不能写。
  {
    const db = new DatabaseSync(ctx.hubDbPath);
    db.prepare(`INSERT OR REPLACE INTO photo_album_smart_rules (user_id, album_id, match_mode, keywords, auto_add, max_visual_items, updated_at)
      VALUES (?, ?, 'visual', 'secret-unbound', 0, 48, 1)`).run(ctx.familyUser.id, PLAIN);
    db.close();
  }
  const unboundGet = await call(`/api/family/photos/albums/${PLAIN}/smart-rule`, undefined, 'GET', ctx.familyCookie);
  assert.equal(unboundGet.status, 200);
  assert.equal(unboundGet.json.rule.keywords, '', '未绑定时不回退读取已存规则');
  assert.equal(unboundGet.json.rule.matchMode, 'auto');
  assert.equal((await call(`/api/family/photos/albums/${PLAIN}/smart-rule`, { matchMode: 'visual' }, 'PUT', ctx.familyCookie)).status, 412);
  assert.equal((await rule(randomUUID(), { matchMode: 'visual', keywords: 'x', autoAdd: false })).status, 403, '普通模式也必须是本人相册');
  assert.equal((await rule(PLAIN, { keywords: 'x' })).status, 400, '缺少匹配方式不得默认改写');
  assert.equal((await rule(CURRY_ALBUM)).json.rule.matchMode, 'pets', '拒写后原宠物规则不变');
  ok('权限边界：未绑定不回退读取/不能写、普通模式正向核验本人相册、缺匹配方式拒写');

  // 宠物档案维护：校验、同名、删除后规则关闭。
  assert.equal((await profiles('', { name: '豆豆' })).status, 400, '必须有参考相册或样图');
  assert.equal((await profiles('', { name: '咖喱', refAlbumId: BEAN_ALBUM })).status, 409);
  assert.equal((await profiles('', { name: '<b>', refAlbumId: BEAN_ALBUM })).status, 400);
  assert.equal((await profiles('', { name: '豆豆', refAlbumId: randomUUID() })).status, 400);
  assert.equal((await profiles('', { name: '豆豆', sampleAssetIds: [foreign] })).status, 400, '样图必须是本人照片');
  assert.equal((await profiles('', { name: '豆豆', sampleAssetIds: [randomUUID()] })).status, 400, '不存在的样图拒绝');
  const bean = await profiles('', { name: '豆豆', sampleAssetIds: [beanSolo] });
  assert.equal(bean.status, 200, bean.text);
  assert.equal(bean.json.pet.sampleCount, 1);
  // 参考不足时扫描明确指出是哪只宠物，不静默降级。
  assert.equal((await rule(BEAN_ALBUM, { matchMode: 'pets', petIds: [bean.json.pet.id] })).status, 200);
  await call('/api/family/photos/album-review?auto=1&force=1');
  const thin = await waitReady('pets');
  assert.equal(thin.state, 'error');
  assert.match(thin.message, /「豆豆」的参考照片太少/);
  assert.equal((await profiles('/' + bean.json.pet.id, { sampleAssetIds: [...beanRefs, beanSolo] }, 'PUT')).json.pet.sampleCount, 6);
  const renamed = await profiles('/' + bean.json.pet.id, { name: '豆豆宝' }, 'PUT');
  assert.equal(renamed.json.pet.name, '豆豆宝');
  ok('宠物档案增删改校验（参考相册或样图、同名、特殊符号、非本人相册）');

  // 新建的空相册直接选宠物：合照（同时出现）与合集（任意一只 + 识别后自动加入）。
  assert.equal((await rule(PAIR_ALBUM, { matchMode: 'pets', petIds: [] })).status, 400);
  assert.equal((await rule(PAIR_ALBUM, { matchMode: 'pets', petIds: ['pet-missing'] })).status, 400);
  const pairRule = await rule(PAIR_ALBUM, { matchMode: 'pets', petIds: [curry.id, orange.id], multiMatch: 'all' });
  assert.equal(pairRule.status, 200, pairRule.text);
  assert.equal(pairRule.json.rule.multiMatch, 'all');
  assert.equal(pairRule.json.rule.requireConfirm, true, '宠物默认待确认');
  const anyRule = await rule(ANY_ALBUM, { matchMode: 'pets', petIds: [curry.id, orange.id], multiMatch: 'any', requireConfirm: false });
  assert.equal((await rule(ANY2, { matchMode: 'pets', petIds: [curry.id, orange.id], multiMatch: 'any' })).status, 200);
  assert.equal(anyRule.json.rule.autoAdd, true);
  // 宠物/人物相册改为其他规则不再被拒绝。
  assert.equal((await rule(PLAIN, { matchMode: 'pets', petIds: [curry.id] })).status, 200);
  assert.equal((await rule(PLAIN, { matchMode: 'visual', keywords: 'cat', autoAdd: false })).status, 200);
  assert.equal((await rule(PLAIN)).json.rule.matchMode, 'visual');
  ok('空相册可直接选多只宠物（合照/合集），宠物相册可改回普通规则（不再 409）');

  const lane = (await call('/api/family/photos/album-review')).json.pairs.find((p) => p.kind === 'pets');
  assert.deepEqual(lane.albums, [CURRY_ALBUM, ORANGE_ALBUM, BEAN_ALBUM, PAIR_ALBUM, ANY_ALBUM, ANY2].sort());
  const order = lane.pets.map((p) => p.id);
  const k = (pet) => order.indexOf(pet.id);
  const refIdentities = Object.fromEntries([...curryRefs.slice(1).map((id) => [id, k(curry)]), ...orangeRefs.map((id) => [id, k(orange)])]);
  fs.writeFileSync(path.join(petDir, 'identities.json'), JSON.stringify({
    ...refIdentities, [groupShot]: [k(curry), k(orange)].sort(), [groupShot2]: [k(curry), k(bean.json.pet)].sort(), [currySolo]: k(curry), [orangeSolo]: k(orange), [beanSolo]: k(bean.json.pet),
  }));
  albums.get(CURRY_ALBUM).ids.add(groupShot);
  albums.get(CURRY_ALBUM).ids.add(groupShot2);
  assert.equal((await call('/api/family/photos/album-review?auto=1&force=1')).status, 200);
  const petStatus = await waitReady('pets');
  assert.equal(petStatus.state, 'ready', JSON.stringify(petStatus));
  const header = JSON.parse(fs.readFileSync(path.join(petDir, 'header.json'), 'utf8'));
  assert.equal(header.classes, 3, '三只宠物一次扫描');
  assert.equal(header.labels[curryRefs[0]], k(curry));
  assert.equal(header.labels[beanSolo], k(bean.json.pet), '指定样图作为该宠物的参考');
  assert.equal(header.labels[beanRefs[0]], k(bean.json.pet));
  assert.equal(header.labels[stranger], -2, '历史「都不是」反馈迁移后仍生效');
  assert.equal(header.labels[currySolo], k(curry), '历史人工确认按宠物身份生效');
  const suggestions = petStatus.items.map((x) => [x.id, x.to]);
  assert.ok(suggestions.some(([id, to]) => id === groupShot && to === PAIR_ALBUM), '合照相册收到同框照片');
  assert.ok(!suggestions.some(([id, to]) => to === PAIR_ALBUM && id !== groupShot), '单只照片不进合照相册');
  assert.ok(suggestions.some(([id, to]) => id === currySolo && to === CURRY_ALBUM));
  assert.ok(!suggestions.some(([id, to]) => id === groupShot && (to === CURRY_ALBUM || to === ORANGE_ALBUM)), '单宠相册不吸收同框照片');
  assert.ok(petStatus.items.every((x) => x.id !== groupShot || (!x.from && x.action === 'add')), '同框照片不得被建议移出单宠相册');
  const fixView = await call('/api/family/photos/album-review/pets/status?view=fix');
  assert.ok(!fixView.json.items.some((x) => x.id === groupShot || x.id === groupShot2), '同框照片不得在纠错通道里被建议从单宠相册移出');
  assert.ok(suggestions.some(([id, to]) => id === curryRefs[0] && to === PAIR_ALBUM) === false);
  assert.ok(!suggestions.some(([, to]) => to === ANY_ALBUM), '自动加入的相册不留待确认建议');
  const anyIds = albums.get(ANY_ALBUM).ids;
  for (const id of [groupShot, currySolo, orangeSolo, ...curryRefs.slice(1), ...orangeRefs]) assert.ok(anyIds.has(id), `合集相册自动加入 ${id}`);
  assert.ok(!anyIds.has(beanSolo) && !anyIds.has(stranger));
  assert.ok(!anyIds.has(curryRefs[0]), '模型弃权的参考照片不按参考标签补回');
  assert.equal(petStatus.auto.added, anyIds.size);
  {
    // 自动加入只记回执，不写人工身份反馈；先前的人工确认原样保留。
    const db = new DatabaseSync(ctx.hubDbPath);
    const fbRows = new Map(db.prepare("SELECT asset, choice FROM photo_subject_feedback WHERE owner=? AND kind='pets'").all(OWNER).map((r) => [r.asset, r.choice]));
    const receipts = db.prepare("SELECT asset FROM photo_subject_auto_receipts WHERE owner=? AND kind='pets' AND album=?").all(OWNER, ANY_ALBUM).map((r) => r.asset);
    db.close();
    assert.equal(fbRows.get(currySolo), `pet:${curry.id}`);
    assert.ok(!fbRows.has(orangeSolo) && !fbRows.has(groupShot), '自动加入不得写入人工反馈');
    assert.equal(receipts.length, anyIds.size);
  }
  // 用户从合集相册移出一张自动加入的照片：下一次扫描不再自动加回。
  albums.get(ANY_ALBUM).ids.delete(orangeSolo);
  const writesBefore = writes.length;
  await call('/api/family/photos/album-review?auto=1&force=1');
  const again = await waitReady('pets');
  assert.equal(again.state, 'ready');
  assert.ok(!albums.get(ANY_ALBUM).ids.has(orangeSolo) && writes.length === writesBefore, '移出后不自动加回');
  assert.ok(writes.every(([album]) => album === ANY_ALBUM), '只有勾选自动加入的相册被写入');
  ok('多选宠物：一次扫描三只、合照只收同框、合集识别后自动加入并逐张核实');

  // 先手动确认「小橘」单宠相册（身份 = 小橘），再手动确认同一张进待确认的合集：身份判定不得被覆盖。
  {
    const decide = (item) => call('/api/family/photos/album-review/pets/decide', { ticket: item.ticket, action: item.action });
    const single = again.items.find((x) => x.id === orangeSolo && x.to === ORANGE_ALBUM);
    assert.ok(single, JSON.stringify(again.items.filter((x) => x.id === orangeSolo)));
    assert.equal((await decide(single)).status, 200);
    const now = (await call('/api/family/photos/album-review/pets/status?view=add')).json;
    const multi = now.items.find((x) => x.id === orangeSolo && x.to === ANY2);
    assert.ok(multi, '同一张照片仍有待确认的合集建议');
    const res = await decide(multi);
    assert.equal(res.status, 200, res.text);
    const db = new DatabaseSync(ctx.hubDbPath);
    const identity = db.prepare("SELECT choice FROM photo_subject_feedback WHERE owner=? AND kind='pets' AND asset=?").get(OWNER, orangeSolo);
    const added = db.prepare("SELECT album FROM photo_subject_album_decisions WHERE owner=? AND kind='pets' AND asset=? ORDER BY album").all(OWNER, orangeSolo).map((r) => r.album);
    db.close();
    assert.equal(identity?.choice, `pet:${orange.id}`, '确认加入多宠合集不得覆写单宠身份');
    assert.deepEqual(added, [ORANGE_ALBUM, ANY2].sort());
    await call('/api/family/photos/album-review?auto=1&force=1');
    assert.equal((await waitReady('pets')).state, 'ready');
    const relabel = JSON.parse(fs.readFileSync(path.join(petDir, 'header.json'), 'utf8'));
    assert.equal(relabel.labels[orangeSolo], k(orange), '下一轮识别仍带着人工身份');
    ok('手动确认入多宠合集与单宠身份判定分开保存，互不覆盖');
  }

  // 旧版两本相册接口只动它自己那一对的规则，绝不清掉合照/合集等其他独立规则。
  const petsRev = (await call('/api/family/photos/album-review')).json.pairs.find((p) => p.kind === 'pets').rev;
  const swapped = await call('/api/family/photos/album-review/pets', { albums: [CURRY_ALBUM, BEAN_ALBUM], rev: petsRev }, 'PUT');
  assert.equal(swapped.status, 200, swapped.text);
  assert.equal((await rule(PAIR_ALBUM)).json.rule.matchMode, 'pets', '替换旧版一对不影响合照规则');
  assert.equal((await rule(ANY_ALBUM)).json.rule.matchMode, 'pets', '替换旧版一对不影响合集规则');
  assert.equal((await rule(ORANGE_ALBUM)).json.rule.matchMode, 'auto', '旧版一对中被换掉的相册退出');
  const disabled = await call('/api/family/photos/album-review/pets', { disable: true, rev: swapped.json.pair.rev }, 'PUT');
  assert.equal(disabled.status, 200, disabled.text);
  assert.equal((await rule(PAIR_ALBUM)).json.rule.matchMode, 'pets', '停用旧版一对不影响其他规则');
  assert.deepEqual((await rule(BEAN_ALBUM)).json.rule.petIds, [bean.json.pet.id], '用户自己设置的豆豆相册不被旧接口接管或停用');
  assert.deepEqual(swapped.json.skipped, [BEAN_ALBUM]);
  ok('旧版两本相册兼容接口只读写自己那一对的规则');

  // 删除宠物：任何用到它的规则（含合照、开启自动加入的合集）一律关闭，绝不静默缩小条件。
  const removed = await profiles('/' + orange.id, undefined, 'DELETE');
  assert.equal(removed.status, 200, removed.text);
  assert.equal(removed.json.rulesOff, 3);
  assert.equal((await rule(PAIR_ALBUM)).json.rule.matchMode, 'off');
  const anyAfter = (await rule(ANY_ALBUM)).json.rule;
  assert.equal(anyAfter.matchMode, 'off');
  assert.equal(anyAfter.autoAdd, false, '原本自动加入的合集规则不得继续自动加图');
  ok('删除宠物后用到它的多宠规则一律关闭，等待重新确认');

  // 多选人物：同时出现（合照）只收两人同框，任意一位（合集）收两张。
  assert.equal((await rule(PEOPLE_ALL, { matchMode: 'people', personIds: [pa, randomUUID()] })).status, 400, '只能选已命名人物');
  assert.equal((await rule(PEOPLE_ALL, { matchMode: 'people', personIds: [pa, pb], multiMatch: 'all' })).status, 200);
  assert.equal((await rule(PEOPLE_ANY, { matchMode: 'people', personIds: [pa, pb], multiMatch: 'any', requireConfirm: false })).status, 200);
  // 扫描之后、写入之前人物分组变化：自动加入逐批实时复核，停止写入并保留为待确认建议。
  dropFaceAfterScan = true;
  assetReads.clear();
  const peopleWritesBefore = writes.length;
  await call('/api/family/photos/album-review?auto=1&force=1');
  const peopleStatus = await waitReady('people');
  assert.equal(writes.length, peopleWritesBefore, '复核不通过时一张也不写');
  assert.ok(!albums.get(PEOPLE_ANY).ids.has(faceA) && !albums.get(PEOPLE_ANY).ids.has(faceBoth));
  assert.match(String(peopleStatus.auto?.message || ''), /已停止自动加入/);
  dropFaceAfterScan = false;
  assert.equal(peopleStatus.state, 'ready', JSON.stringify(peopleStatus));
  const peopleItems = peopleStatus.items.map((x) => [x.id, x.to]);
  assert.deepEqual(peopleItems.filter(([, to]) => to === PEOPLE_ALL).map(([id]) => id), [faceBoth]);
  assert.deepEqual(peopleItems.filter(([, to]) => to === PEOPLE_ANY).map(([id]) => id).sort(), [faceBoth, faceA].sort());
  const albumList = await call('/api/family/photos/albums');
  const listed = new Map((albumList.json.albums || albumList.json).map((a) => [a.id, a]));
  assert.equal(listed.get(PEOPLE_ALL).subjectType, 'person');
  assert.equal(listed.get(PAIR_ALBUM).subjectType, null, '规则关闭后不再标为宠物相册');
  ok('多选人物：合照（同时出现）与合集（任意一位）按 Immich 人物组合');

  // 旧版两本相册接口按来源识别自己写的规则，不依赖时间戳。
  {
    const peopleRev = async () => (await call('/api/family/photos/album-review')).json.pairs.find((p) => p.kind === 'people')?.rev || null;
    const legacy = async (body) => {
      const r = await call('/api/family/photos/album-review/people', { ...body, rev: await peopleRev() }, 'PUT');
      assert.equal(r.status, 200, r.text);
      return r.json;
    };
    const mode = async (album) => (await rule(album)).json.rule.matchMode;
    // ① A/B → A/C → 停用：被复用的 A 也要干净停用。
    await legacy({ albums: [LEG[0], LEG[1]], people: [pa, pb] });
    await legacy({ albums: [LEG[0], LEG[2]], people: [pa, pb] });
    assert.equal(await mode(LEG[1]), 'auto', '换掉的 B 退出');
    await legacy({ disable: true });
    assert.deepEqual([await mode(LEG[0]), await mode(LEG[2])], ['auto', 'auto'], 'A/B → A/C → 停用后 A 与 C 都不再生效');
    // ② D/E 连续保存两次再停用：不残留。
    await legacy({ albums: [LEG[3], LEG[4]], people: [pa, pb] });
    await legacy({ albums: [LEG[3], LEG[4]], people: [pa, pb] });
    await legacy({ disable: true });
    assert.deepEqual([await mode(LEG[3]), await mode(LEG[4])], ['auto', 'auto'], '连续保存两次后停用不残留');
    // ③ F 被用户独立改成双人合照：旧接口换对不得覆写 F，停用也不动它。
    await legacy({ albums: [LEG[5], LEG[6]], people: [pa, pb] });
    assert.equal((await rule(LEG[5], { matchMode: 'people', personIds: [pa, pb], multiMatch: 'all' })).status, 200);
    const swapped = await legacy({ albums: [LEG[5], LEG[7]], people: [pa, pb] });
    assert.deepEqual(swapped.skipped, [LEG[5]], '已独立编辑的相册不由旧接口接管');
    const f = (await rule(LEG[5])).json.rule;
    assert.deepEqual([f.matchMode, [...f.personIds].sort(), f.multiMatch], ['people', [pa, pb].sort(), 'all'], '独立编辑的合照规则保持原样');
    await legacy({ disable: true });
    assert.equal((await rule(LEG[5])).json.rule.multiMatch, 'all', '停用旧版一对不影响独立编辑的相册');
    assert.deepEqual([await mode(LEG[6]), await mode(LEG[7])], ['auto', 'auto']);
    assert.equal((await rule(PEOPLE_ALL)).json.rule.matchMode, 'people', '其他独立人物规则不受影响');
    ok('旧版两本相册接口：换对后停用干净、重复保存后停用干净、绝不覆写独立编辑的相册');
  }

  // 旧版接口反复换对不让旧版自建的宠物越积越多，也不静默截断。
  {
    const petsRev = async () => (await call('/api/family/photos/album-review')).json.pairs.find((p) => p.kind === 'pets')?.rev || null;
    for (let i = 0; i < SWAP.length; i += 2) {
      const r = await call('/api/family/photos/album-review/pets', { albums: [SWAP[i], SWAP[i + 1]], rev: await petsRev() }, 'PUT');
      assert.equal(r.status, 200, r.text);
    }
    const all = (await profiles()).json.pets;
    assert.ok(all.length <= 12, `反复换对后宠物数 ${all.length} 不得超过上限`);
    assert.deepEqual(all.filter((p) => SWAP.includes(p.refAlbumId)).map((p) => p.refAlbumId).sort(), [SWAP[14], SWAP[15]].sort(), '只保留当前这一对旧版宠物');
    ok('旧版接口反复换对：未被引用的旧版宠物自动清理，宠物数不超上限');
  }

  // 宠物档案经档案接口人工改过后，旧版接口重存不重置它，换对也不清理它。
  {
    const petsRev = async () => (await call('/api/family/photos/album-review')).json.pairs.find((p) => p.kind === 'pets')?.rev || null;
    const legacy = async (pair) => {
      const r = await call('/api/family/photos/album-review/pets', { albums: pair, rev: await petsRev() }, 'PUT');
      assert.equal(r.status, 200, r.text);
    };
    const [W, X, Y, Z1, Z2] = KEEP;
    const w = review.legacyPetId(OWNER, W);
    await legacy([W, X]);
    const edited = await profiles(`/${w}`, { refAlbumId: Y, sampleAssetIds: [beanSolo] }, 'PUT');
    assert.equal(edited.status, 200, edited.text);
    const stored = () => {
      const db = new DatabaseSync(ctx.hubDbPath);
      const row = db.prepare('SELECT ref_album_id, sample_asset_ids FROM photo_pet_profiles WHERE owner=? AND pet_id=?').get(OWNER, w);
      db.close();
      return row && [row.ref_album_id, JSON.parse(row.sample_asset_ids)];
    };
    await legacy([W, X]);
    assert.deepEqual(stored(), [Y, [beanSolo]], '旧版接口重存不重置人工改过的参考相册与样图');
    await legacy([Z1, Z2]);
    assert.deepEqual(stored(), [Y, [beanSolo]], '换对后不清理人工改过的宠物档案');
    const left = (await profiles()).json.pets.map((p) => p.refAlbumId);
    assert.ok(!left.includes(X), '未被人工改动且无规则引用的旧版宠物照常清理');
    ok('人工改过的宠物档案不被旧版接口重置或清理');
  }

  // 换绑图库后，批量读取规则（相册列表、整理建议）只返回当前图库的规则。
  {
    const db = new DatabaseSync(ctx.hubDbPath);
    const ins = db.prepare(`INSERT OR REPLACE INTO photo_album_smart_rules (user_id, album_id, match_mode, keywords, auto_add, max_visual_items, updated_at, pet_ids, person_ids, multi_match, require_confirm, owner)
      VALUES (?, ?, 'visual', ?, 1, 48, 1, ?, '[]', 'any', 1, ?)`);
    ins.run(ctx.owner.id, PLAIN2, 'old-library-secret', JSON.stringify(['pet-old']), 'immich-old-library');
    ins.run(ctx.owner.id, PLAIN3, 'pre-owner-rule', '[]', '');
    db.close();
    const listed = new Map(((await call('/api/family/photos/albums?refresh=1')).json.albums).map((a) => [a.id, a]));
    assert.equal(listed.get(PLAIN2).hasSmartRule, false, '上一个图库的规则不得出现在新图库的相册列表');
    assert.equal(listed.get(PLAIN3).hasSmartRule, true, '没有图库归属的早期规则归入当前图库');
    const recs = await call('/api/family/photos/recommendations?refresh=1');
    assert.equal(recs.status, 200, recs.text);
    assert.equal(recs.json.rules[PLAIN2].keywords, '');
    assert.equal(recs.json.rules[PLAIN3].keywords, 'pre-owner-rule');
    assert.ok(!recs.text.includes('old-library-secret') && !recs.text.includes('pet-old'), '整理建议不得带出旧图库规则');
    ok('换绑后批量规则读取按当前图库隔离');
  }
  console.log(`PASS 统一相册智能规则（${passed} 项）`);
} finally {
  if (ctx) await ctx.stop();
  upstream.closeAllConnections();
  upstream.close();
  fs.rmSync(petDir, { recursive: true, force: true });
}
