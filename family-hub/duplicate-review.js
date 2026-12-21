'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { Worker, MessageChannel } = require('node:worker_threads');
const { atomicWrite, checkThumbnail, digest, loadUntil } = require('./duplicate-worker');
const { imagePart } = require('./vision-client');

const hash = value => digest(JSON.stringify(value));
const validId = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
const active = a => (a.deletedAt === null || a.isTrashed === false) &&
  a.deletedAt == null && (a.isTrashed === false || a.isTrashed === undefined) &&
  a.isOffline !== true && a.isDeleted !== true && ['IMAGE', 'VIDEO'].includes(a.type);
const positive = n => Number.isSafeInteger(n) && n > 0 ? n : 0;

// 两代接口按同一云账号互斥；冲突直接拒绝，不排队重放旧选择。
const writes = new Set();
function acquireWrite(owner) {
  if (writes.has(owner)) return null;
  writes.add(owner);
  return () => writes.delete(owner);
}

const unknown = (a, owner) => a?.ownerId === owner && ['IMAGE', 'VIDEO'].includes(a.type) &&
  a.isOffline !== true && a.isDeleted !== true && a.deletedAt === undefined && a.isTrashed === undefined;

const ownerMissing = a => typeof a?.ownerId !== 'string' || !a.ownerId.trim();
const typeMissing = a => typeof a?.type !== 'string' || !a.type.trim();

// 同资产在其它候选组中若缺少 ownerId / type（含空串）/ 删除状态，同样视为归属未明，写前严禁忽略。
const possiblyActive = (a, owner) => Boolean(a) && (a.ownerId === owner || ownerMissing(a)) &&
  (typeMissing(a) || ['IMAGE', 'VIDEO'].includes(a.type)) &&
  a.isOffline !== true && a.isDeleted !== true && a.isTrashed !== true && a.deletedAt == null;

const needsCrossStatusCheck = (a, owner) => unknown(a, owner) || ((ownerMissing(a) || typeMissing(a)) && possiblyActive(a, owner));

// 不能仅凭文件修改时间或更新时间作为内容版本键，必须具备 Immich 内容 checksum；
// 缺失可信内容标识时走缩略图 SHA-256 摘要核验，防止复用过期视觉指纹。
const hasRevision = a => typeof a?.checksum === 'string' && Boolean(a.checksum.trim());
const thumbnailHash = Symbol('thumbnailHash');
function memberDigest(a) {
  return hash([a?.id, a?.ownerId, a?.type, a?.isOffline, a?.isDeleted, a?.deletedAt, a?.isTrashed,
    Boolean(a && active(a)), Boolean(a && unknown(a, a.ownerId)), a?.checksum, a?.updatedAt, a?.fileModifiedAt,
    a?.thumbhash, a?.width, a?.height, a?.fileSizeInByte, a?.exifInfo?.exifImageWidth,
    a?.exifInfo?.exifImageHeight, a?.exifInfo?.fileSizeInByte, a?.[thumbnailHash]]);
}

function crossGroupAssetIds(groups, owner) {
  const seen = new Map(), shared = new Set();
  for (const g of groups) {
    if (!validId(g?.duplicateId) || !Array.isArray(g.assets)) continue;
    for (const a of g.assets) {
      if (!a || !validId(a.id) || !possiblyActive(a, owner)) continue;
      const key = a.id.toLowerCase();
      const source = hash([g.duplicateId, typeMissing(a) ? '*' : a.type]);
      const prev = seen.get(key);
      if (prev && prev !== source) shared.add(key);
      else if (!prev) seen.set(key, source);
    }
  }
  return shared;
}

function hasCrossGroupAmbiguity(raw, owner) {
  if (!Array.isArray(raw)) return true;
  const seenGroups = new Set(), seenAssets = new Map();
  for (const g of raw) {
    if (!validId(g?.duplicateId) || !Array.isArray(g.assets)) continue;
    const gid = g.duplicateId.toLowerCase();
    if (seenGroups.has(gid)) return true;
    seenGroups.add(gid);
    for (const a of g.assets) {
      if (!a || !validId(a.id) || !possiblyActive(a, owner)) continue;
      const key = a.id.toLowerCase();
      const prev = seenAssets.get(key);
      if (prev && prev !== gid) return true;
      seenAssets.set(key, gid);
    }
  }
  return false;
}

// 只保留未完成一轮的摘要及核验结果。按绑定和候选版本隔离，列表乱序不重置；
// 失败也算一次尝试，避免异常成员长期占用前两个槽位。写请求绝不读取列表断点。
const checks = new Map();
async function verifyCandidates(groups, owner, binding, target, kind, needs, lookup) {
  if (!Array.isArray(groups)) throw Error('invalid_candidates');
  const scope = hash([kind, owner, binding]);
  const previous = !target && checks.get(scope);
  const sharedIds = target && kind === 'status' ? crossGroupAssetIds(groups, owner) : new Set();
  const jobs = new Map();
  for (const g of groups) {
    if (!validId(g?.duplicateId) || !Array.isArray(g.assets)) continue;
    const members = g.assets.filter(a => validId(a?.id) && (
      (a.ownerId === owner && needs(a) && (!target || target === g.duplicateId || target === hash([g.duplicateId, a.type]))) ||
      (target && kind === 'status' && sharedIds.has(a.id.toLowerCase()) && needsCrossStatusCheck(a, owner))
    ));
    if (!members.length) continue;
    const version = hash([g.duplicateId, g.assets.map(memberDigest).sort()]);
    for (const a of members) {
      const key = hash([version, a.id, typeMissing(a) ? '*' : a.type]);
      if (!jobs.has(key)) jobs.set(key, { key, assets: [] });
      jobs.get(key).assets.push(a);
    }
  }
  const pending = [], done = new Map();
  const now = performance.now();
  for (const job of jobs.values()) {
    const cached = previous && previous.get(job.key);
    if (!cached) pending.push(job);
    else if (now - cached.at < 300000) done.set(job.key, cached);
    else {
      done.set(job.key, { at: cached.at, value: null });
      pending.push({ ...job, expiredAt: cached.at });
    }
  }
  // 超长队列也要先走到末尾，再按最早尝试时间更新过期项。
  pending.sort((a, b) => (a.expiredAt ?? -1) - (b.expiredAt ?? -1));
  const deadline = now + (target ? 180000 : 15000);
  let next = 0;
  async function check() {
    while (next < pending.length && performance.now() < deadline) {
      const { key, assets } = pending[next++];
      const value = await lookup(assets[0]).catch(() => null);
      done.set(key, { at: performance.now(), value });
    }
  }
  await Promise.all([check(), check()]);
  if (!target) {
    checks.delete(scope);
    if (next < pending.length) {
      if (checks.size >= 16) checks.delete(checks.keys().next().value);
      checks.set(scope, done);
    }
  }
  for (const { key, assets } of jobs.values()) {
    const value = done.get(key)?.value;
    if (!value) continue;
    for (const a of assets) Object.assign(a, value);
    // 跨组重复资产若已查实为已删除/回收，同步更新各组同资产，防止陈旧组掩盖冲突。
    const assetKey = assets[0].id.toLowerCase();
    if (target && kind === 'status' && sharedIds.has(assetKey)) {
      const resolvedType = value.type || (typeMissing(assets[0]) ? null : assets[0].type);
      for (const g of groups) {
        if (!Array.isArray(g?.assets)) continue;
        for (const a of g.assets) {
          if (a && (a.ownerId === owner || ownerMissing(a)) && typeof a.id === 'string' && a.id.toLowerCase() === assetKey &&
              (!resolvedType || typeMissing(a) || a.type === resolvedType || value.isTrashed === true || value.deletedAt != null)) {
            Object.assign(a, value);
          }
        }
      }
    }
  }
  return groups;
}

// 仅补查候选缺失的状态，不能从详情接口引入新成员。
function verifyStatuses(groups, owner, lookup, target, binding) {
  return verifyCandidates(groups, owner, binding, target, 'status', a => unknown(a, owner), async a => {
    const meta = await lookup(a.id);
    if (meta?.id !== a.id || meta.ownerId !== owner) return null;
    if (typeMissing(a) ? !['IMAGE', 'VIDEO'].includes(meta.type) : meta.type !== a.type) return null;
    if (active(meta) || meta.isTrashed === true || meta.deletedAt != null) {
      return { ownerId: meta.ownerId, type: meta.type, deletedAt: meta.deletedAt, isTrashed: meta.isTrashed };
    }
    return null;
  });
}

function legacyMembers(assets, owner) {
  if (assets.some(a => a?.ownerId === owner && (unknown(a, owner) ||
      (active(a) && !hasRevision(a) && !a[thumbnailHash])))) return null;
  return assets.map(memberDigest).sort();
}
function verifyLegacyContent(groups, owner, request, target, binding) {
  return verifyCandidates(groups, owner, binding, target, 'content', a => active(a) && !hasRevision(a), async a => {
    const bytes = await thumbnail(request, a.id);
    checkThumbnail(bytes);
    return { [thumbnailHash]: digest(bytes) };
  });
}

// localDateTime 是拍摄地墙上时间；保留钟面数值，不按服务端时区换算。
function captureTime(a) {
  const fallback = a.localDateTime == null || a.localDateTime === '';
  const raw = fallback ? a.fileCreatedAt : a.localDateTime;
  if (typeof raw !== 'string') return null;
  const match = /^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d:\d\d)(\.\d+)?(Z|[+-]\d\d:?\d\d)?$/.exec(raw);
  if (!match || (match[4] && match[4] !== 'Z' && !/^[+-](?:(?:0\d|1[0-3]):?[0-5]\d|14:?00)$/.test(match[4]))) return null;
  const wall = Date.parse(`${match[1]}T${match[2]}${match[3] || ''}Z`);
  if (!Number.isFinite(wall) || new Date(wall).toISOString().slice(0, 10) !== match[1]) return null;
  if (fallback && !match[4]) return null;
  if (fallback && /^(?:Z|[+-]00:?00)$/.test(match[4])) {
    const offset = a.localOffsetHours;
    if (!Number.isFinite(offset) || Math.abs(offset) > 14 || !Number.isInteger(offset * 60)) return null;
    return wall + offset * 3600000;
  }
  return wall;
}

function describe(a) {
  const exif = a.exifInfo || {};
  const width = positive(a.width) || positive(exif.exifImageWidth);
  const height = positive(a.height) || positive(exif.exifImageHeight);
  const fileSize = positive(exif.fileSizeInByte) || positive(a.fileSizeInByte);
  const time = captureTime(a);
  const ratio = width && height ? width / height : 0;
  const type = a.type;
  const revision = hasRevision(a)
    ? hash([type, a.checksum.trim(), a.updatedAt, a.fileModifiedAt, a.thumbhash, width, height, fileSize]) : null;
  const derivative = a.isOriginal === false || a.isEdited === true || a.isResized === true ||
    /(?:^|[_. -])(?:thumb(?:nail)?|copy|small|edited|resized|compressed|preview|副本|压缩|缩略图)(?:[_. -]|$)/i.test(a.originalFileName || '');
  const original = a.isOriginal === true ? 2 : derivative ? 0 : 1;
  return { id: a.id, type, width, height, ratio, fileSize, original, time, revision,
    ...(!revision && a.thumbhash ? { preview: hash(a.thumbhash) } : {}) };
}

function recommend(a, b) {
  return b.original - a.original || b.width * b.height - a.width * a.height || b.fileSize - a.fileSize || a.id.localeCompare(b.id);
}

function candidates(raw, owner, target) {
  if (!Array.isArray(raw)) throw Error('invalid_candidates');
  const buckets = new Map(), seen = new Map(), uncertain = new Map(), deferred = new Set(), seenGroups = new Set();
  for (const g of raw) {
    if (!validId(g?.duplicateId) || !Array.isArray(g.assets)) throw Error('invalid_group');
    const gid = g.duplicateId.toLowerCase();
    if (seenGroups.has(gid)) throw Error('ambiguous_membership');
    seenGroups.add(gid);
    const sources = { IMAGE: hash([g.duplicateId, 'IMAGE']), VIDEO: hash([g.duplicateId, 'VIDEO']) };
    for (const a of g.assets) {
      if (!a || (a.ownerId !== owner && !ownerMissing(a))) continue;
      const missingOwner = ownerMissing(a);
      const isUnknown = !missingOwner && unknown(a, owner);
      const isActive = !missingOwner && active(a);
      const maybe = !isActive && !isUnknown && possiblyActive(a, owner);
      if (!isActive && !isUnknown && !maybe) continue;
      if (!validId(a.id)) throw Error('invalid_asset');
      const source = sources[a.type] || hash([g.duplicateId, typeMissing(a) ? '*' : a.type]);
      const key = a.id.toLowerCase();
      if (isUnknown && (!target || target === source)) deferred.add(source);
      if (isUnknown || maybe) {
        if (seen.has(key) && seen.get(key) !== source) throw Error('ambiguous_membership');
        let groupSet = uncertain.get(key);
        if (!groupSet) { groupSet = new Set(); uncertain.set(key, groupSet); }
        groupSet.add(source);
        // 写入复核时，同一资产在多个候选组出现且状态/归属缺失导致归属不明确，严格 fail-closed。
        if (target && groupSet.size > 1) throw Error('ambiguous_membership');
        continue;
      }
      const uncertainSources = uncertain.get(key);
      if (uncertainSources) {
        for (const otherSource of uncertainSources) {
          if (otherSource !== source) throw Error('ambiguous_membership');
        }
      }
      // 写入复核仍检查全局唯一性，但只为目标组生成描述、排序和计算版本。
      if (seen.has(key)) {
        const previous = buckets.get(source)?.get(a.id);
        if (previous && hash(previous) === hash(describe(a))) continue;
        if (seen.get(key) === source && target && target !== source) continue;
        throw Error('ambiguous_membership');
      }
      seen.set(key, source);
      if (target && source !== target) continue;
      if (!buckets.has(source)) buckets.set(source, new Map());
      buckets.get(source).set(a.id, describe(a));
    }
  }
  const result = [...deferred].map(source => ({ source, assets: [], unverified: true }));
  for (const [source, members] of buckets) {
    if (members.size < 2 || deferred.has(source)) continue;
    const assets = [...members.values()].sort((a, b) => a.id.localeCompare(b.id));
    result.push({ source, assets, stamp: hash(assets) });
  }
  return result.sort((a, b) => a.source.localeCompare(b.source));
}

// 末轮若还要逐项补查状态或旧版缩略图，补查结束后再读原始来源。
// 只将核验结果交给完全相同的目标组，其他组用最新列表检查成员冲突。
async function checkedList({ list, owner, lookup, target, binding, legacyRequest, final }) {
  const groups = await list();
  const matches = g => g?.duplicateId === target || (!legacyRequest &&
    ['IMAGE', 'VIDEO'].some(type => hash([g?.duplicateId, type]) === target));
  const selected = final && target ? groups.filter(matches) : [];
  const sharedIds = final && target ? crossGroupAssetIds(groups, owner) : new Set();
  const supplement = selected.some(g => g.assets.some(a => unknown(a, owner) ||
    (legacyRequest && a?.ownerId === owner && active(a) && !hasRevision(a)))) ||
    (sharedIds.size > 0 && groups.some(g => Array.isArray(g?.assets) &&
      g.assets.some(a => validId(a?.id) && sharedIds.has(a.id.toLowerCase()) && needsCrossStatusCheck(a, owner))));
  const proof = g => hash([g.duplicateId, g.assets.map(a => hash([memberDigest(a), a && describe(a)])).sort()]);
  const before = supplement && selected.map(proof);
  await verifyStatuses(groups, owner, lookup, target, binding);
  if (legacyRequest) await verifyLegacyContent(groups, owner, legacyRequest, target, binding);
  if (!supplement) return groups;
  const latest = await list();
  const current = latest.filter(matches);
  if (current.length !== 1 || before.length !== 1 || proof(current[0]) !== before[0]) throw stale();
  return latest.map(g => g === current[0] ? selected[0] : g);
}

async function readBounded(response, limit) {
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw Error('bad_response');
  }
  const parts = [];
  let size = 0;
  for await (const part of response.body) {
    size += part.length;
    if (size > limit) throw Error('oversize');
    parts.push(part);
  }
  return Buffer.concat(parts, size);
}

async function thumbnail(request, id) {
  const response = await request(`/api/assets/${id}/thumbnail?size=thumbnail`, { headers: { Accept: 'image/*' }, timeoutMs: 12000 });
  const bytes = await readBounded(response, 3 * 1024 * 1024);
  const magic = bytes.toString('hex', 0, 8);
  if (!magic.startsWith('ffd8ff') && magic !== '89504e470d0a1a0a' &&
      !(magic.startsWith('52494646') && bytes.toString('ascii', 8, 12) === 'WEBP')) throw Error('invalid_thumbnail');
  return bytes;
}

// 全局串行复用计算线程，每组独立端口、白名单和硬超时，不丢弃已完成组。
let worker, queued = 0, tail = Promise.resolve();
function computeBucket(dir, bucket, request, timeout) {
  return new Promise(resolve => {
    if (!worker) {
      worker = new Worker(require.resolve('./duplicate-worker'), { resourceLimits: { maxOldGenerationSizeMb: 256 } });
      worker.unref();
      worker.on('error', function () { if (worker === this) worker = null; });
      worker.on('exit', function () { if (worker === this) worker = null; });
    }
    const thread = worker;
    const allowed = new Set(bucket.assets.map(a => a.id));
    const { port1, port2 } = new MessageChannel();
    function fail() { finish(null); }
    function finish(result) {
      clearTimeout(timer);
      thread.off('exit', fail);
      port1.close();
      resolve(result);
    }
    const timer = setTimeout(() => { worker = null; thread.terminate(); fail(); }, timeout);
    thread.once('exit', fail);
    port1.on('message', async ({ id, done, failed, changed }) => {
      if (changed && bucket.writing) return finish({ changed });
      if (done) return finish(done);
      if (failed || !allowed.has(id)) return fail();
      const bytes = await thumbnail(request, id).catch(() => null);
      port1.postMessage({ id, bytes });
    });
    thread.postMessage({ dir, bucket, timeout, port: port2 }, [port2]);
  });
}

// 只保存调度位置，不缓存分组结果。写请求始终独立核验，不消耗展示游标。
const cursors = new Map();
function compute(dir, buckets, request, writing, binding) {
  if (queued >= 6) throw problem(503, 'review_busy', '正在整理照片，请稍后再试');
  queued++;
  const run = tail.then(async () => {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const deadline = performance.now() + 180000;
    const complete = new Map(), previews = new Map();
    let missingTime = 0, pendingGroups = 0;
    // 首轮小组优先，后续从未获完整时间片的组继续。输出仍按来源排序。
    const order = buckets.filter(b => !b.unverified).sort((a, b) => a.assets.length - b.assets.length);
    const scope = !writing && hash([binding, order.map(b => [b.source, b.stamp])]);
    const start = writing ? 0 : cursors.get(scope) || 0;
    if (!writing) cursors.delete(scope);
    for (let i = 0; i < order.length; i++) {
      const index = (start + i) % order.length;
      const bucket = order[index];
      const remaining = deadline - performance.now();
      if (!writing && remaining < 30000) {
        if (cursors.size >= 64) cursors.delete(cursors.keys().next().value);
        cursors.set(scope, index);
        break;
      }
      if (remaining <= 0) break;
      // 写前只计算目标来源组；即使成员不多，独立取图也可能超过展示时限。
      const timeout = writing ? remaining : Math.min(30000, remaining);
      const done = await computeBucket(dir, writing ? { ...bucket, writing } : bucket, request, timeout);
      if (!done) continue;
      if (done.changed) throw stale();
      if (done.pending) { pendingGroups++; continue; }
      if (writing) previews.set(bucket.source, done.previews);
      complete.set(bucket.source, done.results);
      missingTime += done.missingTime;
    }
    return { results: buckets.flatMap(b => complete.get(b.source) || []), failedGroups: buckets.length - complete.size, missingTime, pendingGroups, previews };
  }).finally(() => { queued--; });
  tail = run.catch(() => {});
  return run;
}

function problem(status, error, message, extra = {}) {
  return Object.assign(Error(error), { status, payload: { statusCode: status, error, message, ...extra } });
}
const stale = () => problem(409, 'review_changed', '分组或账号已变化，请刷新后重试');
const invalid = () => problem(400, 'invalid_review', '请检查分组和保留列表');

function validate(body, id) {
  if (!/^v2-[a-f0-9]{64}-[a-f0-9]{64}$/.test(id) || !body || !['exact', 'similar'].includes(body.kind) ||
      typeof body.version !== 'string' || !/^[a-f0-9]{64}$/.test(body.version) ||
      !['cleanup', 'ignore'].includes(body.action)) throw invalid();
  const fields = ['kind', 'version', 'action'];
  if (body.action === 'cleanup') {
    if (Object.hasOwn(body, 'keepBits')) {
      fields.push('keepBits');
      if (body.kind !== 'exact' || typeof body.keepBits !== 'string' || !/^(?:[0-9a-f]{2})+$/.test(body.keepBits)) throw invalid();
    } else {
      fields.push('keepIds');
      if (!Array.isArray(body.keepIds) || !body.keepIds.every(validId) || new Set(body.keepIds).size !== body.keepIds.length) throw invalid();
    }
  }
  if (Object.keys(body).some(k => !fields.includes(k))) throw invalid();
}

// version 绑定有序成员；每字节低位在前，多余高位必须为零，不能截断或补齐。
function selection(body, members) {
  if (!Object.hasOwn(body, 'keepBits')) {
    const keep = new Set(body.keepIds);
    for (const member of keep) if (!members.has(member)) throw invalid();
    return keep;
  }
  if (body.keepBits.length !== 2 * Math.ceil(members.size / 8)) throw invalid();
  const bits = Buffer.from(body.keepBits, 'hex');
  if (members.size % 8 && bits.at(-1) >> (members.size % 8)) throw invalid();
  return new Set([...members].filter((_, i) => bits[i >> 3] & (1 << (i % 8))));
}

async function scan(ctx, source, backgroundBucket) {
  const buckets = backgroundBucket ? [backgroundBucket] : await ctx.list(source);
  if (!buckets.length) return { groups: [], failedGroups: 0, missingTime: 0 };
  const { results, failedGroups, missingTime, pendingGroups, previews } = await compute(ctx.dir, buckets, ctx.request, Boolean(source), ctx.binding);
  const bySource = new Map(buckets.map(b => [b.source, b]));
  const byId = new Map();
  for (const b of buckets) for (const asset of b.assets) byId.set(asset.id, asset);
  const ignored = ctx.ignored || new Set(await fs.readdir(ctx.dir));
  if (backgroundBucket) ctx.ignored = ignored; // 每轮后台扫描只枚举一次特征目录。
  const groups = [];
  for (const { source, content, memberContent, kind, batchIndex, batchCount, ids } of results) {
    const members = ids.map(id => byId.get(id));
    const recommended = members.slice().sort(recommend)[0];
    const scope = hash([kind, recommended.type, ids.slice().sort()]);
    const marker = `ignore-${scope}`;
    if (ignored.has(marker)) continue;
    const duplicateId = `v2-${source}-${scope}`;
    const stamp = bySource.get(source).stamp;
    const version = hash([ctx.binding, duplicateId, stamp, content, batchIndex, batchCount, ids]);
    // 仅供列表比较：按子组粒度绑定账号、有序成员元数据与成员指纹，区分同源邻组清理导致的版本轮转和本组实际变化。写入仍只接受完整 version。
    const reviewStamp = hash([ctx.reviewBinding, duplicateId, kind, batchIndex, batchCount, members, memberContent]);
    const assets = members.map(({ id, type, width, height, time, fileSize }) => ({
      id, type, width, height, fileSize, localDateTime: time === null ? null : new Date(time).toISOString().slice(0, -1),
      thumbUrl: `/api/family/photos/assets/${id}/thumbnail?mr=${encodeURIComponent(ctx.mediaRev)}`,
    }));
    const potentialSavingsBytes = assets.reduce((n, a) => n + a.fileSize, 0) - recommended.fileSize;
    groups.push({ marker, stamp, data: { duplicateId, version, reviewStamp, kind, batchIndex, batchCount, assets,
      recommendedKeepId: recommended.id, potentialSavingsBytes } });
  }
  return { groups, failedGroups, missingTime, pendingGroups, previews: previews.get(source) };
}

// Immich 正常回执为 204；兼容逐项回执时仅统计明确成功的成员。
async function trash(request, ids) {
  let confirmed = [];
  try {
    const response = await request('/api/assets', {
      method: 'DELETE', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids, force: false }), timeoutMs: 20000,
    });
    if (response.status === 204) return ids;
    const bytes = await readBounded(response, 1024 * 1024);
    if (!bytes.length && response.status === 200) return ids;
    const receipt = JSON.parse(bytes.toString());
    if (Array.isArray(receipt)) {
      const success = new Set(receipt.filter(r => r?.success === true).map(r => r.id));
      confirmed = ids.filter(id => success.has(id));
      if (confirmed.length === ids.length && receipt.length === ids.length) return confirmed;
    }
  } catch { /* 结果不确定时不重试写操作。 */ }
  throw problem(502, 'review_trash_failed', confirmed.length ? '部分照片未移入回收站，请刷新核对' : '清理未能确认，请刷新核对',
    { partial: confirmed.length > 0, trashedIds: confirmed, trashedCount: confirmed.length });
}

const incomplete = () => problem(502, 'review_incomplete', '无法核验缩略图，请稍后重试');

// stamp 已核对整组及其稳定顺序。未携带可靠版本的成员即使在另一批，也可能改变当前分组。
// 每次写入始终从 0 实时核验全部无 checksum 成员（8 路有界并发），绝不跨请求跳过已核验前缀。
async function recheckContent(ctx, assets, previews) {
  const missing = assets.filter(a => !a.revision);
  if (previews?.length !== missing.length) throw incomplete();
  if (!missing.length) return;
  const next = await loadUntil(0, missing.length, performance.now() + 180000, async i => {
    const bytes = await thumbnail(ctx.request, missing[i].id).catch(() => null);
    if (!bytes) throw incomplete();
    if (digest(bytes) !== previews[i]) throw stale();
  }, 8);
  if (next !== missing.length) throw incomplete();
}

async function resolve(ctx, id, body) {
  const source = id.split('-')[1];
  const { groups, failedGroups, previews } = await scan(ctx, source);
  if (failedGroups) throw incomplete();
  const entry = groups.find(g => g.data.duplicateId === id);
  if (!entry || entry.data.kind !== body.kind || entry.data.version !== body.version) throw stale();
  const members = new Set(entry.data.assets.map(a => a.id));
  const keep = selection(body, members);
  // stamp 覆盖同类型整源的成员、版本及分批依据；摘要复核耗时，结束后必须重新确认。
  const [current] = await ctx.list(source, !previews?.length);
  if (current?.stamp !== entry.stamp) throw stale();
  await recheckContent(ctx, current.assets, previews);
  if (previews.length) {
    const [latest] = await ctx.list(source, true);
    if (latest?.stamp !== entry.stamp) throw stale();
  }
  ctx.checkSession();
  if (body.action === 'ignore') {
    await atomicWrite(path.join(ctx.dir, entry.marker), '1');
    return [];
  }
  const ids = [...members].filter(member => !keep.has(member));
  if (!ids.length) return [];
  // 全部核对通过后才读取待删成员指纹；读取期间账号或绑定变化同样拒绝写入。
  const tombstones = await ctx.prepareTombstones(ids);
  ctx.checkSession();
  let trashed;
  try {
    trashed = await trash(ctx.request, ids);
  } catch (err) {
    // 只有逐项回执明确成功的成员写入删除指纹；未确认成员绝不进入黑名单。
    const receipted = Array.isArray(err?.payload?.trashedIds) ? err.payload.trashedIds : [];
    const status = tombstones.commit(receipted);
    if (err?.payload) err.payload.tombstones = status;
    ctx.invalidate(ids, false);
    throw err;
  }
  ctx.tombstones = tombstones.commit(trashed);
  ctx.invalidate(ids, true);
  return trashed;
}

function install(app, deps) {
  const reads = new Map();
  const endpoint = '/api/family/photos/duplicates';
  function context(user, row, snap, live) {
    const account = hash([snap.userId, snap.immichUserId]);
    // reviewRev 随媒体版本及本人每次删除轮转：删除不再清空缩略图缓存，但已提交的分组版本仍不可重放。
    const reviewRev = deps.rev(user);
    const binding = hash([account, snap.updatedAt, snap.bindingGen, reviewRev]);
    const check = () => {
      if (!deps.verify(user, snap).ok || deps.rev(user) !== reviewRev) throw stale();
    };
    return {
      scope: { account, binding, userId: snap.userId },
      binding, reviewBinding: hash([account, snap.updatedAt, snap.bindingGen]),
      mediaRev: snap.mediaRev, dir: path.join(deps.cacheDir, account),
      checkSession() {
        check();
        if (!live()) throw stale();
      },
      async list(source, final) {
        const groups = await checkedList({
          owner: snap.immichUserId, target: source, binding, final,
          list() { check(); return deps.list(row.api_key); },
          lookup(id) { check(); return deps.lookup(id, row.api_key); },
        });
        check();
        return candidates(groups, snap.immichUserId, source);
      },
      request(route, options) { check(); return deps.request(route, row.api_key, options); },
      prepareTombstones(ids) { return deps.tombstones(user, row, ids); },
      invalidate(ids, confirmed) { deps.invalidate(user.id, snap.immichUserId, ids, confirmed); },
    };
  }
  const handler = deps.wrap(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.set('Vary', 'Cookie, X-Photo-Review');
    const writing = req.method === 'POST';
    const user = deps.auth(req);
    if (!user) return res.status(401).json({ error: 'auth_required', message: '请先登录家庭账号' });
    const row = deps.binding(user);
    const snap = deps.snapshot(user, row);
    if (!snap?.immichUserId) {
      if (writing) return res.status(412).json({ error: 'immich_not_linked', message: '请先绑定云相册' });
      return res.json({ ready: false, groups: [], totalGroups: 0, totalSavingsBytes: 0 });
    }
    const ctx = context(user, row, snap, () => deps.auth(req)?.id === user.id && !res.destroyed);
    const { binding } = ctx;
    try {
      if (writes.has(snap.immichUserId)) throw stale();
      if (writing) {
        const id = req.params.duplicateId;
        validate(req.body, id);
        const release = acquireWrite(snap.immichUserId);
        if (!release) throw stale();
        try {
          const trashedIds = await resolve(ctx, id, req.body);
          if (!deps.verify(user, snap).ok) throw stale();
          return res.json({ ok: true, action: req.body.action, trashedCount: trashedIds.length, trashedIds, mediaRev: deps.mediaRev(user),
            ...(ctx.tombstones ? { tombstones: ctx.tombstones } : {}) });
        } finally { release(); }
      }
      if (!reads.has(binding)) reads.set(binding, scan(ctx).finally(() => reads.delete(binding)));
      const { groups, failedGroups, missingTime, pendingGroups = 0 } = await reads.get(binding);
      ctx.checkSession();
      deps.picker?.()?.observe(ctx.scope, groups);
      const partial = Boolean(failedGroups || missingTime);
      return res.json({ ready: true, mediaRev: snap.mediaRev, partial, failedGroups, missingTime, pendingGroups,
        message: pendingGroups ? '大组正在分段核验，请刷新继续；未核验完成的组已暂缓' :
          partial ? '部分照片无法核验，已暂缓处理，请稍后刷新' : '',
        groups: groups.map(g => g.data), totalGroups: groups.length,
        totalSavingsBytes: groups.reduce((sum, g) => sum + g.data.potentialSavingsBytes, 0) });
    } catch (e) {
      if (e.payload) return res.status(e.status).json(e.payload);
      return res.status(502).json({ error: 'review_failed', message: writing ? '处理未完成，请刷新后重试' : '整理照片失败，请稍后重试' });
    }
  });
  app.get(endpoint, (req, res, next) => req.get('X-Photo-Review') === 'v2' ? handler(req, res, next) : next());
  app.post(`${endpoint}/:duplicateId/resolve`, (req, res, next) =>
    req.params.duplicateId.startsWith('v2-') || req.get('X-Photo-Review') === 'v2' ? handler(req, res, next) : next());

  // 后台只使用仍然存在的账号和显式绑定。队列不保存请求、密钥、照片或原始元数据。
  function background(id, active) {
    const user = { id }, row = deps.binding(user), snap = deps.snapshot(user, row);
    if (!snap?.immichUserId || !deps.exists(id)) throw stale();
    const ctx = context(user, row, snap, () => active() && !writes.has(snap.immichUserId) && deps.exists(id));
    ctx.checkSession();
    return { ctx, row, owner: snap.immichUserId };
  }
  async function discover(active, observe) {
    for (const { id } of deps.users()) {
      if (!active()) break;
      try {
        const { ctx } = background(id, active);
        const buckets = await ctx.list();
        for (const bucket of buckets) {
          if (!active() || queued) return; // 前台优先，不把整库排在页面请求前。
          if (bucket.assets[0]?.type !== 'IMAGE') continue;
          ctx.checkSession();
          const { groups } = await scan(ctx, undefined, bucket);
          ctx.checkSession();
          observe(ctx.scope, groups);
          await new Promise(resolve => setTimeout(resolve, 200));
        }
      } catch { /* 绑定已失效或扫描失败不影响其他账号。 */ }
    }
  }
  async function prepare(job, live) {
    const { ctx, owner, row } = background(job.userId, live);
    if (job.account !== ctx.scope.account || job.binding !== ctx.binding) throw stale();
    const assets = [], images = [];
    let size = 0;
    for (const id of job.ids) {
      ctx.checkSession();
      const meta = await deps.lookup(id, row.api_key);
      if (meta?.id !== id || meta.ownerId !== owner || meta.type !== 'IMAGE' || !active(meta)) throw stale();
      ctx.checkSession();
      const bytes = await thumbnail(ctx.request, id);
      size += bytes.length;
      if (size > 6 * 1024 * 1024) throw incomplete();
      assets.push(meta);
      images.push(imagePart(bytes));
    }
    const [current] = await ctx.list(job.source, true);
    if (current?.stamp !== job.stamp || !job.ids.every(id => current.assets.some(a => a.id === id))) throw stale();
    try { await fs.access(path.join(ctx.dir, job.marker)); throw stale(); }
    catch (err) { if (err.code !== 'ENOENT') throw err; }
    ctx.checkSession();
    return { assets, images };
  }
  return { prepare, discover };
}

module.exports = { install, candidates, recommend, captureTime, active, unknown, hasRevision, hasCrossGroupAmbiguity, verifyStatuses, verifyLegacyContent, legacyMembers, acquireWrite, trash, checkedList, compute, recheckContent };
