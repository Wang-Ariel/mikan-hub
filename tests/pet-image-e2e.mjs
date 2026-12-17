// 仅替代远端相册。Hub、SQLite、子进程协议、ONNX Runtime、分类和缓存均走真实实现。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startFixtureServer } from './fixture-server.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-e2e-'));
const albums = [randomUUID(), randomUUID()].sort();
const photos = [];
const thumbnails = new Map();
const reads = [];
function photo(file) {
  const id = randomUUID();
  thumbnails.set(id, path.join(root, file));
  photos.push({ id, ownerId: 'immich-u-1', type: 'IMAGE', updatedAt: 'v1',
    fileCreatedAt: new Date(Date.UTC(2025, 0, photos.length + 1)).toISOString() });
  return id;
}
const members = albums.map((_, label) => Array.from({ length: 12 }, (_, i) => photo(`${label}-${i}.png`)));
const expected = albums.map((to, label) => [photo(`${label}-12.png`), to]);
photo('black.png');

const upstream = http.createServer(async (req, res) => {
  const { pathname, searchParams } = new URL(req.url, 'http://localhost');
  const json = data => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(data)); };
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (pathname === '/api/albums') return json(albums.map((id, i) => ({ id, albumName: `测试${i}`,
    albumUsers: [{ role: 'owner', user: { id: 'immich-u-1' } }], assetCount: members[i].length })));
  if (pathname === '/api/timeline/buckets') return json([{ timeBucket: '2025-01-01' }]);
  if (pathname === '/api/timeline/bucket') return json({ id: members[albums.indexOf(searchParams.get('albumId'))] });
  if (pathname === '/api/search/metadata') {
    const { visibility } = JSON.parse(Buffer.concat(chunks));
    return json({ assets: { items: visibility === 'timeline' ? photos : [], nextPage: null } });
  }
  if (pathname === '/api/search/smart') return json({ assets: { items: [] } });
  const id = pathname.match(/^\/api\/assets\/([^/]+)\/thumbnail$/)?.[1];
  if (thumbnails.has(id)) {
    reads.push(id);
    res.setHeader('Content-Type', 'image/png');
    return res.end(fs.readFileSync(thumbnails.get(id)));
  }
  res.writeHead(404).end();
});

let ctx;
async function api(route, method = 'GET', body) {
  const res = await fetch(`${ctx.baseUrl}/api/family/photos/album-review${route}`, {
    method, headers: { Cookie: ctx.ownerCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
  });
  assert.equal(res.status, 200, `${method} ${route}: ${res.status}`);
  return res.json();
}

async function scan(rev, mode, processed) {
  await api('/pets/scan', 'POST', { rev, mode });
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const job = await api('/pets/status?view=add');
    if (job.state === 'scanning') { await delay(100); continue; }
    assert.equal(job.state, 'ready', job.message);
    assert.equal(job.processed, processed);
    assert.equal(job.total, processed);
    assert.deepEqual(job.items.map(item => [item.id, item.to]), expected);
    return job;
  }
  assert.fail('宠物扫描超时');
}

try {
  assert.ok(process.env.PET_REVIEW_DIR && process.env.PET_PYTHON, '需要真实宠物镜像或本地 Python 运行环境');
  execFileSync(process.env.PET_PYTHON, ['-B', path.join(import.meta.dirname, 'pet-fixtures.py'), root], { timeout: 15000 });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  ctx = await startFixtureServer({ env: {
    PET_MODEL_DIR: root, IMMICH_INTERNAL_URL: `http://127.0.0.1:${upstream.address().port}`,
  } });
  assert.equal((await api('')).petReady, true);
  const { pair } = await api('/pets', 'PUT', { albums });
  const cold = await scan(pair.rev, 'full', photos.length);
  assert.equal(cold.mode, 'full');
  assert.deepEqual(reads.splice(0).sort(), [...thumbnails.keys()].sort());
  const cache = path.join(path.dirname(ctx.hubDbPath), 'pet-features');
  const files = fs.readdirSync(cache, { recursive: true }).filter(name => path.basename(name) === 'decisions-v1.json');
  assert.equal(files.length, 1);
  const file = path.join(cache, files[0]);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  const digest = /^[a-f0-9]{64}$/;
  assert.match(saved.check, digest);
  assert.equal(Object.keys(saved.decisions).length, photos.length);
  const labels = new Set();
  for (const [key, [label, vector]] of Object.entries(saved.decisions)) {
    assert.match(key, digest);
    assert.match(vector, digest);
    assert.ok(fs.statSync(path.join(path.dirname(file), `${vector}.npz`)).size > 0);
    labels.add(label);
  }
  assert.deepEqual(labels, new Set([-1, 0, 1]));

  // 重启后新任务必须恢复判定（而非只命中特征向量或旧的 Hub 快照）。
  await ctx.restartHub();
  const warm = await scan(pair.rev, 'incremental', 0);
  assert.notEqual(warm.jobId, cold.jobId);
  assert.equal(warm.mode, 'incremental');
  assert.deepEqual(reads, []);
  fs.writeFileSync(file, JSON.stringify({ ...saved, check: 'invalid' }));
  const repaired = await scan(pair.rev, 'incremental', photos.length);
  assert.equal(repaired.mode, 'full');
  assert.deepEqual(reads, [], '重算判定应复用已验证的特征');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), saved);
  console.log('宠物端到端通过：双册推理、拒识、判定落盘、重启增量命中、校验失败重建');
} finally {
  await ctx?.stop();
  upstream.close();
  fs.rmSync(root, { recursive: true, force: true });
}
