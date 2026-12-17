import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import http from 'node:http';
import { startFixtureServer } from './fixture-server.mjs';
import client from '../family-hub/vision-client.js';
import vision from '../family-hub/vision-picker.js';

const key = randomUUID();
const env = { VISION_PROVIDER: 'openai', VISION_API_KEY: key, VISION_MODEL: 'local/model', VISION_ENDPOINT: 'http://localhost:8000/v1' };
const config = vision.defaults(env);
const azure = { ...config, provider: 'azure', endpoint: 'https://example.com', model: 'deployment' };
const ids = [randomUUID(), randomUUID()];
const result = (bestAssetId, reason = '已调色 · 表情自然', extra = {}) => ({
  choices: [{ message: { content: JSON.stringify({ bestAssetId, reason, ...extra }) } }],
});
const pair = [
  { id: ids[0], fileCreatedAt: '2025-01-01', fileModifiedAt: '2025-01-03', exifInfo: { software: 'Adobe Lightroom 2', gps: 'private' }, originalFileName: 'private_edit.jpg' },
  { id: ids[1], fileCreatedAt: '2025-01-02', fileModifiedAt: '2025-01-02' },
];
assert.deepEqual(client.metadata(pair), [
  { assetId: ids[0], editor: 'Lightroom', exported: true, createdRank: 1, modifiedRank: 2 },
  { assetId: ids[1], editor: null, exported: false, createdRank: 2, modifiedRank: 1 },
]);
for (const software of ['Lightroom', 'Photoshop', 'Snapseed', 'VSCO', 'Capture One', 'darktable', 'Samsung Photo Editor', '醒图', '美图秀秀']) {
  assert(client.metadata([{ exifInfo: { software } }])[0].editor);
}
for (const name of ['x_edit.jpg', 'LR_01.jpg', 'x-Export.png', 'x_edited.jpg']) assert(client.metadata([{ originalFileName: name }])[0].exported);
const parts = client.messages(true, pair, []);
assert.match(parts[0].content, /高权重优先保留.*调色.*闭眼/);
assert.doesNotMatch(JSON.stringify(parts), /private|2025-01/);
assert.doesNotMatch(client.messages(false, pair, [])[0].content, /高权重优先/);
const open = client.requestFor(config, parts), az = client.requestFor(azure, parts);
assert.equal(open.url, env.VISION_ENDPOINT + '/chat/completions');
assert.equal(open.headers.Authorization, `Bearer ${key}`);
assert.equal(JSON.parse(open.body).model, config.model);
assert.equal(az.headers['api-key'], key);
assert(!az.headers.Authorization && !open.headers['api-key']);
assert.equal(az.url, 'https://example.com/openai/deployments/deployment/chat/completions?api-version=2024-10-21');
assert.equal(JSON.parse(az.body).response_format.type, 'json_object');
assert.equal(client.parsePick(result(ids[1]), ids).bestAssetId, ids[1]);
for (const bad of [result(randomUUID()), result(ids[1], '长'.repeat(15)), result(ids[0], '<script>'), result(ids[0], key), result(ids[1], '好', { extra: 1 }), {}, null]) {
  assert.equal(client.parsePick(bad, ids), null);
}
for (const url of ['file:///x', 'http://user@localhost', 'ftp://localhost', 'http://localhost?token=x', 'http://localhost/#x',
  'http://localhost/../path', 'http://localhost\n', 'http://0xa9fe0001', 'http://[fe80::1]', 'http://[::ffff:a9fe:1]']) assert.throws(() => client.endpoint(url));
assert.equal(vision.defaults({}).provider, 'off');
assert.equal(vision.cost(vision.pricing({}), { prompt_tokens: 1000, completion_tokens: 100 }), 700000);
assert.equal(vision.cost(vision.pricing({}), {}), 1500000);
console.log('[PASS] 双协议、结构校验、非隐私元数据、偏好、地址限制及价格');

async function until(condition, timeout = 5000) {
  const end = Date.now() + timeout;
  while (!await condition()) {
    assert(Date.now() < end, '等待后台评估超时');
    await wait(25);
  }
}
const memory = () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE app_kv(k TEXT PRIMARY KEY,v TEXT NOT NULL)');
  return db;
};
const scope = { account: 'one' };
const group = (members = ids) => ({ data: { kind: 'similar', duplicateId: 'v2-source-group', recommendedKeepId: members[0],
  assets: members.map((id, i) => ({ id, type: 'IMAGE', fileSize: i + 1 })) } });
const prepare = async job => ({ assets: job.ids.map(id => ({ id })), images: [] });
{
  const db = memory();
  let now = Date.UTC(2026, 0, 31), calls = 0, running = 0, peak = 0;
  const opts = { env, now: () => now, delay: 5, prepare, send: async () => {
    calls++;
    peak = Math.max(peak, ++running);
    await wait(15);
    running--;
    return { ...result(ids[1]), usage: { prompt_tokens: 1000, completion_tokens: 100 } };
  } };
  let p = vision.createPicker(db, opts);
  db.exec("INSERT INTO vision_month VALUES ('2026-01',4800000000)");
  p.observe(scope, [group()]);
  await assert.rejects(p.test(config));
  await wait(40);
  assert.equal(calls, 0);
  now += 86400000;
  for (let i = 0; i < 5; i++) p.observe(scope, [group(), group([...ids].reverse())]);
  p.observe({ account: 'two' }, [group()]);
  await until(() => p.settings().spentUsd === 0.0014);
  assert.equal(peak, 1);
  assert.equal(calls, 2);
  p.stop();
  p = vision.createPicker(db, opts);
  const cached = group();
  p.observe(scope, [cached]);
  assert.equal(cached.data.recommendedKeepId, ids[1]);
  assert.equal(cached.data.potentialSavingsBytes, 1);
  const other = group();
  p.observe({ account: 'third' }, [other]);
  assert(!other.data.visionReason);
  p.save({ ...config, apiKey: '', preferColorGraded: false });
  assert(!db.prepare('SELECT v FROM app_kv').get().v.includes(key));
  const changed = group();
  p.observe(scope, [changed]);
  assert(!changed.data.visionReason);
  await until(() => calls === 3 && !running);
  p.save({ reset: true });
  p.observe(scope, [group()]);
  await wait(50);
  assert.equal(calls, 3);
  assert.equal(p.settings().utcMonth, '2026-02');
  p.stop();
  db.close();
}
for (const failure of [429, 503, 'timeout', 'invalid']) {
  const db = memory();
  let calls = 0;
  const p = vision.createPicker(db, { env, delay: 3, prepare, send: async (_, signal) => {
    calls++;
    assert(signal instanceof AbortSignal);
    if (failure === 'invalid') return result(randomUUID());
    if (failure === 'timeout') throw new DOMException('timeout', 'TimeoutError');
    throw Object.assign(Error('failure'), { status: failure });
  } });
  const local = group();
  p.observe(scope, [local, group([randomUUID(), randomUUID()])]);
  await until(() => calls > 0);
  p.observe(scope, [local]);
  await wait(40);
  assert.equal(calls, 1);
  assert(!local.data.visionReason);
  assert.equal(local.data.recommendedKeepId, ids[0]);
  assert.equal(p.settings().spentUsd, 0.0015);
  p.stop();
  db.close();
}
console.log('[PASS] UTC 预算硬停、跨月恢复、重启缓存、偏好版本、串行去重、非法选择/429/超时/5xx 降级');

// 真实 Hub + 本地模拟上游：不接触外部 API、原图或生产数据。
const { createCanvas } = createRequire(new URL('../family-hub/package.json', import.meta.url))('@napi-rs/canvas');
const textures = ids.map((_, i) => {
  const c = createCanvas(64, 64).getContext('2d');
  c.fillStyle = '#fff';
  c.fillRect(0, 0, i ? 64 : 32, i ? 32 : 64);
  return c.canvas.toBuffer('image/png');
});
const foreign = randomUUID();
const assets = [...pair, { id: foreign }].map((a, i) => ({ ...a,
  ownerId: i === 2 ? 'immich-u-2' : 'immich-u-1', type: 'IMAGE', isTrashed: false, checksum: randomUUID(),
  localDateTime: '2025-01-01T01:02:03', isOriginal: !i,
}));
const source = { duplicateId: randomUUID(), assets };
let ctx, mode = 'ok', requests = 0, tests = 0, revoked = false;
const unexpected = [];
const server = http.createServer(async (req, res) => {
  const json = obj => res.end(JSON.stringify(obj));
  res.setHeader('Content-Type', 'application/json');
  if (req.url === '/openai/deployments/deployment/chat/completions?api-version=2024-10-21') {
    if (req.headers['api-key'] !== key || req.headers.authorization) unexpected.push('Azure 鉴权');
    return json(result(ids[1]));
  }
  if (req.url.endsWith('/chat/completions')) {
    const buf = [];
    for await (const chunk of req) buf.push(chunk);
    const raw = Buffer.concat(buf).toString();
    if (mode === 'redirect') { res.writeHead(302, { Location: '/redirected' }); return res.end(); }
    if (mode === 'large') { res.write(' '.repeat(40000)); return res.end(' '.repeat(30000)); }
    if (mode === 'slow') { res.write(' '); return; }
    if (mode === 'error') { res.writeHead(500); return res.end(key); }
    if (req.headers.authorization !== `Bearer ${key}` || req.headers['x-api-key'] || raw.includes(key) || raw.includes('private') || raw.includes(foreign)) unexpected.push('隐私');
    const { messages } = JSON.parse(raw);
    if (messages.length === 1) { tests++; return json(result(key)); }
    const parts = messages[1].content;
    if (parts.length !== 4 || parts.filter(p => p.type === 'image_url' && p.image_url.detail === 'low' && p.image_url.url.startsWith('data:image/png;base64,')).length !== 2) unexpected.push('图片');
    requests++;
    return json(result(ids[1]));
  }
  if (req.url === '/api/duplicates') {
    if (mode === 'revoked' && req.headers['x-api-key'] === ctx?.mockImmich.ownerKey) {
      revoked = true;
      return json([{ ...source, assets: [assets[0]] }]);
    }
    return json([source]);
  }
  const id = req.url.split('/')[3];
  if (ids.includes(id) && req.headers['x-api-key'] === ctx?.mockImmich.ownerKey) {
    if (req.url === `/api/assets/${id}`) {
      if (mode === 'revoke') mode = 'revoked';
      return json(assets.find(a => a.id === id));
    }
    if (req.url === `/api/assets/${id}/thumbnail?size=thumbnail`) return res.end(textures[ids.indexOf(id)]);
  }
  unexpected.push('越界请求');
  res.writeHead(404); res.end();
});
await new Promise(resolve => server.listen(0, 'localhost', resolve));
try {
  const base = `http://localhost:${server.address().port}`;
  ctx = await startFixtureServer({ env: { IMMICH_INTERNAL_URL: base, VISION_PROVIDER: 'off', VISION_API_KEY: '', VISION_ENDPOINT: '' } });
  const draft = { ...config, endpoint: `${base}/v1` };
  async function call(route, method = 'GET', body, cookie = ctx.ownerCookie, status = 200) {
    const res = await fetch(`${ctx.baseUrl}/api/family/photos/${route}`, { method,
      headers: { Cookie: cookie, 'X-Photo-Review': 'v2', 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const text = await res.text();
    assert(!text.includes(key));
    assert.equal(res.status, status);
    assert.match(res.headers.get('cache-control'), /no-store/);
    return JSON.parse(text);
  }
  const route = 'settings/vision';
  for (const [cookie, status] of [['', 401], [ctx.familyCookie, 403]]) {
    for (const method of ['GET', 'PUT', 'POST']) await call(route + (method === 'POST' ? '/test' : ''), method, method === 'GET' ? undefined : draft, cookie, status);
  }
  assert.equal((await call(route)).provider, 'off');
  assert.equal((await call('duplicates')).groups[0].recommendedKeepId, ids[0]);
  assert.equal((await call(route + '/test', 'POST', draft)).ok, true);
  assert.equal(tests, 1);
  assert.equal((await call(route)).provider, 'off');
  assert.equal((await call(route, 'PUT', draft)).keyConfigured, true);
  await call(route + '/test', 'POST', { ...draft, endpoint: `${base}/other`, apiKey: '' }, undefined, 400);
  await until(() => requests === 1, 10000); // 仅保存，没有再次打开整理页。
  await until(async () => (await call('duplicates')).groups[0]?.visionReason);
  assert.equal((await call('duplicates')).groups[0].recommendedKeepId, ids[1]);
  assert.equal((await call('duplicates', 'GET', undefined, ctx.restrictedCookie)).totalGroups, 0);
  assert.equal((await call(route)).spentUsd, 0.003);
  await ctx.restartHub();
  assert.equal((await call(route)).keyConfigured, true);
  assert.equal((await call('duplicates')).groups[0].recommendedKeepId, ids[1]);
  assert.equal(requests, 1);
  mode = 'revoke';
  await call(route, 'PUT', { ...draft, preferColorGraded: false, apiKey: '' });
  await until(() => revoked, 10000);
  assert.equal((await call(route)).spentUsd, 0.003);
  assert.equal(requests, 1, '最后核对时成员已撤回，禁止发图');
  mode = 'ok';
  const pages = await Promise.all([call('duplicates'), call('duplicates')]);
  assert(pages.every(p => p.groups[0].recommendedKeepId === ids[0] && !p.groups[0].visionReason));
  await until(() => requests === 2, 10000);
  await until(async () => (await call('duplicates')).groups[0]?.visionReason);
  assert.equal((await call(route)).spentUsd, 0.0045);
  assert.equal((await call(route, 'PUT', { ...draft, apiKey: '', clearKey: true })).keyConfigured, false);
  assert.equal((await call(route, 'PUT', { reset: true })).provider, 'off');
  assert.equal((await call('duplicates')).groups[0].recommendedKeepId, ids[0]);
  const reply = await client.send(client.requestFor({ ...azure, endpoint: base }, parts), AbortSignal.timeout(2000));
  assert.equal(client.parsePick(reply, ids).bestAssetId, ids[1]);
  mode = 'error';
  await call(route + '/test', 'POST', draft, ctx.ownerCookie, 400);
  for (mode of ['redirect', 'large', 'slow']) {
    await assert.rejects(client.send(client.requestFor(draft, []), AbortSignal.timeout(mode === 'slow' ? 100 : 2000)));
  }
  assert.deepEqual(unexpected, []);
  console.log('[PASS] HTTP 权限、密钥脱敏/清除/地址绑定、仅缩略图、跨用户隔离、保存唤醒、重启、重定向及响应上限');
} finally {
  await ctx?.stop();
  server.close();
}
