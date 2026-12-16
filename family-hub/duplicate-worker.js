'use strict';

// 单线程执行解码、DCT 和组内比较。只接收脱敏候选和缩略图字节，不持有会话。
const { parentPort, isMainThread } = require('node:worker_threads');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const SIDE = 128;
const AREA = SIDE * SIDE;
const CACHE_FORMAT = 1;
const digest = value => createHash('sha256').update(value).digest('hex');
const cosines = Array.from({ length: 8 }, (_, k) =>
  Float64Array.from({ length: 32 }, (_, x) => Math.cos((2 * x + 1) * k * Math.PI / 64)));

// 重用三个固定尺寸的原生画布，避免大批缩略图在 GC 前积压原生内存。
const canvases = new Map();
function gray(canvas, image, w, h) {
  const key = `${w}x${h}`;
  if (!canvases.has(key)) canvases.set(key, canvas(w, h).getContext('2d'));
  const ctx = canvases.get(key);
  ctx.clearRect(0, 0, w, h);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(image, 0, 0, w, h);
  const rgba = ctx.getImageData(0, 0, w, h).data;
  const pixels = Buffer.alloc(w * h);
  for (let i = 0, p = 0; i < pixels.length; i++, p += 4) {
    pixels[i] = Math.round((299 * rgba[p] + 587 * rgba[p + 1] + 114 * rgba[p + 2]) / 1000);
  }
  return pixels;
}

function hashBits(test) {
  let bits = 0n;
  for (let i = 0; i < 64; i++) bits = (bits << 1n) | BigInt(test(i));
  return bits.toString(16).padStart(16, '0');
}

function perceptualHash(pixels) {
  const rows = new Float64Array(32 * 8);
  for (let y = 0; y < 32; y++) {
    for (let u = 0; u < 8; u++) {
      for (let x = 0; x < 32; x++) rows[y * 8 + u] += pixels[y * 32 + x] * cosines[u][x];
    }
  }
  const low = new Float64Array(64);
  for (let i = 0; i < 64; i++) {
    for (let y = 0; y < 32; y++) low[i] += rows[y * 8 + i % 8] * cosines[i >> 3][y];
    if (Math.abs(low[i]) < 1e-8) low[i] = 0;
  }
  const sorted = low.slice().sort();
  const median = (sorted[31] + sorted[32]) / 2;
  return hashBits(i => low[i] > median);
}

function statistics(pixels) {
  let sum = 0, squares = 0;
  for (const p of pixels) { sum += p; squares += p * p; }
  const mean = sum / pixels.length;
  return { mean, std: Math.sqrt(Math.max(0, squares / pixels.length - mean * mean)) };
}

function checkSize(width, height) {
  if (!width || !height || width * height > 4096 ** 2) throw Error('invalid_size');
}

// 压缩字节数不能约束原生解码内存。仅接受有可核验尺寸的静态缩略图。
function checkThumbnail(bytes) {
  const invalid = () => { throw Error('invalid_thumbnail'); };
  const tag = i => bytes.toString('latin1', i, i + 4);
  if (bytes.toString('hex', 0, 8) === '89504e470d0a1a0a') {
    if (bytes.length < 33 || bytes.readUInt32BE(8) !== 13 || tag(12) !== 'IHDR') invalid();
    return checkSize(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    // 跳过带长度的元数据段，不能把 EXIF 内嵌小图的尺寸当作主图尺寸。
    let i = 2;
    while (i < bytes.length) {
      if (bytes[i++] !== 0xff) invalid();
      while (bytes[i] === 0xff) i++;
      const marker = bytes[i++];
      if (!marker || marker === 0xda || marker === 0xd9 || i + 2 > bytes.length) invalid();
      const size = bytes.readUInt16BE(i);
      if (size < 2 || i + size > bytes.length) invalid();
      if (marker >= 0xc0 && marker <= 0xc2) {
        if (size < 8) invalid();
        return checkSize(bytes.readUInt16BE(i + 5), bytes.readUInt16BE(i + 3));
      }
      i += size;
    }
  }
  if (tag(0) === 'RIFF' && tag(8) === 'WEBP' && bytes.readUInt32LE(4) + 8 === bytes.length) {
    // 扩展 WebP 同时核对画布与实际帧，拒绝动画或矛盾的尺寸。
    let width, height;
    for (let i = 12; i + 8 <= bytes.length;) {
      const kind = tag(i), size = bytes.readUInt32LE(i + 4), p = i + 8;
      if (p + size > bytes.length) invalid();
      if (kind === 'VP8X') {
        if (i !== 12 || size !== 10 || (bytes[p] & 2)) invalid();
        width = bytes.readUIntLE(p + 4, 3) + 1;
        height = bytes.readUIntLE(p + 7, 3) + 1;
        checkSize(width, height);
      } else if (kind === 'VP8 ' || kind === 'VP8L') {
        let w, h;
        if (kind === 'VP8 ') {
          if (size < 10 || bytes.readUIntBE(p + 3, 3) !== 0x9d012a) invalid();
          w = bytes.readUInt16LE(p + 6) & 0x3fff;
          h = bytes.readUInt16LE(p + 8) & 0x3fff;
        } else {
          if (size < 5 || bytes[p] !== 0x2f) invalid();
          const bits = bytes.readUInt32LE(p + 1);
          w = (bits & 0x3fff) + 1;
          h = ((bits >>> 14) & 0x3fff) + 1;
        }
        checkSize(w, h);
        if (width && (w !== width || h !== height)) invalid();
        return;
      } else if (kind === 'ANIM' || kind === 'ANMF') invalid();
      i = p + size + (size & 1);
    }
  }
  invalid();
}

async function fingerprint(bytes, ratio) {
  checkThumbnail(bytes);
  const { loadImage, createCanvas } = require('@napi-rs/canvas');
  const image = await loadImage(bytes);
  checkSize(image.width, image.height);
  const pixels = gray(createCanvas, image, SIDE, SIDE);
  const small = gray(createCanvas, image, 9, 8);
  const pHash = perceptualHash(gray(createCanvas, image, 32, 32));
  const dHash = hashBits(i => small[i + (i >> 3) + 1] > small[i + (i >> 3)]);
  return { pixels, pHash, dHash, ratio: ratio || image.width / image.height, ...statistics(pixels) };
}

function distance(x, y) {
  let bits = BigInt('0x' + x) ^ BigInt('0x' + y), count = 0;
  while (bits) { bits &= bits - 1n; count++; }
  return count;
}

function coarse(a, b) {
  return Math.min(a.ratio, b.ratio) > 0 && Number.isFinite(a.ratio + b.ratio) &&
    Math.max(a.ratio, b.ratio) <= Math.min(a.ratio, b.ratio) * 1.02 &&
    distance(a.pHash, b.pHash) <= 4 && distance(a.dHash, b.dHash) <= 4;
}

function metrics(a, b) {
  const blocks = new Float64Array(36);
  let absolute = 0, product = 0;
  for (let i = 0; i < AREA; i++) {
    const x = a.pixels[i] - a.mean, y = b.pixels[i] - b.mean;
    const delta = Math.abs(x - y);
    absolute += delta;
    product += x * y;
    const col = (i & 127) >> 4, row = i >> 11;
    if (col >= 1 && col <= 6 && row >= 1 && row <= 6) blocks[(row - 1) * 6 + col - 1] += delta;
  }
  return { alMAD: absolute / AREA, block: Math.max(...blocks) / 256, ncc: product / (AREA * a.std * b.std) };
}

function precise({ alMAD, block, ncc }, stdA, stdB) {
  const minStd = Math.min(stdA, stdB);
  return minStd > 0 && Number.isFinite(minStd) && alMAD >= 0 && alMAD <= 7.5 && block >= 0 && block <= 13 &&
    Number.isFinite(ncc) && ncc >= (minStd < 20 ? 0.994 : 0.960);
}

// 不用日期剪枝。仅在同一上游组、同一媒体类型内求连通分量。
function root(parents, i) {
  while (parents[i] !== i) { parents[i] = parents[parents[i]]; i = parents[i]; }
  return i;
}

function compare(parents, i, j, a, b) {
  const left = root(parents, i), right = root(parents, j);
  if (left !== right && coarse(a, b) && precise(metrics(a, b), a.std, b.std)) parents[left] = right;
}

function partition(items) {
  const parents = items.map((_, i) => i);
  for (let i = 0; i < items.length; i++) {
    for (let j = 0; j < i; j++) compare(parents, i, j, items[i].fp, items[j].fp);
  }
  return finishPartition(items, parents);
}

function finishPartition(items, parents) {
  const components = new Map();
  for (const [i, item] of items.entries()) {
    const key = root(parents, i);
    if (!components.has(key)) components.set(key, []);
    components.get(key).push(item);
  }
  const groups = [], rest = [];
  let missingTime = 0;
  function emit(kind, entries, batchIndex = 1, batchCount = 1) {
    groups.push({ kind, batchIndex, batchCount, ids: entries.map(e => e.id) });
  }
  for (const entries of components.values()) {
    if (entries.length > 1) emit('exact', entries);
    else if (Number.isFinite(entries[0].time)) rest.push(entries[0]);
    else missingTime++;
  }
  rest.sort((a, b) => a.time - b.time || a.id.localeCompare(b.id));
  for (let start = 0; start < rest.length;) {
    let end = start + 1;
    while (end < rest.length && rest[end].time - rest[end - 1].time <= 4 * 3600000) end++;
    const count = end - start, batches = Math.ceil(count / 12);
    if (count > 1) {
      let offset = start;
      for (let i = 0; i < batches; i++) {
        const size = Math.floor(count / batches) + Number(i < count % batches);
        emit('similar', rest.slice(offset, offset + size), i + 1, batches);
        offset += size;
      }
    }
    start = end;
  }
  return { groups, missingTime };
}

async function atomicWrite(file, data) {
  const tmp = file + '.' + randomUUID();
  try {
    await fs.writeFile(tmp, data, { mode: 0o600, flag: 'wx' });
    await fs.rename(tmp, file);
  } catch (error) {
    await fs.unlink(tmp).catch(() => {});
    throw error;
  }
}

async function cached(dir, asset, thumbnail) {
  const file = path.join(dir, digest(asset.id) + '.json');
  // 缺少可信内容标识时重新取缩略图，绝不按 ID 永久命中。
  let bytes;
  if (!asset.revision) bytes = await thumbnail(asset.id);
  const signature = digest(JSON.stringify([
    CACHE_FORMAT, path.basename(dir), asset.id, asset.ratio,
    asset.width || 0, asset.height || 0, asset.fileSize || 0,
    asset.revision || digest(bytes),
  ]));
  try {
    if ((await fs.stat(file)).size > 24576) throw Error('oversize');
    const { checksum, ...record } = JSON.parse(await fs.readFile(file, 'utf8'));
    const { signature: stored, pixels, ...values } = record;
    if (stored === signature && typeof pixels === 'string' && checksum === digest(JSON.stringify(record)) &&
        [values.pHash, values.dHash].every(v => /^[0-9a-f]{16}$/.test(v)) &&
        Number.isFinite(values.mean) && Number.isFinite(values.std) && values.ratio > 0 && Number.isFinite(values.ratio)) {
      const data = Buffer.from(pixels, 'base64');
      if (data.length === AREA) return { ...values, pixels: data, checksum };
    }
  } catch (error) {
    if (error.code && error.code !== 'ENOENT') throw error;
  }
  const fp = await fingerprint(bytes || await thumbnail(asset.id), asset.ratio);
  const record = { signature, ...fp, pixels: fp.pixels.toString('base64') };
  const checksum = digest(JSON.stringify(record));
  await atomicWrite(file, JSON.stringify({ ...record, checksum }));
  return { ...fp, checksum };
}

// 单次直接计算的预算；超过预算时分块遍历下三角，不能分开聚类。
function withinPairBudget(size) {
  return size * (size - 1) / 2 <= 1_000_000 && size * AREA <= 128 * 1024 * 1024;
}

async function loadUntil(start, end, deadline, task) {
  let next = start;
  async function load() {
    try {
      while (next < end) {
        if (performance.now() >= deadline) break;
        await task(next++);
      }
    } catch (error) {
      next = end; // 另一通道完成当前请求后停止，不能拿残组分类。
      throw error;
    }
  }
  const loads = await Promise.allSettled([load(), load()]);
  const failure = loads.find(r => r.status === 'rejected');
  if (failure) throw failure.reason;
  return next;
}

async function loadFingerprints(dir, assets, thumbnail, deadline = Infinity) {
  const next = await loadUntil(0, assets.length, deadline, async i => {
    const asset = assets[i];
    asset.fp = await cached(dir, asset, thumbnail);
    if (!(asset.fp.std > 0)) throw Error('undefined_correlation');
  });
  return next === assets.length;
}

function result(source, checksums, { groups, missingTime }) {
  const content = digest(JSON.stringify(checksums));
  return { results: groups.map(group => ({ source, content, ...group })), missingTime };
}

// 按时间和比较量双重预算续算。只保留两块像素和全组并查集，跨块的边也参与同一次聚类。
const TILE = 128;
const WRITE_RESUME_TTL = 10 * 60 * 1000;
function bucketIdentity(dir, source, stamp) {
  return digest(JSON.stringify(['preview-pass', CACHE_FORMAT, TILE, path.basename(dir), source, stamp]));
}
async function segmented(dir, { source, assets, stamp, writing }, thumbnail, timeout) {
  const deadline = performance.now() + Math.max(0, timeout - 14000);
  const file = path.join(dir, `pairs-${source}.json`);
  const writeFile = path.join(dir, `write-${source}.json`);
  const identity = bucketIdentity(dir, source, stamp);
  const pending = { pending: true };
  const small = withinPairBudget(assets.length);
  let state;
  async function clearWrite() {
    await fs.unlink(writeFile).catch(() => {});
  }
  async function readWrite() {
    try {
      const record = JSON.parse(await fs.readFile(writeFile, 'utf8'));
      const saved = record?.state;
      const now = Date.now();
      if (saved?.identity === identity && record.checksum === digest(JSON.stringify(saved)) &&
          Number.isSafeInteger(saved.at) && now - saved.at <= WRITE_RESUME_TTL && now >= saved.at - 60000) {
        return saved;
      }
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
    return null;
  }
  async function saveWrite(saved) {
    const payload = { ...saved, identity, at: Date.now() };
    await atomicWrite(writeFile, JSON.stringify({ state: payload, checksum: digest(JSON.stringify(payload)) }));
    return pending;
  }
  async function save(complete = false) {
    state.complete = complete;
    await atomicWrite(file, JSON.stringify({ state, checksum: digest(JSON.stringify(state)) }));
    return pending;
  }
  function initial() {
    return { identity, row: 0, col: 0, parents: assets.map((_, i) => i), checksums: [], previews: [], verified: 0 };
  }
  async function initialize() {
    await clearWrite();
    state = initial();
    return save();
  }
  try {
    const record = JSON.parse(await fs.readFile(file, 'utf8'));
    if (record.state?.identity === identity && record.checksum === digest(JSON.stringify(record.state))) state = record.state;
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  // 大组首轮只登记计划；普通组立即计算，仅实际超时才落盘。写请求不能推进或污染展示断点，
  // 写前复核的续算进度单独写入 write-${source}.json，确保并发限流下重试可持续推进。
  const resumed = Boolean(state);
  const writeResume = writing ? await readWrite() : null;
  if (writing && writeResume?.mode === 'done' && writeResume.done && Array.isArray(writeResume.done.results)) {
    await clearWrite();
    return writeResume.done;
  }
  if (!state) {
    if (!small) return writing ? pending : initialize();
    if (writing && writeResume?.mode === 'compute' &&
        Array.isArray(writeResume.parents) && writeResume.parents.length === assets.length &&
        Array.isArray(writeResume.checksums) && Array.isArray(writeResume.previews) &&
        Number.isSafeInteger(writeResume.row) && writeResume.row >= 0 && writeResume.row <= assets.length &&
        Number.isSafeInteger(writeResume.col) && writeResume.col >= 0 && writeResume.col <= assets.length) {
      state = {
        identity, row: writeResume.row, col: writeResume.col,
        parents: writeResume.parents, checksums: writeResume.checksums, previews: writeResume.previews, verified: 0,
      };
    } else {
      state = initial();
    }
  } else if (writing && (state.row < assets.length || (small && !state.complete))) return pending;

  // 每次刷新最多一百万对，单块耗时过长前也能落盘。
  let pairs = 0, savedAt = performance.now();
  const { parents, checksums, previews } = state;
  const saveProgress = () => writing
    ? saveWrite({ mode: 'compute', row: state.row, col: state.col, parents, checksums, previews })
    : save();
  // 缺少上游版本时先按成员固定本轮缩略图摘要。跨块重复读取只用相同摘要的指纹，
  // 即使一轮只能下载少于一块，也不会在第一块反复下载。
  const missing = assets.filter(a => !a.revision);
  const expected = new Map();
  for (let i = 0; i < previews.length; i++) expected.set(missing[i].id, previews[i]);
  if (previews.length < missing.length) {
    const next = await loadUntil(previews.length, missing.length, deadline, async i => {
      const asset = missing[i];
      const bytes = await thumbnail(asset.id);
      const revision = digest(bytes);
      await cached(dir, { ...asset, revision }, async () => bytes);
      previews[i] = revision;
      expected.set(asset.id, revision);
    });
    if (next < missing.length) return saveProgress();
  }
  let changed = false;
  async function reload(id) {
    const bytes = await thumbnail(id);
    if (expected.has(id) && expected.get(id) !== digest(bytes)) {
      changed = true;
      throw Error('content_changed');
    }
    return bytes;
  }
  async function load(start) {
    const tile = assets.slice(start, start + TILE).map(a => ({ ...a, revision: a.revision || expected.get(a.id) }));
    try {
      if (!await loadFingerprints(dir, tile, reload, deadline)) return null;
    } catch (error) {
      if (changed) {
        if (writing && !resumed) await clearWrite();
        else await initialize();
      }
      throw error;
    }
    for (const [i, a] of tile.entries()) {
      const prior = checksums[start + i];
      if (prior && prior !== a.fp.checksum) {
        if (writing && !resumed) await clearWrite();
        else await initialize();
        throw Error('content_changed');
      }
      checksums[start + i] = a.fp.checksum;
    }
    return tile;
  }
  while (state.row < assets.length) {
    const row = await load(state.row);
    if (!row) return saveProgress();
    while (state.col <= state.row) {
      const diagonal = state.row === state.col;
      const col = diagonal ? row : await load(state.col);
      if (!col) return saveProgress();
      const count = diagonal ? row.length * (row.length - 1) / 2 : row.length * col.length;
      if (pairs + count > 1_000_000 || performance.now() >= deadline) return saveProgress();
      for (let i = 0; i < row.length; i++) {
        for (let j = 0; j < (diagonal ? i : col.length); j++) {
          compare(parents, state.row + i, state.col + j, row[i].fp, col[j].fp);
        }
      }
      pairs += count;
      state.col += TILE;
      if (!small && performance.now() - savedAt >= 1000) { await saveProgress(); savedAt = performance.now(); }
    }
    state.row += TILE;
    state.col = 0;
  }
  if (pairs && !small) await save();
  // 跨轮结果必须再核验；写请求不复用展示核验游标，但超时时持久化独立写复核游标以便续算推进。
  // 未跨轮的普通组已在当前请求中逐个取图，无需在此处重复下载。
  if (resumed && missing.length) {
    const previewsDigest = digest(JSON.stringify(previews));
    const writeStart = writing && writeResume?.mode === 'verify' &&
      writeResume.previewsDigest === previewsDigest &&
      Number.isSafeInteger(writeResume.verified) &&
      writeResume.verified >= 0 && writeResume.verified <= missing.length
      ? writeResume.verified : 0;
    let next;
    try {
      next = await loadUntil(writing ? writeStart : state.verified, missing.length, deadline, i => reload(missing[i].id));
    } catch (error) {
      if (changed) await initialize();
      throw error;
    }
    if (next < missing.length) {
      if (writing) return saveWrite({ mode: 'verify', previewsDigest, verified: next });
      state.verified = next;
      return save();
    }
  }
  if (writing && resumed && !state.complete) return pending;
  if (!writing && resumed && !state.complete) {
    state.verified = 0;
    await save(true);
  }
  if (writing) await clearWrite();
  const done = result(source, checksums, finishPartition(assets, parents));
  // 仅内部写前复核使用，顺序与来源组中无版本成员一致。
  if (writing) done.previews = previews;
  return done;
}

if (!isMainThread && require.main === module) {
  parentPort.on('message', async ({ dir, bucket, timeout, port }) => {
    const pending = new Map();
    port.on('message', ({ id, bytes }) => {
      const task = pending.get(id);
      pending.delete(id);
      if (bytes) task.resolve(Buffer.from(bytes));
      else task.reject(Error('thumbnail_failed'));
    });
    const thumbnail = id => new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      port.postMessage({ id });
    });
    try { port.postMessage({ done: await segmented(dir, bucket, thumbnail, timeout) }); }
    catch (error) { port.postMessage({ failed: true, changed: error.message === 'content_changed' }); }
    finally { port.close(); }
  });
}

module.exports = { coarse, precise, metrics, statistics, fingerprint, partition, atomicWrite, digest, withinPairBudget, checkThumbnail, loadUntil, segmented, bucketIdentity, WRITE_RESUME_TTL };
